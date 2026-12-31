// SPDX-License-Identifier: AGPL-3.0-only
//! Experimental Chromium host. Only the parent process owns the other end
//! of this socket. No localhost server, discovery file or renderer access.
use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::{fd::FromRawFd, unix::net::UnixStream};
use std::sync::{
    atomic::{AtomicBool, Ordering::Relaxed},
    Mutex, OnceLock,
};
use tauri::AppHandle;

static SOCKET: OnceLock<Mutex<UnixStream>> = OnceLock::new();
static FOCUSED: AtomicBool = AtomicBool::new(false);
static MINIMIZED: AtomicBool = AtomicBool::new(false);

pub fn connect() -> io::Result<()> {
    // SAFETY: the Electron child_process stdio contract reserves fd 3 for
    // this connected Unix stream. Mark it private before starting any services.
    let stream = unsafe {
        if libc::fcntl(3, libc::F_SETFD, libc::FD_CLOEXEC) < 0 {
            return Err(io::Error::last_os_error());
        }
        UnixStream::from_raw_fd(3)
    };
    stream.peer_addr()?;
    SOCKET.set(Mutex::new(stream)).unwrap();
    Ok(())
}

pub fn focused() -> bool {
    FOCUSED.load(Relaxed)
}
pub fn minimized() -> bool {
    MINIMIZED.load(Relaxed)
}
pub fn window(action: &str) {
    emit("host:window", json!(action));
}
pub fn emit(channel: &str, value: Value) {
    reply(json!({"event":channel,"value":value}), &[]);
}

// Metadata and raw payload are separate so artwork and audio never go
// through base64. Hold the lock for one frame, never across an await.
fn reply(meta: Value, bytes: &[u8]) {
    let Some(socket) = SOCKET.get() else { return };
    let header = serde_json::to_vec(&meta).unwrap();
    let mut out = socket.lock().unwrap();
    let result = out
        .write_all(&(header.len() as u32).to_le_bytes())
        .and_then(|_| out.write_all(&(bytes.len() as u32).to_le_bytes()))
        .and_then(|_| out.write_all(&header))
        .and_then(|_| out.write_all(bytes));
    if result.is_err() {
        let _ = out.shutdown(std::net::Shutdown::Both);
    }
}

#[derive(serde::Deserialize)]
struct Message {
    #[serde(default)]
    id: u64,
    op: String,
    #[serde(default)]
    channel: String,
    #[serde(default)]
    overlay: bool,
    #[serde(default)]
    args: Vec<Value>,
    url: Option<String>,
    range: Option<String>,
    focused: Option<bool>,
    minimized: Option<bool>,
}

fn asset(app: AppHandle, msg: Message) {
    let mut req = tauri::http::Request::builder().uri(msg.url.unwrap_or_default());
    if let Some(range) = msg.range {
        req = req.header("range", range);
    }
    let Ok(req) = req.body(Vec::new()) else {
        return reply(json!({"id":msg.id,"status":400}), &[]);
    };
    let res = crate::protocol::handle(&app, &req);
    let headers: std::collections::BTreeMap<_, _> = res
        .headers()
        .iter()
        .filter_map(|(k, v)| Some((k.as_str(), v.to_str().ok()?)))
        .collect();
    reply(
        json!({"id":msg.id,"status":res.status().as_u16(),"headers":headers}),
        res.body(),
    );
}

async fn call(app: AppHandle, mut msg: Message) {
    let id = msg.id;
    let result = if msg.op == "ipc_bin" {
        match super::ipc::dispatch_bin(app, &msg.channel, msg.args).await {
            Ok(Some(bytes)) => return reply(json!({"id":id,"binary":true}), &bytes),
            Ok(None) => Ok(Value::Null),
            Err(e) => Err(e),
        }
    } else {
        let map = !msg.channel.starts_with("network:");
        if map {
            msg.args.iter_mut().for_each(crate::util::app_urls);
        }
        let label = if msg.overlay { "overlay" } else { "main" };
        let mut result = super::ipc::dispatch(app, label.into(), &msg.channel, msg.args).await;
        if map {
            if let Ok(v) = &mut result {
                crate::util::web_urls(v);
            }
        }
        result
    };
    match result {
        Ok(value) => reply(json!({"id":id,"value":value}), &[]),
        Err(error) => reply(json!({"id":id,"error":error}), &[]),
    }
}

pub fn start(app: AppHandle) {
    let fullscreen = crate::setting(&app, "fullscreen");
    let socket = SOCKET.get().unwrap().lock().unwrap().try_clone().unwrap();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(socket);
        loop {
            let mut line = Vec::new();
            if (&mut reader)
                .take(32 << 20)
                .read_until(b'\n', &mut line)
                .is_err()
                || !line.ends_with(b"\n")
            {
                break;
            }
            let Ok(msg) = serde_json::from_slice::<Message>(&line) else {
                break;
            };
            let handle = app.clone();
            match msg.op.as_str() {
                "window" => {
                    FOCUSED.store(msg.focused.unwrap_or(false), Relaxed);
                    MINIMIZED.store(msg.minimized.unwrap_or(false), Relaxed);
                }
                "asset" => {
                    tauri::async_runtime::spawn_blocking(move || asset(handle, msg));
                }
                "ipc" | "ipc_bin" => {
                    tauri::async_runtime::spawn(call(handle, msg));
                }
                _ => break,
            }
        }
        app.exit(0);
    });
    emit("host:ready", fullscreen);
}
