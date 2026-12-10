//! The JavaScript runtime yt-dlp needs for YouTube's challenges. The Electron
//! version lent its own Electron as Node; here the launcher does the same with
//! the V8 it already has (WebView2): yt-dlp is told the launcher's exe is
//! "node" (`--js-runtimes node:<exe>`). Started that way, the exe answers
//! `--version` like Node 22 and, for a script on stdin (`--permission -`),
//! hands it over a private pipe to the running launcher, which runs it in a
//! Web Worker of its page and sends back what it printed. Nothing is
//! downloaded and nothing stays in memory between challenges.

use crate::{launcher, util::send_to};
use std::{
    collections::HashMap,
    io::{Read, Write},
    sync::{
        atomic::{AtomicU64, Ordering},
        LazyLock, Mutex, OnceLock,
    },
    time::Duration,
};
use tauri::AppHandle;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::oneshot,
};

const ENV: &str = "PS5GL_JSC_PIPE";

/// yt-dlp asking the exe what it is, or giving it a script: handled before
/// anything else starts. True when the process should end there.
pub fn handle_cli() -> bool {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() == 1 && args[0] == "--version" {
        print!("v22.14.0\n");
        let _ = std::io::stdout().flush();
        return true;
    }
    if args.last().map(String::as_str) == Some("-") && std::env::var_os(ENV).is_some() {
        std::process::exit(run_client());
    }
    false
}

/// The "node" process: the script from stdin to the launcher, its output back.
fn run_client() -> i32 {
    let mut script = Vec::new();
    if std::io::stdin().read_to_end(&mut script).is_err() {
        eprintln!("couldn't read the script");
        return 1;
    }
    let name = std::env::var(ENV).unwrap_or_default();
    let mut pipe = None;
    for _ in 0..50 {
        match std::fs::OpenOptions::new().read(true).write(true).open(&name) {
            Ok(p) => {
                pipe = Some(p);
                break;
            }
            Err(_) => std::thread::sleep(Duration::from_millis(100)),
        }
    }
    let Some(mut pipe) = pipe else {
        eprintln!("the launcher isn't running");
        return 1;
    };
    let mut msg = (script.len() as u32).to_le_bytes().to_vec();
    msg.extend_from_slice(&script);
    if pipe.write_all(&msg).is_err() {
        eprintln!("the launcher didn't take the script");
        return 1;
    }
    let mut head = [0u8; 5];
    if pipe.read_exact(&mut head).is_err() {
        eprintln!("the launcher didn't answer");
        return 1;
    }
    const MAX_FRAME: usize = 16 * 1024 * 1024;
    let len = u32::from_le_bytes(head[1..5].try_into().unwrap()) as usize;
    if len > MAX_FRAME {
        eprintln!("the launcher's answer was too large");
        return 1;
    }
    let mut body = vec![0u8; len];
    if pipe.read_exact(&mut body).is_err() {
        eprintln!("the launcher's answer was cut off");
        return 1;
    }
    if head[0] == 0 {
        let _ = std::io::stdout().write_all(&body);
        let _ = std::io::stdout().write_all(b"\n");
        0
    } else {
        let _ = std::io::stderr().write_all(&body);
        1
    }
}

fn pipe_name() -> String {
    format!(r"\\.\pipe\ps5gl-jsc-{}", std::process::id())
}

/// yt-dlp's --js-runtimes arguments.
pub fn ytdlp_args() -> Vec<String> {
    let exe = std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    vec!["--no-js-runtimes".into(), "--js-runtimes".into(), format!("node:{exe}")]
}

static SERVER: OnceLock<()> = OnceLock::new();
static SCRIPTS: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static WAITING: LazyLock<Mutex<HashMap<String, oneshot::Sender<Result<String, String>>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT: AtomicU64 = AtomicU64::new(1);

/// The pipe for yt-dlp's "node" (started once, on first use).
pub fn ytdlp_env(app: &AppHandle, cmd: &mut tokio::process::Command) {
    let app = app.clone();
    SERVER.get_or_init(move || {
        tauri::async_runtime::spawn(async move { serve(app).await });
    });
    cmd.env(ENV, pipe_name());
}

async fn serve(app: AppHandle) {
    use tokio::net::windows::named_pipe::ServerOptions;
    const MAX_SCRIPT: usize = 16 * 1024 * 1024;
    let name = pipe_name();
    let mut first = true;
    loop {
        let mut opts = ServerOptions::new();
        if first {
            opts.first_pipe_instance(true);
            first = false;
        }
        let Ok(server) = opts.create(&name) else {
            tokio::time::sleep(Duration::from_millis(200)).await;
            continue;
        };
        if server.connect().await.is_err() {
            continue;
        }
        let conn = server;
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut conn = conn;
            let mut len = [0u8; 4];
            if conn.read_exact(&mut len).await.is_err() {
                return;
            }
            let size = u32::from_le_bytes(len) as usize;
            if size > MAX_SCRIPT {
                return;
            }
            let mut script = vec![0u8; size];
            if conn.read_exact(&mut script).await.is_err() {
                return;
            }
            let r = run(&app, String::from_utf8_lossy(&script).into_owned()).await;
            let (status, body) = match r {
                Ok(out) => (0u8, out),
                Err(e) => (1u8, e),
            };
            let mut msg = vec![status];
            msg.extend_from_slice(&(body.len() as u32).to_le_bytes());
            msg.extend_from_slice(body.as_bytes());
            let _ = conn.write_all(&msg).await;
            let _ = conn.flush().await;
        });
    }
}

/// Run a script in a worker of the launcher's page: what it printed.
async fn run(app: &AppHandle, script: String) -> Result<String, String> {
    let _ = launcher(app);
    let token = format!("{:x}{:x}", crate::util::now_ms(), NEXT.fetch_add(1, Ordering::SeqCst));
    let (tx, rx) = oneshot::channel();
    SCRIPTS.lock().unwrap().insert(token.clone(), script);
    WAITING.lock().unwrap().insert(token.clone(), tx);
    send_to(app, "main", "jsc:run", serde_json::json!({ "token": token }));
    let r = tokio::time::timeout(Duration::from_secs(120), rx).await;
    SCRIPTS.lock().unwrap().remove(&token);
    WAITING.lock().unwrap().remove(&token);
    match r {
        Ok(Ok(r)) => r,
        _ => Err("The script took too long.".into()),
    }
}

/// The worker's script (protocol root "jsc"): console.log collected, the
/// output posted when it ends.
pub fn worker_script(token: &str) -> Option<String> {
    let script = SCRIPTS.lock().unwrap().get(token.trim_end_matches(".js")).cloned()?;
    Some(format!(
        "const __out = [];\nconst __post = postMessage.bind(globalThis);\nconst __put = (...a) => __out.push(a.map((x) => (typeof x === 'string' ? x : String(x))).join(' '));\nglobalThis.console = {{ log: __put, info: __put, warn() {{}}, error() {{}}, debug() {{}} }};\n// As in Node: none of a worker's own globals.\nfor (const k of ['self', 'location', 'importScripts', 'postMessage', 'close', 'onmessage', 'onmessageerror', 'addEventListener', 'removeEventListener', 'dispatchEvent']) {{ try {{ Object.defineProperty(globalThis, k, {{ value: undefined, configurable: true, writable: true }}); }} catch {{}} }}\n{script}\n;__post({{ out: __out.join('\\n') }});\n"
    ))
}

/// The page's answer (channel jsc:done).
pub fn done(token: &str, out: Option<String>, err: Option<String>) {
    if let Some(tx) = WAITING.lock().unwrap().remove(token) {
        let _ = tx.send(match err {
            Some(e) => Err(e),
            None => Ok(out.unwrap_or_default()),
        });
    }
}
