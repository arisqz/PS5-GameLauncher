//! Bridge to syshelper.exe (port of main/system.js): media sessions, volume,
//! playback devices, brightness, Bluetooth, processes, windows and the
//! controller. The helper is a long-running child process that speaks one
//! JSON object per line over stdin/stdout. It exits by itself (resuming any
//! paused game first) as soon as its stdin closes, so the launcher dying
//! never leaves a game suspended.

use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader, Write},
    os::windows::process::CommandExt,
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::sync::oneshot;

/// Node's spawn({ detached: true, windowsHide: true }): outside the launcher's
/// console and process group, so the helper outlives a crashed launcher long
/// enough to resume a paused game.
const DETACHED_PROCESS: u32 = 0x0000_0008;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

type Pending = Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>;
pub type EventHandler = Arc<dyn Fn(&str, Value) + Send + Sync>;

struct Proc {
    child: Child,
    stdin: ChildStdin,
}

/// One setter queue (see coalesce).
#[derive(Default)]
struct Queue {
    busy: bool,
    next: Option<Value>,
    waiters: Vec<oneshot::Sender<Value>>,
}

#[derive(Default)]
struct CoverCache {
    key: String,
    art: Option<Value>,
    attempts: u8,
    retry: Option<std::time::Instant>,
}

impl CoverCache {
    fn needs_fetch(&self, key: &str) -> bool {
        self.key != key || (self.art.is_none() && self.attempts < 4 && self.retry.is_none_or(|t| t <= std::time::Instant::now()))
    }

    fn store(&mut self, key: &str, art: Option<Value>) {
        self.attempts = if self.key == key { self.attempts.saturating_add(1) } else { 1 };
        self.key = key.to_owned();
        self.art = art;
        self.retry = Some(std::time::Instant::now() + Duration::from_secs(1 << self.attempts.min(3)));
    }
}

pub struct SystemBridge {
    exe: PathBuf,
    proc: Mutex<Option<Proc>>,
    pending: Pending,
    next_id: AtomicU64,
    failures: AtomicUsize,
    stopped: AtomicBool,
    on_event: Mutex<Option<EventHandler>>,
    /// Re-sent when the helper (re)starts.
    pub forward: AtomicBool,
    pub keep_forward: AtomicBool,
    forward_gate: tokio::sync::Mutex<()>,
    pub passthrough_args: Mutex<Option<Value>>,
    pub capture_button: AtomicBool,
    queues: Mutex<HashMap<String, Arc<Mutex<Queue>>>>,
    art: Mutex<CoverCache>,
}

/// What the helper writes to stderr: only something going wrong, such as a
/// fatal error in libVIIPER (Go prints it there before it aborts the process).
fn error_log() -> Stdio {
    let Some(local) = std::env::var_os("LOCALAPPDATA") else { return Stdio::null() };
    let file = PathBuf::from(local).join("PS5 Game Launcher").join("helper-errors.log");
    let open = || -> std::io::Result<fs::File> {
        fs::create_dir_all(file.parent().unwrap())?;
        if fs::metadata(&file).map(|m| m.len() > 256 * 1024).unwrap_or(false) {
            let _ = fs::remove_file(&file);
        }
        let mut f = fs::OpenOptions::new().create(true).append(true).open(&file)?;
        writeln!(f, "--- {} helper started", crate::util::iso_now())?;
        Ok(f)
    };
    open().map(Stdio::from).unwrap_or_else(|_| Stdio::null())
}

impl SystemBridge {
    pub fn new(exe: PathBuf) -> Self {
        Self {
            exe,
            proc: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            failures: AtomicUsize::new(0),
            stopped: AtomicBool::new(false),
            on_event: Mutex::new(None),
            forward: AtomicBool::new(false),
            keep_forward: AtomicBool::new(false),
            forward_gate: Default::default(),
            passthrough_args: Mutex::new(None),
            capture_button: AtomicBool::new(false),
            queues: Mutex::new(HashMap::new()),
            art: Mutex::default(),
        }
    }

    pub fn available(&self) -> bool {
        self.exe.exists()
    }

    /// Unsolicited helper events ({ event: 'guide' }, { event: 'pad', action }…).
    pub fn set_event_handler(&self, f: EventHandler) {
        *self.on_event.lock().unwrap() = Some(f);
    }

    pub fn start(self: &Arc<Self>) {
        // Once stopped (the launcher is quitting) it stays stopped: a request
        // made on the way out would otherwise start a new helper that dies half set up.
        if self.stopped.load(Ordering::SeqCst) || !self.available() {
            return;
        }
        let mut guard = self.proc.lock().unwrap();
        if guard.is_some() {
            return;
        }
        let Ok(mut child) = Command::new(&self.exe)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(error_log())
            .creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW)
            .spawn()
        else {
            self.failures.fetch_add(1, Ordering::SeqCst);
            return;
        };
        let stdout = child.stdout.take().unwrap();
        let stdin = child.stdin.take().unwrap();
        let pid = child.id();
        *guard = Some(Proc { child, stdin });
        drop(guard);

        let me = self.clone();
        std::thread::Builder::new()
            .name("syshelper-out".into())
            .stack_size(256 * 1024)
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut raw = Vec::new();
                loop {
                    raw.clear();
                    match reader.read_until(b'\n', &mut raw) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    let line = String::from_utf8_lossy(&raw);
                    let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else { continue };
                    me.failures.store(0, Ordering::SeqCst);
                    if let Some(event) = msg.get("event").and_then(|e| e.as_str()) {
                        let handler = me.on_event.lock().unwrap().clone();
                        if let Some(h) = handler {
                            h(event, msg.clone());
                        }
                        continue;
                    }
                    let Some(id) = msg.get("id").and_then(|i| i.as_u64()) else { continue };
                    let tx = me.pending.lock().unwrap().remove(&id);
                    if let Some(tx) = tx {
                        let r = if msg["ok"] == true {
                            Ok(msg.get("data").cloned().unwrap_or(Value::Null))
                        } else {
                            Err(msg["error"].as_str().unwrap_or("helper error").to_string())
                        };
                        let _ = tx.send(r);
                    }
                }
                // The helper exited: clear proc and drain pending together if this is still the active instance.
                let was_current = {
                    let mut g = me.proc.lock().unwrap();
                    if g.as_ref().is_some_and(|p| p.child.id() == pid) {
                        *g = None;
                        true
                    } else {
                        false
                    }
                };
                if was_current {
                    crate::debug::failure("helper", "process", "helper exited");
                    for (_, tx) in me.pending.lock().unwrap().drain() {
                        let _ = tx.send(Err("helper exited".into()));
                    }
                    me.failures.fetch_add(1, Ordering::SeqCst);
                }
            })
            .ok();

        // Settings the helper keeps in memory.
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            if me.forward.load(Ordering::SeqCst) || me.keep_forward.load(Ordering::SeqCst) {
                let me2 = me.clone();
                tauri::async_runtime::spawn(async move { let _ = me2.sync_pad_forward().await; });
            }
            if me.capture_button.load(Ordering::SeqCst) {
                let me2 = me.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = me2.request("captureButton", json!({ "value": true }), 8000).await;
                });
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
            let pt = me.passthrough_args.lock().unwrap().clone();
            if let Some(args) = pt {
                let _ = me.request("passthrough", args, 8000).await;
            }
        });
    }

    pub async fn request(self: &Arc<Self>, cmd: &str, args: Value, timeout_ms: u64) -> Result<Value, String> {
        let result = self.request_inner(cmd, args, timeout_ms).await;
        if crate::debug::on() {
            crate::debug::helper(cmd, &result);
        }
        result
    }

    async fn request_inner(self: &Arc<Self>, cmd: &str, args: Value, timeout_ms: u64) -> Result<Value, String> {
        if !self.available() {
            return Err("System helper is not available".into());
        }
        if self.stopped.load(Ordering::SeqCst) {
            return Err("System helper is stopped".into());
        }
        if self.proc.lock().unwrap().is_none() {
            if self.failures.load(Ordering::SeqCst) > 5 {
                return Err("System helper keeps crashing".into());
            }
            self.start();
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        // id last: an argument must never overwrite the request id.
        let mut msg: Map<String, Value> = args.as_object().cloned().unwrap_or_default();
        msg.insert("id".into(), json!(id));
        msg.insert("cmd".into(), json!(cmd));
        let line = format!("{}\n", Value::Object(msg));
        let written = {
            let mut guard = self.proc.lock().unwrap();
            match guard.as_mut() {
                Some(p) => p.stdin.write_all(line.as_bytes()).and_then(|_| p.stdin.flush()).map_err(|e| e.to_string()),
                None => Err("System helper is not running".into()),
            }
        };
        if let Err(e) = written {
            self.pending.lock().unwrap().remove(&id);
            return Err(e);
        }
        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err("helper exited".into()),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(format!("{cmd} timed out"))
            }
        }
    }

    /// Run setters one at a time and only send the newest value (sliders fire
    /// a lot). Every caller gets the result of the last one sent.
    async fn coalesce(self: &Arc<Self>, name: &str, cmd: &'static str, args: Value, timeout_ms: u64) -> Value {
        let q = self.queues.lock().unwrap().entry(name.to_string()).or_default().clone();
        let (tx, rx) = oneshot::channel();
        let start = {
            let mut g = q.lock().unwrap();
            g.next = Some(args);
            g.waiters.push(tx);
            if !g.busy {
                g.busy = true;
                true
            } else {
                false
            }
        };
        if start {
            let me = self.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    let v = {
                        let mut g = q.lock().unwrap();
                        match g.next.take() {
                            Some(v) => v,
                            None => {
                                g.busy = false;
                                break;
                            }
                        }
                    };
                    let result = me.request(cmd, v, timeout_ms).await.unwrap_or(Value::Null);
                    let mut g = q.lock().unwrap();
                    if g.next.is_none() {
                        g.busy = false;
                        for w in g.waiters.drain(..) {
                            let _ = w.send(result.clone());
                        }
                        break;
                    }
                }
            });
        }
        rx.await.unwrap_or(Value::Null)
    }

    /* ---------------------------------------------------------------- */

    /// Now playing, with cover art only when it changed (knownKey).
    pub async fn media(self: &Arc<Self>, app: &str, known_key: &str) -> Result<Value, String> {
        let mut state = self.request("media", json!({ "app": app }), 8000).await?;
        if !state.is_object() || state["active"] != true {
            return Ok(if state.is_null() || state == false { json!({ "active": false, "sessions": [] }) } else { state });
        }
        let art_key = format!("{}|{}", crate::util::js_str(&state["app"]), crate::util::js_str(&state["key"]));
        // Some players publish metadata first, then the image several seconds later.
        let fetch = self.art.lock().unwrap().needs_fetch(&art_key);
        if fetch {
            let data = self.request("media", json!({ "app": state["app"], "art": true }), 8000).await.ok()
                .filter(|w| w["app"] == state["app"] && w["key"] == state["key"])
                .map(|mut w| w["art"].take())
                .filter(|v| v.as_str().is_some_and(|s| s.starts_with("data:image/")));
            self.art.lock().unwrap().store(&art_key, data);
        }
        let cached = self.art.lock().unwrap();
        if cached.key == art_key && cached.art.is_some() {
            if known_key != art_key {
                state["art"] = cached.art.clone().unwrap_or_default();
            }
            state["artKey"] = json!(art_key);
        } else {
            state["artKey"] = Value::Null;
        }
        Ok(state)
    }

    pub async fn set_volume(self: &Arc<Self>, v: f64) -> Value {
        self.coalesce("volume", "setVolume", json!({ "value": crate::util::js_round(v) }), 8000).await
    }

    /// The media app's own volume (the Music card), only that app's.
    pub async fn set_app_volume(self: &Arc<Self>, app: &str, v: f64) -> Value {
        self.coalesce(&format!("appVolume:{app}"), "setAppVolume", json!({ "app": app, "value": crate::util::js_round(v) }), 8000).await
    }

    pub async fn set_brightness(self: &Arc<Self>, v: f64, index: i64) -> Value {
        self.coalesce(&format!("brightness:{index}"), "setBrightness", json!({ "value": crate::util::js_round(v), "index": index }), 15000).await
    }

    // Each caller owns only its own flag. Read both after earlier writes finish.
    async fn sync_pad_forward(self: &Arc<Self>) -> Result<(), String> {
        let _guard = self.forward_gate.lock().await;
        let value = self.forward.load(Ordering::SeqCst) || self.keep_forward.load(Ordering::SeqCst);
        match self.request("padForward", json!({ "value": value }), 8000).await? {
            Value::Bool(true) => Ok(()),
            _ => Err("The helper did not confirm controller forwarding.".into()),
        }
    }

    pub async fn set_pad_forward(self: &Arc<Self>, on: bool) -> Result<(), String> {
        self.forward.store(on, Ordering::SeqCst);
        self.sync_pad_forward().await
    }

    pub async fn keep_pad_forward(self: &Arc<Self>, on: bool) -> Result<(), String> {
        self.keep_forward.store(on, Ordering::SeqCst);
        self.sync_pad_forward().await
    }

    pub async fn foreground(self: &Arc<Self>) -> Option<Value> {
        self.request("fgGet", json!({}), 3000).await.ok().filter(|v| v.is_object())
    }

    pub async fn focus_window(self: &Arc<Self>, hwnd: isize) -> bool {
        if hwnd == 0 {
            return false;
        }
        self.request("fgSet", json!({ "hwnd": hwnd }), 3000).await.ok().is_some_and(|v| crate::util::truthy(&v))
    }

    /// focus_window for a game that was in exclusive fullscreen on the monitor
    /// `onto` (x, y, w, h): if it is minimized it goes back there before it
    /// comes to the front, so it goes fullscreen on that monitor again.
    pub async fn focus_window_onto(self: &Arc<Self>, hwnd: isize, (x, y, w, h): (i32, i32, i32, i32)) -> bool {
        if hwnd == 0 {
            return false;
        }
        self.request("fgSet", json!({ "hwnd": hwnd, "x": x, "y": y, "w": w, "h": h }), 3000).await.ok().is_some_and(|v| crate::util::truthy(&v))
    }

    /// Closing stdin makes the helper resume any paused game and exit by itself.
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(mut p) = self.proc.lock().unwrap().take() {
            drop(p.stdin);
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(3));
                let _ = p.child.kill();
            });
        }
    }
}

/// Where syshelper.exe is: next to the sources while developing, installed
/// next to the launcher (a bundled resource) in release builds.
pub fn helper_path() -> PathBuf {
    if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("main").join("native").join("syshelper.exe")
    } else {
        std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.join("syshelper.exe"))).unwrap_or_default()
    }
}

#[test]
fn cover_cache_retries_late_art_without_polling_forever() {
    let mut cache = CoverCache::default();
    for _ in 0..4 {
        assert!(cache.needs_fetch("A"));
        cache.store("A", None);
        assert!(!cache.needs_fetch("A"));
        cache.retry = None;
    }
    assert!(!cache.needs_fetch("A"));
    assert!(cache.needs_fetch("B"));
    cache.store("B", Some(json!("image")));
    cache.retry = None;
    assert!(!cache.needs_fetch("B"));
}
