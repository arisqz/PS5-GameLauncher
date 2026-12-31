//! Recording and clips through OBS Studio, run silently in the background
//! (port of main/obs.js).
//!
//! The launcher starts OBS minimized to the tray and drives it over OBS's
//! built-in WebSocket server (obs-websocket 5). It uses its own profile and
//! scene collection ("PS5 Game Launcher") with a single Game Capture source,
//! so the user's own OBS setup is left alone; the previous profile and
//! collection are switched back when the launcher closes OBS again. While a
//! game runs, OBS keeps a replay buffer (the last N seconds), so "Save Recent
//! Gameplay" never has to pause or interrupt the game.

use crate::util::NoWindow;
use crate::util::{now_ms, send, truthy};
use crate::{encoders, launcher, setting};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use regex::Regex;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Seek, SeekFrom},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        LazyLock, Mutex,
    },
    time::{Duration, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};
use tokio::sync::{mpsc, oneshot};

const NAME: &str = "PS5 Game Launcher"; // profile and scene collection
const PROFILE_DIR: &str = "PS5_Game_Launcher";
const SCENE: &str = "Game";
const CAPTURE: &str = "Game Capture";
const CAPTURE_AUDIO: &str = "Game Capture (Audio)";

fn capture_method(app: &AppHandle) -> &'static str {
    match setting(app, "captureMethod").as_str() {
        Some("game") => "game",
        Some("display") => "display",
        _ => "wgc",
    }
}

fn desired_input_kind(method: &str) -> &'static str {
    match method {
        "game" => "game_capture",
        "display" => "monitor_capture",
        _ => "window_capture",
    }
}

// Adapted from ByTiku’s v2.1.0 fork (issue #52).
async fn wait_replay_state(app: &AppHandle, want_active: bool, timeout_ms: u64) -> bool {
    let end = crate::util::now_ms() + timeout_ms as i64;
    while crate::util::now_ms() < end {
        if !connected(app) {
            return false;
        }
        if let Ok(rb) = req(app, "GetReplayBufferStatus", json!({})).await {
            if truthy(&rb["outputActive"]) == want_active {
                return true;
            }
        }
        sleep(160).await;
    }
    false
}

async fn start_replay_reliable(app: &AppHandle) -> Result<bool, String> {
    let game = o(app).inner.lock().unwrap().game.clone();
    let mut last_err: Option<String> = None;
    for _ in 0..3 {
        {
            let i = o(app).inner.lock().unwrap();
            if !i.own_setup || game.is_none() || i.game != game {return Ok(false);}
        }
        if !connected(app) || !truthy(&setting(app,"captureEnabled")) {return Ok(false);}
        if req(app, "GetSceneCollectionList", json!({})).await?["currentSceneCollectionName"] != NAME {
            return Err("Switch to the launcher scene collection first.".into());
        }
        if let Ok(cur) = req(app, "GetReplayBufferStatus", json!({})).await {
            if truthy(&cur["outputActive"]) {
                return Ok(true);
            }
        }
        if let Err(e) = req(app, "StartReplayBuffer", json!({})).await {
            let low = e.to_lowercase();
            last_err = Some(e);
            if !low.contains("active") && !low.contains("running") && !low.contains("started") {
                sleep(600).await;
            }
        }
        if wait_replay_state(app, true, 3500).await {
            return Ok(true);
        }
        sleep(450).await;
    }
    if let Some(e) = last_err {
        return Err(format!("OBS could not start the replay buffer ({e})."));
    }
    Err("OBS did not start the replay buffer in time.".into())
}

async fn ensure_display_monitor(app: &AppHandle) {
    let cur = req(app, "GetInputSettings", json!({ "inputName": CAPTURE })).await.ok();
    let cur_id = cur
        .as_ref()
        .and_then(|v| v["inputSettings"]["monitor_id"].as_str())
        .unwrap_or("");
    if !cur_id.is_empty() && cur_id != "DUMMY" {
        return;
    }
    let Ok(props) = req(
        app,
        "GetInputPropertiesListPropertyItems",
        json!({ "inputName": CAPTURE, "propertyName": "monitor_id" }),
    )
    .await
    else {
        return;
    };
    let first_id = props["propertyItems"].as_array().and_then(|arr| {
        arr.iter()
            .filter(|it| it["itemEnabled"] != false)
            .filter_map(|it| it["itemValue"].as_str())
            .find(|val| !val.is_empty() && *val != "DUMMY")
            .map(str::to_string)
    });
    if let Some(monitor_id) = first_id {
        let _ = req(
            app,
            "SetInputSettings",
            json!({
                "inputName": CAPTURE,
                "inputSettings": { "monitor_id": monitor_id },
                "overlay": true
            }),
        )
        .await;
        sleep(150).await;
        let _ = fit_capture(app).await;
    }
}

async fn ensure_capture_input(app: &AppHandle, method: &str, game_only: bool) -> Result<(), String> {
    // Never edit an identically named input in the user's own collection.
    if req(app, "GetSceneCollectionList", json!({})).await?["currentSceneCollectionName"] != NAME {
        o(app).inner.lock().unwrap().own_setup = false;
        return Err("Switch to the launcher scene collection first.".into());
    }
    let want_kind = desired_input_kind(method);
    let inputs = req(app, "GetInputList", json!({})).await?;
    let list = inputs["inputs"].as_array().cloned().unwrap_or_default();
    let existing = list.iter().find(|i| i["inputName"] == CAPTURE);
    let same_kind = existing.is_some_and(|i| i["inputKind"] == want_kind);
    if existing.is_some() && !same_kind {
        req(app, "RemoveInput", json!({ "inputName": CAPTURE })).await?;
        o(app).inner.lock().unwrap().target_window = None;
    }
    if !same_kind {
        let settings = match method {
            "game" => json!({ "capture_mode": "any_fullscreen", "capture_audio": game_only, "hook_rate": 2 }),
            "display" => json!({ "method": 2, "cursor": true }),
            _ => json!({ "method": 2, "cursor": true, "priority": 2 }),
        };
        req(app, "CreateInput", json!({ "sceneName": SCENE, "inputName": CAPTURE, "inputKind": want_kind, "inputSettings": settings })).await?;
        let _ = fit_capture(app).await;
    }

    if method == "display" { ensure_display_monitor(app).await; }
    // Window and display sources both need process-loopback audio for game-only sound.
    let has_audio = list.iter().any(|i| i["inputName"] == CAPTURE_AUDIO);
    let need_audio = method != "game" && game_only;
    if need_audio && !has_audio {
        req(app, "CreateInput", json!({ "sceneName": SCENE, "inputName": CAPTURE_AUDIO, "inputKind": "wasapi_process_output_capture", "inputSettings": { "priority": 2 } })).await?;
    } else if !need_audio && has_audio {
        req(app, "RemoveInput", json!({ "inputName": CAPTURE_AUDIO })).await?;
    }
    Ok(())
}
static VIDEO_EXT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.(mp4|mkv|mov)$").unwrap());
static IMAGE_EXT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.(png|jpe?g|webp)$").unwrap());

fn sleep(ms: u64) -> tokio::time::Sleep {
    tokio::time::sleep(Duration::from_millis(ms))
}

/// "Horizon: Zero Dawn™" -> "Horizon Zero Dawn" (safe in file names).
pub fn safe_name(s: &str) -> String {
    static BAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"[<>:"/\\|?*\x00-\x1f]+"#).unwrap());
    let s: String = s.chars().filter(|c| !matches!(c, '™' | '®' | '©')).collect();
    let s = BAD.replace_all(&s, " ");
    let s: String = s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
    let s = s.trim().to_string();
    if s.is_empty() {
        "Game".into()
    } else {
        s
    }
}

/* ---------------- Video lengths from file headers ---------------- */

/// Length of a video in seconds, from the file's header (MP4/MOV: mvhd, MKV: Segment Info).
fn video_seconds(file: &Path) -> Option<f64> {
    let mut f = fs::File::open(file).ok()?;
    let size = f.metadata().ok()?.len();
    let mut read = |pos: u64, len: usize| -> Vec<u8> {
        let mut buf = vec![0u8; len];
        if f.seek(SeekFrom::Start(pos)).is_err() {
            return Vec::new();
        }
        let mut got = 0;
        while got < len {
            match f.read(&mut buf[got..]) {
                Ok(0) | Err(_) => break,
                Ok(n) => got += n,
            }
        }
        buf.truncate(got);
        buf
    };
    if file.extension().is_some_and(|e| e.eq_ignore_ascii_case("mkv")) {
        return mkv_seconds(&read(0, size.min(256 * 1024) as usize));
    }
    // Walk the boxes: top level to 'moov' (OBS writes it at the end), then to its 'mvhd'.
    let mut find = |start: u64, end: u64, want: &[u8; 4]| -> Option<(u64, u64)> {
        let mut pos = start;
        while pos + 8 <= end {
            let head = read(pos, 16);
            if head.len() < 8 {
                return None;
            }
            let mut len = u32::from_be_bytes(head[0..4].try_into().unwrap()) as u64;
            let mut hdr = 8;
            if len == 1 && head.len() >= 16 {
                len = u64::from_be_bytes(head[8..16].try_into().unwrap());
                hdr = 16;
            } else if len == 0 {
                len = end - pos;
            }
            if len < hdr {
                return None;
            }
            let box_end = pos.checked_add(len)?;
            if box_end > end {
                return None;
            }
            if &head[4..8] == want {
                return Some((pos + hdr, box_end));
            }
            pos = box_end;
        }
        None
    };
    let moov = find(0, size, b"moov")?;
    let mvhd = find(moov.0, moov.1, b"mvhd")?;
    let b = read(mvhd.0, 32);
    if b.len() < 32 {
        return None;
    }
    let v1 = b[0] == 1;
    let at = if v1 { 20 } else { 12 };
    let scale = u32::from_be_bytes(b[at..at + 4].try_into().unwrap()) as f64;
    let dur = if v1 { u64::from_be_bytes(b[24..32].try_into().unwrap()) as f64 } else { u32::from_be_bytes(b[16..20].try_into().unwrap()) as f64 };
    (scale != 0.0 && dur != 0.0).then(|| dur / scale)
}

fn mkv_seconds(buf: &[u8]) -> Option<f64> {
    let mut pos = 0usize;
    // EBML variable-length integers: IDs keep their length marker, sizes don't.
    let vint = |pos: &mut usize, id: bool| -> Option<f64> {
        let first = *buf.get(*pos)?;
        let mut len = 1;
        while len <= 8 && first & (0x80 >> (len - 1)) == 0 {
            len += 1;
        }
        if len > 8 || *pos + len > buf.len() {
            return None;
        }
        let mut val = if id {
            first as f64
        } else if len == 8 {
            0.0
        } else {
            (first & (0xffu8 >> len)) as f64
        };
        for i in 1..len {
            val = val * 256.0 + buf[*pos + i] as f64;
        }
        *pos += len;
        Some(if !id && val == 2f64.powi(7 * len as i32) - 1.0 { f64::INFINITY } else { val })
    };
    let mut scale = 1_000_000f64; // TimecodeScale default: 1 ms
    let mut duration: Option<f64> = None;
    while pos < buf.len() {
        let (Some(id), Some(size)) = (vint(&mut pos, true), vint(&mut pos, false)) else { break };
        if id == 0x18538067 as f64 || id == 0x1549a966 as f64 {
            continue; // Segment, Info: look inside
        }
        if size.is_infinite() || pos + size as usize > buf.len() {
            break;
        }
        let size = size as usize;
        if id == 0x2ad7b1 as f64 {
            scale = 0.0;
            for i in 0..size {
                scale = scale * 256.0 + buf[pos + i] as f64;
            }
        } else if id == 0x4489 as f64 {
            if size == 4 {
                if let Some(b) = buf.get(pos..pos + 4) {
                    duration = Some(f32::from_be_bytes(b.try_into().ok()?) as f64);
                }
            } else if size == 8 {
                if let Some(b) = buf.get(pos..pos + 8) {
                    duration = Some(f64::from_be_bytes(b.try_into().ok()?));
                }
            }
        }
        pos += size;
    }
    match duration {
        Some(d) if d != 0.0 && scale != 0.0 => Some(d * scale / 1e9),
        _ => None,
    }
}

fn round_seconds(s: Option<f64>) -> Value {
    match s {
        Some(s) if s != 0.0 => json!((s * 10.0).round() / 10.0),
        _ => Value::Null,
    }
}

/// OBS window string "title:class:exe" (":" escaped as #3A).
fn obs_window(title: &str, cls: &str, exe: &str) -> String {
    let esc = |s: &str| s.replace('#', "#22").replace(':', "#3A");
    format!("{}:{}:{}", esc(title), esc(cls), esc(exe))
}

/* ---------------- State ---------------- */

#[derive(Default)]
struct Inner {
    store: Value, // obs.json: password, port, pid, prevCollection, prevProfile
    index: Vec<Value>,
    state: Value,
    game: Option<Value>, // { id, name, pid }
    record_since: i64,
    replay_since: i64,
    durations: HashMap<String, Option<f64>>,
    own_setup: bool,
    target_window: Option<String>,
    target_exe: String,
    target_via: String,
    unhooked_since: i64,
    loaded_hash: String,
    gpu: Option<String>,
}

pub struct ObsState {
    inner: Mutex<Inner>,
    ws: Mutex<Option<mpsc::UnboundedSender<String>>>,
    pending: Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>,
    next_id: AtomicU64,
    conn_gen: AtomicU64,
    busy: tokio::sync::Mutex<()>,
    watch_gen: AtomicU64,
    replay_waiters: Mutex<Vec<oneshot::Sender<Option<String>>>>,
}

impl Default for ObsState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(Inner { state: json!({ "enabled": false, "installed": null, "status": "off", "error": null, "replay": false, "recording": false, "hooked": false, "version": null }), store: json!({}), ..Default::default() }),
            ws: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            conn_gen: AtomicU64::new(0),
            busy: tokio::sync::Mutex::new(()),
            watch_gen: AtomicU64::new(0),
            replay_waiters: Mutex::new(Vec::new()),
        }
    }
}

fn o(app: &AppHandle) -> &ObsState {
    &launcher(app).inner().obs
}

fn data_dir(app: &AppHandle) -> PathBuf {
    launcher(app).dirs.data.clone()
}

fn store_file(app: &AppHandle) -> PathBuf {
    data_dir(app).join("obs.json")
}
fn index_file(app: &AppHandle) -> PathBuf {
    data_dir(app).join("captures.json")
}

fn load_json(file: &Path) -> Option<Value> {
    serde_json::from_str(&fs::read_to_string(file).ok()?).ok()
}

fn save_json(file: &Path, v: &Value) {
    if let Some(d) = file.parent() {
        let _ = fs::create_dir_all(d);
    }
    let _ = fs::write(file, serde_json::to_string_pretty(v).unwrap_or_default());
}

/// Loaded on first use (after the data folder is known).
fn ensure_loaded(app: &AppHandle) {
    let mut i = o(app).inner.lock().unwrap();
    if i.store.as_object().is_some_and(|m| m.contains_key("__loaded")) {
        return;
    }
    let mut store = load_json(&store_file(app)).filter(Value::is_object).unwrap_or(json!({}));
    i.index = load_json(&index_file(app)).and_then(|v| v.as_array().cloned()).unwrap_or_default();
    store["__loaded"] = json!(true);
    i.store = store;
}

fn save_store(app: &AppHandle) {
    let mut v = o(app).inner.lock().unwrap().store.clone();
    if let Some(m) = v.as_object_mut() {
        m.remove("__loaded");
    }
    save_json(&store_file(app), &v);
}

fn save_index(app: &AppHandle) {
    let v = Value::Array(o(app).inner.lock().unwrap().index.clone());
    save_json(&index_file(app), &v);
}

/// Windows' Videos folder.
pub fn videos_dir() -> PathBuf {
    crate::winapi::known_folder(&windows::Win32::UI::Shell::FOLDERID_Videos).map(PathBuf::from).unwrap_or_else(|| PathBuf::from(std::env::var_os("USERPROFILE").unwrap_or_default()).join("Videos"))
}

/// Where captures go: Settings › Captures › folder, else Videos\PS5 Game Launcher.
pub fn dir(app: &AppHandle) -> PathBuf {
    let custom = setting(app, "captureDir").as_str().unwrap_or("").to_string();
    if custom.is_empty() {
        videos_dir().join("PS5 Game Launcher")
    } else {
        PathBuf::from(custom)
    }
}

pub fn thumb_dir(app: &AppHandle) -> PathBuf {
    data_dir(app).join("capture-thumbs")
}

pub fn connected(app: &AppHandle) -> bool {
    o(app).ws.lock().unwrap().is_some()
}

pub fn public_state(app: &AppHandle) -> Value {
    let i = o(app).inner.lock().unwrap();
    let mut s = i.state.clone();
    s["recordSince"] = json!(i.record_since);
    s["dir"] = json!(dir(app).to_string_lossy());
    s["game"] = i.game.as_ref().map(|g| g["name"].clone()).unwrap_or(Value::Null);
    s
}

fn set_state(app: &AppHandle, patch: Value) {
    {
        let mut i = o(app).inner.lock().unwrap();
        if let (Value::Object(s), Value::Object(p)) = (&mut i.state, patch) {
            for (k, v) in p {
                s.insert(k, v);
            }
        }
    }
    send(app, "capture:state", public_state(app));
}

fn state_of(app: &AppHandle, k: &str) -> Value {
    o(app).inner.lock().unwrap().state[k].clone()
}

/* ---------------- Finding and starting OBS ---------------- */

fn find_obs() -> Option<PathBuf> {
    let reg = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE).open_subkey(r"SOFTWARE\OBS Studio").ok().and_then(|k| k.get_value::<String, _>("").ok());
    let pf = std::env::var("ProgramFiles").unwrap_or_else(|_| "C:\\Program Files".into());
    [reg.map(PathBuf::from), Some(PathBuf::from(pf).join("obs-studio"))].into_iter().flatten().map(|d| d.join("bin").join("64bit").join("obs64.exe")).find(|e| e.exists())
}

fn obs_pids() -> Vec<u32> {
    crate::winapi::processes().into_iter().filter(|(_, _, n)| n.eq_ignore_ascii_case("obs64.exe")).map(|p| p.0).collect()
}

fn obs_dir() -> PathBuf {
    PathBuf::from(std::env::var_os("APPDATA").unwrap_or_default()).join("obs-studio")
}

/// OBS leaves a marker in .sentinel while it runs; one left behind (OBS was
/// killed) makes the next start wait at a "Crash detected" dialog.
fn clear_crash_markers() {
    if let Ok(rd) = fs::read_dir(obs_dir().join(".sentinel")) {
        for e in rd.flatten() {
            if e.file_name().to_string_lossy().starts_with("run_") {
                let _ = fs::remove_file(e.path());
            }
        }
    }
}

/// Turn OBS's WebSocket server on (only while OBS is closed: OBS writes the
/// file itself on exit). A password the user already set is kept.
fn prepare_websocket(app: &AppHandle) {
    let file = obs_dir().join("plugin_config").join("obs-websocket").join("config.json");
    let mut cfg = load_json(&file).filter(Value::is_object).unwrap_or(json!({}));
    {
        let mut i = o(app).inner.lock().unwrap();
        if truthy(&cfg["server_enabled"]) && truthy(&cfg["auth_required"]) && truthy(&cfg["server_password"]) {
            i.store["password"] = cfg["server_password"].clone();
            i.store["port"] = if truthy(&cfg["server_port"]) { cfg["server_port"].clone() } else { json!(4455) };
        } else {
            if !truthy(&i.store["password"]) {
                let mut b = [0u8; 12];
                let _ = getrandom(&mut b);
                i.store["password"] = json!(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b));
            }
            i.store["port"] = if truthy(&cfg["server_port"]) { cfg["server_port"].clone() } else { json!(4455) };
            for (k, v) in [("server_enabled", json!(true)), ("auth_required", json!(true)), ("server_password", i.store["password"].clone()), ("server_port", i.store["port"].clone()), ("first_load", json!(false))] {
                cfg[k] = v;
            }
            save_json(&file, &cfg);
        }
    }
    save_store(app);
}

fn getrandom(buf: &mut [u8]) -> Result<(), ()> {
    // Windows' own generator.
    unsafe { windows::Win32::Security::Cryptography::BCryptGenRandom(None, buf, windows::Win32::Security::Cryptography::BCRYPT_USE_SYSTEM_PREFERRED_RNG).ok().map_err(|_| ()) }
}

struct ObsError {
    msg: String,
    status: Option<&'static str>,
}

impl From<String> for ObsError {
    fn from(msg: String) -> Self {
        Self { msg, status: None }
    }
}

/// Start OBS (or reuse the one the launcher started before) and connect.
async fn start(app: &AppHandle) -> Result<(), ObsError> {
    let exe = find_obs();
    set_state(app, json!({ "installed": exe.is_some() }));
    let Some(exe) = exe else { return Err(ObsError { msg: "OBS Studio is not installed.".into(), status: Some("missing") }) };
    let pids = obs_pids();
    if !pids.is_empty() {
        // OBS is open. Only use it if the launcher started it (it keeps its pid).
        let mine = o(app).inner.lock().unwrap().store["pid"].as_u64().map(|p| p as u32);
        if !mine.is_some_and(|p| pids.contains(&p)) {
            return Err(ObsError { msg: "OBS is already open. Close it so the launcher can record in the background.".into(), status: Some("busy") });
        }
    } else {
        prepare_websocket(app);
        clear_crash_markers();
        let hash = write_profile(app).await.map_err(ObsError::from)?;
        o(app).inner.lock().unwrap().loaded_hash = hash;
        // Not hidden: that would also hide OBS's own dialogs. OBS puts itself in the tray.
        let child = std::process::Command::new(&exe)
            .args(["--minimize-to-tray", "--disable-shutdown-check", "--disable-updater", "--disable-missing-files-check"])
            .current_dir(exe.parent().unwrap())
            .creation_flags(0x0000_0008 | 0x0000_0200)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| ObsError::from(e.to_string()))?;
        o(app).inner.lock().unwrap().store["pid"] = json!(child.id());
        save_store(app);
    }
    // OBS takes a few seconds to bring its WebSocket server up.
    let mut last = String::from("OBS did not answer.");
    for _ in 0..40 {
        match connect(app).await {
            Ok(()) => match when_loaded(app).await {
                Ok(()) => return Ok(()),
                Err(e) => last = e,
            },
            Err(e) => {
                last = e.clone();
                if e.to_lowercase().contains("authentication") {
                    break;
                }
            }
        }
        sleep(500).await;
    }
    Err(last.into())
}

/* ---------------- obs-websocket 5 ---------------- */

fn sha256_b64(s: &str) -> String {
    base64::engine::general_purpose::STANDARD.encode(Sha256::digest(s.as_bytes()))
}

async fn connect(app: &AppHandle) -> Result<(), String> {
    use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};
    let port = o(app).inner.lock().unwrap().store["port"].as_u64().unwrap_or(4455);
    let mut req = format!("ws://127.0.0.1:{port}").into_client_request().map_err(|e| e.to_string())?;
    req.headers_mut().insert("Sec-WebSocket-Protocol", "obswebsocket.json".parse().unwrap());
    let (stream, _) = match tokio::time::timeout(Duration::from_secs(4), tokio_tungstenite::connect_async(req)).await {
        Ok(Ok(s)) => s,
        Ok(Err(_)) => return Err("OBS is not reachable.".into()),
        Err(_) => return Err("OBS did not answer.".into()),
    };
    let (mut write, mut read) = stream.split();
    let (ready_tx, ready_rx) = oneshot::channel::<Result<(), String>>();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let gen = o(app).conn_gen.fetch_add(1, Ordering::SeqCst) + 1;
    // Writer.
    tauri::async_runtime::spawn(async move {
        while let Some(text) = rx.recv().await {
            if write.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
        let _ = write.close().await;
    });
    // Reader.
    let a = app.clone();
    let tx2 = tx.clone();
    tauri::async_runtime::spawn(async move {
        let mut ready = Some(ready_tx);
        let mut close_code: Option<u16> = None;
        while let Some(msg) = read.next().await {
            let text = match msg {
                Ok(Message::Text(t)) => t.to_string(),
                Ok(Message::Close(f)) => {
                    close_code = f.map(|f| u16::from(f.code));
                    break;
                }
                Ok(_) => continue,
                Err(_) => break,
            };
            let Ok(m) = serde_json::from_str::<Value>(&text) else { continue };
            match m["op"].as_u64() {
                Some(0) => {
                    // Hello: authenticate.
                    let mut ident = json!({ "rpcVersion": 1, "eventSubscriptions": 1 | 64 });
                    let au = &m["d"]["authentication"];
                    if au.is_object() {
                        let pw = crate::util::js_str(&o(&a).inner.lock().unwrap().store["password"]);
                        let secret = sha256_b64(&format!("{pw}{}", crate::util::js_str(&au["salt"])));
                        ident["authentication"] = json!(sha256_b64(&format!("{secret}{}", crate::util::js_str(&au["challenge"]))));
                    }
                    let v = if truthy(&m["d"]["obsStudioVersion"]) { m["d"]["obsStudioVersion"].clone() } else if truthy(&m["d"]["obsWebSocketVersion"]) { m["d"]["obsWebSocketVersion"].clone() } else { Value::Null };
                    if let Value::Object(s) = &mut o(&a).inner.lock().unwrap().state {
                        s.insert("version".into(), v);
                    }
                    let _ = tx2.send(json!({ "op": 1, "d": ident }).to_string());
                }
                Some(2) => {
                    if o(&a).conn_gen.load(Ordering::SeqCst) == gen {
                        *o(&a).ws.lock().unwrap() = Some(tx2.clone());
                        if let Some(r) = ready.take() {
                            let _ = r.send(Ok(()));
                        }
                    } else {
                        break;
                    }
                }
                Some(7) => {
                    let d = &m["d"];
                    let id = crate::util::js_str(&d["requestId"]);
                    if let Some(p) = o(&a).pending.lock().unwrap().remove(&id) {
                        let r = if d["requestStatus"]["result"] == true {
                            Ok(if d["responseData"].is_object() { d["responseData"].clone() } else { json!({}) })
                        } else {
                            Err(d["requestStatus"]["comment"].as_str().filter(|c| !c.is_empty()).map(str::to_string).unwrap_or_else(|| format!("OBS refused {}", crate::util::js_str(&d["requestType"]))))
                        };
                        let _ = p.send(r);
                    }
                }
                Some(5) => on_event(&a, m["d"]["eventType"].as_str().unwrap_or(""), &m["d"]["eventData"]),
                _ => {}
            }
        }
        match ready.take() {
            Some(r) => {
                let _ = r.send(Err(if close_code == Some(4009) { "OBS authentication failed.".into() } else { "OBS closed the connection.".into() }));
            }
            None => {
                if o(&a).conn_gen.load(Ordering::SeqCst) == gen {
                    on_disconnected(&a);
                }
            }
        }
    });
    match tokio::time::timeout(Duration::from_secs(4), ready_rx).await {
        Ok(Ok(r)) => r,
        _ => {
            o(app).conn_gen.fetch_add(1, Ordering::SeqCst);
            Err("OBS did not answer.".into())
        }
    }
}

/// The WebSocket server answers before OBS has loaded its scenes ("not ready").
async fn when_loaded(app: &AppHandle) -> Result<(), String> {
    for _ in 0..60 {
        match request(app, "GetSceneCollectionList", json!({}), 10000).await {
            Ok(_) => return Ok(()),
            Err(e) if e.to_lowercase().contains("not ready") => sleep(500).await,
            Err(e) => return Err(e),
        }
    }
    Err("OBS is taking too long to start.".into())
}

async fn request(app: &AppHandle, ty: &str, data: Value, timeout_ms: u64) -> Result<Value, String> {
    let Some(tx) = o(app).ws.lock().unwrap().clone() else { return Err("Not connected to OBS.".into()) };
    let id = o(app).next_id.fetch_add(1, Ordering::SeqCst).to_string();
    let (rtx, rrx) = oneshot::channel();
    o(app).pending.lock().unwrap().insert(id.clone(), rtx);
    if tx.send(json!({ "op": 6, "d": { "requestType": ty, "requestId": id, "requestData": data } }).to_string()).is_err() {
        o(app).pending.lock().unwrap().remove(&id);
        return Err("Not connected to OBS.".into());
    }
    match tokio::time::timeout(Duration::from_millis(timeout_ms), rrx).await {
        Ok(Ok(r)) => r,
        Ok(Err(_)) => Err("OBS closed.".into()),
        Err(_) => {
            o(app).pending.lock().unwrap().remove(&id);
            Err(format!("OBS: {ty} timed out"))
        }
    }
}

async fn req(app: &AppHandle, ty: &str, data: Value) -> Result<Value, String> {
    request(app, ty, data, 10000).await
}

fn on_disconnected(app: &AppHandle) {
    *o(app).ws.lock().unwrap() = None;
    for (_, p) in o(app).pending.lock().unwrap().drain() {
        let _ = p.send(Err("OBS closed.".into()));
    }
    for w in o(app).replay_waiters.lock().unwrap().drain(..) {
        let _ = w.send(None);
    }
    {
        let mut i = o(app).inner.lock().unwrap();
        i.record_since = 0;
        i.own_setup = false;
        i.target_window = None;
    }
    unwatch(app);
    if state_of(app, "status") == "ready" {
        set_state(app, json!({ "status": "off", "replay": false, "recording": false, "hooked": false, "error": "OBS was closed." }));
    }
}

fn on_event(app: &AppHandle, ty: &str, d: &Value) {
    match ty {
        "ReplayBufferStateChanged" => {
            {
                let mut i = o(app).inner.lock().unwrap();
                if d["outputState"] == "OBS_WEBSOCKET_OUTPUT_STARTED" {
                    i.replay_since = now_ms();
                }
                if !truthy(&d["outputActive"]) {
                    i.replay_since = 0;
                }
            }
            set_state(app, json!({ "replay": truthy(&d["outputActive"]) }));
        }
        "RecordStateChanged" => {
            {
                let mut i = o(app).inner.lock().unwrap();
                if d["outputState"] == "OBS_WEBSOCKET_OUTPUT_STARTED" {
                    i.record_since = now_ms();
                }
                if d["outputState"] == "OBS_WEBSOCKET_OUTPUT_STOPPED" {
                    i.record_since = 0;
                }
            }
            set_state(app, json!({ "recording": truthy(&d["outputActive"]) }));
        }
        "ReplayBufferSaved" => {
            let p = d["savedReplayPath"].as_str().map(str::to_string);
            for w in o(app).replay_waiters.lock().unwrap().drain(..) {
                let _ = w.send(p.clone());
            }
        }
        "ExitStarted" => on_disconnected(app),
        _ => {}
    }
}

/* ---------------- Our OBS profile (written as a file) ---------------- */
// OBS builds its outputs (the replay buffer included) when it loads a profile,
// and asks to restart when a profile's audio format differs from the current
// one. So the launcher writes its profile file itself, with the audio format
// of the user's own profile, before OBS loads it.

type Ini = Vec<(String, Vec<(String, String)>)>;

fn read_ini(file: &Path) -> Ini {
    let mut out: Ini = Vec::new();
    let Ok(text) = fs::read_to_string(file) else { return out };
    let text = text.trim_start_matches('\u{feff}');
    let mut sec: Option<usize> = None;
    static SEC: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[(.+)\]$").unwrap());
    for line in text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)) {
        if let Some(m) = SEC.captures(line.trim()) {
            let name = m[1].to_string();
            sec = Some(match out.iter().position(|(n, _)| *n == name) {
                Some(i) => i,
                None => {
                    out.push((name, Vec::new()));
                    out.len() - 1
                }
            });
        } else if let (Some(s), Some(i)) = (sec, line.find('=')) {
            let (k, v) = (line[..i].to_string(), line[i + 1..].to_string());
            match out[s].1.iter_mut().find(|(x, _)| *x == k) {
                Some(slot) => slot.1 = v,
                None => out[s].1.push((k, v)),
            }
        }
    }
    out
}

fn ini_get<'a>(ini: &'a Ini, sec: &str, key: &str) -> Option<&'a str> {
    ini.iter().find(|(n, _)| n == sec)?.1.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

fn write_ini(file: &Path, ini: &Ini) -> std::io::Result<()> {
    let text: Vec<String> = ini.iter().map(|(sec, kv)| format!("[{sec}]\r\n{}\r\n", kv.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("\r\n"))).collect();
    if let Some(d) = file.parent() {
        fs::create_dir_all(d)?;
    }
    fs::write(file, format!("\u{feff}{}", text.join("\r\n")))
}

fn profile_file(dir_name: &str) -> PathBuf {
    obs_dir().join("basic").join("profiles").join(dir_name).join("basic.ini")
}

/// The folder of the profile the user has selected in OBS (not ours).
fn user_profile_dir() -> Option<String> {
    let user = read_ini(&obs_dir().join("user.ini"));
    let global = read_ini(&obs_dir().join("global.ini"));
    let d = ini_get(&user, "Basic", "ProfileDir").filter(|s| !s.is_empty()).or_else(|| ini_get(&global, "Basic", "ProfileDir").filter(|s| !s.is_empty()));
    if let Some(d) = d.filter(|d| *d != PROFILE_DIR) {
        return Some(d.to_string());
    }
    fs::read_dir(obs_dir().join("basic").join("profiles")).ok()?.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).find(|d| d != PROFILE_DIR)
}

fn screen_size() -> (i64, i64) {
    let (_, _, w, h) = crate::winapi::monitor_rect(0, 0, 1, 1);
    (w as i64, h as i64)
}

/// Our profile's settings from Settings › Captures (OBS's advanced output mode,
/// so the encoder and all of its settings can be chosen). The second value is
/// the encoder's own settings (recordEncoder.json), not part of basic.ini.
async fn profile_settings(app: &AppHandle) -> (Ini, Value) {
    let s = launcher(app).settings.lock().unwrap().data.clone();
    let seconds = { let n = crate::util::num(&s["captureClipLength"]); if n != 0.0 { n } else { 60.0 } };
    let encoder = encoder(app).await;
    let enc = encoder_settings(app, &encoder);
    // The replay buffer's memory: enough for its length at the bitrate (quality modes have none: room for 150 Mbps then).
    let peak = if encoders::uses_bitrate(&encoder, &enc) { crate::util::num(&enc["bitrate"]).max(crate::util::num(&enc["max_bitrate"])) * 1.25 } else { 150000.0 };
    let format = s["captureFormat"].as_str().filter(|f| ["mp4", "mkv", "hybrid_mp4"].contains(f)).unwrap_or("mp4").to_string();
    let (width, height) = screen_size();
    let target = crate::util::num(&s["captureResolution"]) as i64; // 0 = same as the screen
    let out_h = if target != 0 && target < height { target } else { height };
    let out_w = crate::util::js_round((width * out_h) as f64 / height as f64 / 2.0) * 2;
    let user_ini = read_ini(&profile_file(&user_profile_dir().unwrap_or_else(|| "Untitled".into())));
    let rb_size = ((seconds * peak) / 8.0 / 1000.0).ceil().max(512.0).to_string();
    let d = dir(app).to_string_lossy().into_owned();
    let fps = { let n = crate::util::num(&s["captureFps"]); if n != 0.0 { n } else { 60.0 } };
    let kv = |pairs: &[(&str, String)]| pairs.iter().map(|(k, v)| (k.to_string(), v.clone())).collect::<Vec<_>>();
    let mut audio = kv(&[
        ("SampleRate", ini_get(&user_ini, "Audio", "SampleRate").filter(|v| !v.is_empty()).unwrap_or("48000").to_string()),
        ("ChannelSetup", ini_get(&user_ini, "Audio", "ChannelSetup").filter(|v| !v.is_empty()).unwrap_or("Stereo").to_string()),
    ]);
    if let Some(m) = ini_get(&user_ini, "Audio", "MonitoringDeviceId").filter(|v| !v.is_empty()) {
        audio.push(("MonitoringDeviceId".into(), m.to_string()));
        audio.push(("MonitoringDeviceName".into(), ini_get(&user_ini, "Audio", "MonitoringDeviceName").filter(|v| !v.is_empty()).unwrap_or("Default").to_string()));
    }
    let ini: Ini = vec![
        ("General".into(), kv(&[("Name", NAME.into())])),
        ("Output".into(), kv(&[("Mode", "Advanced".into()), ("FilenameFormatting", "%CCYY-%MM-%DD %hh-%mm-%ss".into())])),
        (
            "AdvOut".into(),
            kv(&[
                ("RecType", "Standard".into()),
                ("RecFilePath", d.clone()),
                ("RecFormat2", format),
                ("Encoder", encoder.clone()),
                ("RecEncoder", encoder.clone()),
                ("RecUseRescale", "false".into()),
                ("RecTracks", "1".into()),
                ("AudioEncoder", "ffmpeg_aac".into()),
                ("RecAudioEncoder", "ffmpeg_aac".into()),
                ("Track1Bitrate", "192".into()),
                ("RecRB", "true".into()),
                ("RecRBTime", seconds.to_string()),
                ("RecRBSize", rb_size.clone()),
            ]),
        ),
        // The replay buffer's file names come from here in both modes.
        ("SimpleOutput".into(), kv(&[("FilePath", d), ("RecRB", "true".into()), ("RecRBTime", seconds.to_string()), ("RecRBSize", rb_size), ("RecRBPrefix", "Clip".into())])),
        (
            "Video".into(),
            kv(&[("BaseCX", width.to_string()), ("BaseCY", height.to_string()), ("OutputCX", out_w.to_string()), ("OutputCY", out_h.to_string()), ("FPSType", "1".into()), ("FPSInt", fps.to_string()), ("ScaleType", "bicubic".into())]),
        ),
        ("Audio".into(), audio),
    ];
    (ini, enc)
}

fn settings_hash(ini: &Ini, enc: &Value) -> String {
    use sha1::Digest as _;
    let text = format!("{:?}|{}", ini, enc);
    sha1::Sha1::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Write our settings into the profile file (OBS must not have it loaded). Returns their hash.
async fn write_profile(app: &AppHandle) -> Result<String, String> {
    let (ours, enc) = profile_settings(app).await;
    let file = profile_file(PROFILE_DIR);
    let mut ini = read_ini(&file);
    for (sec, kv) in &ours {
        let at = match ini.iter().position(|(n, _)| n == sec) {
            Some(i) => i,
            None => {
                ini.push((sec.clone(), Vec::new()));
                ini.len() - 1
            }
        };
        for (k, v) in kv {
            match ini[at].1.iter_mut().find(|(x, _)| x == k) {
                Some(slot) => slot.1 = v.clone(),
                None => ini[at].1.push((k.clone(), v.clone())),
            }
        }
    }
    write_ini(&file, &ini).map_err(|e| e.to_string())?;
    // The encoder's own settings (advanced mode reads them from these files).
    let json = serde_json::to_string_pretty(&enc).unwrap_or_default();
    let d = file.parent().unwrap();
    fs::write(d.join("recordEncoder.json"), &json).map_err(|e| e.to_string())?;
    fs::write(d.join("streamEncoder.json"), &json).map_err(|e| e.to_string())?;
    Ok(settings_hash(&ours, &enc))
}

async fn profiles_hash(app: &AppHandle) -> String {
    let (ini, enc) = profile_settings(app).await;
    settings_hash(&ini, &enc)
}

/// Our own scene collection and profile (the user's current ones are remembered).
async fn use_own_setup(app: &AppHandle) -> Result<(), String> {
    let cols = req(app, "GetSceneCollectionList", json!({})).await?;
    if cols["currentSceneCollectionName"] != NAME {
        o(app).inner.lock().unwrap().store["prevCollection"] = cols["currentSceneCollectionName"].clone();
        if cols["sceneCollections"].as_array().is_some_and(|a| a.iter().any(|c| c == NAME)) {
            request(app, "SetCurrentSceneCollection", json!({ "sceneCollectionName": NAME }), 30000).await?;
        } else {
            request(app, "CreateSceneCollection", json!({ "sceneCollectionName": NAME }), 30000).await?;
        }
        sleep(800).await;
    }
    let profiles = req(app, "GetProfileList", json!({})).await?;
    if profiles["currentProfileName"] != NAME {
        o(app).inner.lock().unwrap().store["prevProfile"] = profiles["currentProfileName"].clone();
        // The file was written before OBS started, so OBS knows the profile.
        if profiles["profiles"].as_array().is_some_and(|a| a.iter().any(|c| c == NAME)) {
            request(app, "SetCurrentProfile", json!({ "profileName": NAME }), 30000).await?;
        } else {
            return Err("OBS did not pick up the launcher profile. Close OBS and try again.".into());
        }
        sleep(800).await;
    }
    save_store(app);
    let scenes = req(app, "GetSceneList", json!({})).await?;
    if !scenes["scenes"].as_array().is_some_and(|a| a.iter().any(|s| s["sceneName"] == SCENE)) {
        req(app, "CreateScene", json!({ "sceneName": SCENE })).await?;
    }
    req(app, "SetCurrentProgramScene", json!({ "sceneName": SCENE })).await?;
    Ok(())
}

/// The graphics cards' names (lower case, "|" between them).
fn gpu_names() -> String {
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1};
    let mut names = Vec::new();
    unsafe {
        if let Ok(f) = CreateDXGIFactory1::<IDXGIFactory1>() {
            let mut i = 0;
            while let Ok(a) = f.EnumAdapters1(i) {
                if let Ok(d) = a.GetDesc1() {
                    let end = d.Description.iter().position(|&c| c == 0).unwrap_or(d.Description.len());
                    names.push(String::from_utf16_lossy(&d.Description[..end]));
                }
                i += 1;
            }
        }
    }
    names.join("|").to_lowercase()
}

/// The encoders OBS can use here (encoders.rs), with what each can be set to.
pub(crate) fn encoder_list(app: &AppHandle) -> Value {
    let gpu = {
        let mut i = o(app).inner.lock().unwrap();
        if i.gpu.is_none() {
            i.gpu = Some(gpu_names());
        }
        i.gpu.clone().unwrap_or_default()
    };
    encoders::available(&obs_dir(), &gpu)
}

/// The video encoder (an OBS encoder id): the one picked in Settings › Captures
/// if OBS has it, else the hardware one for the chosen codec.
async fn encoder(app: &AppHandle) -> String {
    let s = launcher(app).settings.lock().unwrap().data.clone();
    let list = encoder_list(app)["encoders"].as_array().cloned().unwrap_or_default();
    let want = s["captureEncoder"].as_str().filter(|w| !w.is_empty()).unwrap_or("auto").to_string();
    if list.iter().any(|e| e["id"] == want.as_str()) {
        return want;
    }
    let codec = s["captureCodec"].as_str().filter(|c| !c.is_empty()).unwrap_or("h264");
    let family = match want.as_str() {
        "amd" => Some("amf"),
        "nvenc" => Some("nvenc"),
        "qsv" => Some("qsv"),
        "x264" => Some("x264"),
        _ => None,
    };
    let for_codec: Vec<&Value> = list.iter().filter(|e| e["codec"] == codec).collect();
    let pick = family
        .and_then(|f| for_codec.iter().find(|e| e["family"] == f).copied())
        .or_else(|| for_codec.iter().find(|e| e["hw"] == true).copied())
        .or_else(|| for_codec.first().copied())
        .or_else(|| list.iter().find(|e| e["codec"] == "h264" && e["hw"] == true))
        .or_else(|| list.iter().find(|e| e["id"] == "obs_x264"));
    pick.and_then(|p| p["id"].as_str()).unwrap_or("obs_x264").to_string()
}

/// An encoder's settings: what was set for it in Settings › Captures over its
/// defaults. Never set yet: the old quality setting decides.
fn encoder_settings(app: &AppHandle, id: &str) -> Value {
    let s = launcher(app).settings.lock().unwrap().data.clone();
    let mut own = s["captureEnc"][id].clone();
    if !truthy(&own) {
        own = Value::Null;
        if let Some(d) = encoders::describe(id) {
            let rcs = d["rateControls"].as_array().cloned().unwrap_or_default();
            if s["captureQuality"] == "standard" {
                let rc = rcs.iter().find(|r| r["value"] == "CBR").or_else(|| rcs.iter().find(|r| truthy(&r["bitrate"])));
                let b = crate::util::num(&s["captureBitrate"]);
                own = json!({ "rate_control": rc.map(|r| r["value"].clone()).unwrap_or(d["defaults"]["rate_control"].clone()), "bitrate": if b != 0.0 { b } else { 20000.0 } });
            } else if s["captureQuality"] == "best" {
                if let Some(q) = rcs.iter().find(|r| r["value"] == d["defaults"]["rate_control"]).and_then(|r| r["quality"].as_str()) {
                    let v = (crate::util::num(&d["defaults"][q]) - 3.0).max(crate::util::num(&d["qualityMin"]));
                    own = json!({ q: v });
                }
            }
        }
    }
    encoders::settings_for(id, &own)
}

/// For Settings › Captures: what can be chosen, and what is in use.
pub async fn encoder_info(app: &AppHandle) -> Value {
    let l = encoder_list(app);
    let current = encoder(app).await;
    let s = launcher(app).settings.lock().unwrap().data.clone();
    let list: Vec<Value> = l["encoders"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|e| {
            let mut m = e.as_object().cloned().unwrap_or_default();
            if let Some(Value::Object(d)) = encoders::describe(e["id"].as_str().unwrap_or("")) {
                for (k, v) in d {
                    m.insert(k, v);
                }
            }
            Value::Object(m)
        })
        .collect();
    let chosen = if list.iter().any(|e| e["id"] == s["captureEncoder"]) { s["captureEncoder"].clone() } else { json!("auto") };
    json!({
        "encoders": list,
        "fromObs": l["fromObs"],
        "current": current,
        "codec": encoders::by_id(&current).map(|(_, c)| json!(c)).unwrap_or_else(|| if truthy(&s["captureCodec"]) { s["captureCodec"].clone() } else { json!("h264") }),
        "chosen": chosen,
        "settings": encoder_settings(app, &current),
    })
}

/// Settings › Captures changed (or a game starts): bring our profile up to
/// date. Changed output settings mean loading the profile again, which OBS
/// only allows while nothing records. Returns whether an output is busy.
async fn apply_settings(app: &AppHandle) -> Result<bool, String> {
    let s = launcher(app).settings.lock().unwrap().data.clone();
    let _ = tokio::fs::create_dir_all(dir(app)).await;
    let rb = req(app, "GetReplayBufferStatus", json!({})).await.unwrap_or(json!({}));
    let busy = truthy(&rb["outputActive"]) || truthy(&req(app, "GetRecordStatus", json!({})).await?["outputActive"]);
    let hash = profiles_hash(app).await;
    if !busy && hash != o(app).inner.lock().unwrap().loaded_hash {
        let prev = o(app).inner.lock().unwrap().store["prevProfile"].as_str().map(str::to_string);
        let other = match prev {
            Some(p) => Some(p),
            None => req(app, "GetProfileList", json!({})).await?["profiles"].as_array().and_then(|a| a.iter().filter_map(|p| p.as_str()).find(|p| *p != NAME).map(str::to_string)),
        };
        if let Some(other) = other {
            // Away (OBS saves our profile), rewrite the file, and back again.
            request(app, "SetCurrentProfile", json!({ "profileName": other }), 30000).await?;
            sleep(500).await;
            let h = write_profile(app).await?;
            o(app).inner.lock().unwrap().loaded_hash = h;
            request(app, "SetCurrentProfile", json!({ "profileName": NAME }), 30000).await?;
            sleep(800).await;
        }
    }
    let _ = req(app, "SetRecordDirectory", json!({ "recordDirectory": dir(app).to_string_lossy() })).await;
    let method = capture_method(app);
    let game_only = s["captureGameAudioOnly"] != false;
    // Audio: game audio via Game Capture or WASAPI Process Loopback (for WGC), or full desktop audio.
    if method == "game" {
        req(app, "SetInputSettings", json!({ "inputName": CAPTURE, "inputSettings": { "capture_audio": game_only } })).await?;
    }
    let special = req(app, "GetSpecialInputs", json!({})).await?;
    for name in ["desktop1", "desktop2"] {
        if truthy(&special[name]) {
            req(app, "SetInputMute", json!({ "inputName": special[name], "inputMuted": game_only })).await?;
        }
    }
    if truthy(&special["mic1"]) {
        let _ = req(app, "SetInputMute", json!({ "inputName": special["mic1"], "inputMuted": !truthy(&s["captureMic"]) })).await;
    }
    Ok(busy)
}

/// "2026-10-12 19-00-21.mp4" -> "<Game> 2026-10-12 19-00-21.mp4" once OBS has let go of it.
async fn name_for_game(app: &AppHandle, file: &str) -> String {
    let game = safe_name(o(app).inner.lock().unwrap().game.as_ref().and_then(|g| g["name"].as_str()).unwrap_or(""));
    static CLIP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^Clip\s*").unwrap());
    let base = CLIP.replace(&crate::util::basename(file), "").into_owned();
    let ext = crate::util::extname_raw(&base);
    let dir = crate::util::dirname(file);
    let mut target = crate::util::join(&[&dir, &format!("{game} {base}")]);
    // Never replace another capture saved in the same second.
    let mut n = 2;
    while Path::new(&target).exists() {
        let stem = &base[..base.len() - ext.len()];
        target = crate::util::join(&[&dir, &format!("{game} {stem} ({n}){ext}")]);
        n += 1;
    }
    for _ in 0..20 {
        if tokio::fs::rename(file, &target).await.is_ok() {
            return target;
        }
        sleep(250).await;
    }
    file.to_string()
}

/// OBS's own entry ("title:class:exe") for a window of this executable, from Game Capture's window list.
async fn window_for(app: &AppHandle, exe: &str) -> Option<String> {
    let want = exe.to_lowercase();
    if want.is_empty() {
        return None;
    }
    let source = if capture_method(app) == "display" { CAPTURE_AUDIO } else { CAPTURE };
    let r = req(app, "GetInputPropertiesListPropertyItems", json!({ "inputName": source, "propertyName": "window" })).await.ok()?;
    let parts = |v: &str| v.split(':').map(|s| s.replace("#3A", ":").replace("#22", "#")).collect::<Vec<_>>();
    // The list starts with the current setting when that window isn't open (disabled, maybe without a class): skip it.
    r["propertyItems"].as_array()?.iter().find_map(|i| {
        let v = i["itemValue"].as_str().unwrap_or("");
        let p = parts(v);
        let cls = p.get(1).map(String::as_str).unwrap_or("");
        let file = p.get(2).map(String::as_str).unwrap_or("");
        (i["itemEnabled"] != false && !cls.is_empty() && file.to_lowercase() == want).then(|| v.to_string())
    })
}

/// Point the capture source at the running game's window (or keep full display for Display Capture).
async fn target(app: &AppHandle, pid: u64, foreground: bool) -> Result<(), String> {
    let method = capture_method(app);
    let game_only = setting(app, "captureGameAudioOnly") != false;
    if method == "display" && !game_only {
        let mut i = o(app).inner.lock().unwrap();
        i.target_via = "display".into();
        i.target_window = Some("display".into());
        return Ok(());
    }
    let exe = launcher(app).system.request("procPath", json!({ "pid": pid }), 4000).await.ok().map(|v| crate::util::basename(&crate::util::js_str(&v))).filter(|e| e != "null").unwrap_or_default();
    o(app).inner.lock().unwrap().target_exe = exe.clone();
    let mut window = window_for(app, &exe).await;
    let mut via = "exe";
    if window.is_none() && foreground && method == "game" {
        // The game's own process has no window (started through a small launcher
        // process): take the big window in front, if it isn't the launcher's own.
        if let Some(fg) = launcher(app).system.foreground().await {
            let n = |k: &str| crate::util::num(&fg[k]);
            let mw = if n("mw") != 0.0 { n("mw") } else { 1920.0 };
            let mh = if n("mh") != 0.0 { n("mh") } else { 1080.0 };
            let big = n("w") * n("h") >= 0.35 * mw * mh;
            let name = fg["name"].as_str().unwrap_or("");
            if big && n("pid") as u32 != std::process::id() && !Regex::new(r"(?i)^(obs64|explorer)$").unwrap().is_match(name) {
                window = window_for(app, &format!("{name}.exe")).await;
                via = "foreground";
            }
        }
    }
    if window.is_none() && !exe.is_empty() {
        window = Some(obs_window(&exe, &exe, &exe)); // not open yet: OBS keeps looking for the .exe
    }
    let input = match (method, &window) {
        ("game", Some(w)) => json!({ "capture_mode": "window", "window": w, "priority": 2, "hook_rate": 2 }),
        ("game", None) => json!({ "capture_mode": "any_fullscreen", "hook_rate": 2 }),
        (_, Some(w)) => json!({ "method": 2, "window": w, "priority": 2, "cursor": true }),
        (_, None) => json!({ "method": 2, "cursor": true, "priority": 2 }),
    };
    let key = format!("{method}:{game_only}:{}", window.as_deref().unwrap_or("*"));
    if o(app).inner.lock().unwrap().target_window.as_deref() == Some(key.as_str()) {
        return Ok(());
    }
    if method != "display" {
        req(app, "SetInputSettings", json!({ "inputName": CAPTURE, "inputSettings": input })).await?;
    }
    if method != "game" && game_only {
        let w = window.as_deref().ok_or("Waiting for the game audio source.")?;
        req(app, "SetInputSettings", json!({ "inputName": CAPTURE_AUDIO, "inputSettings": { "window": w, "priority": 2 } })).await?;
    }
    let mut i = o(app).inner.lock().unwrap();
    i.target_via = via.into();
    i.target_window = Some(key);
    Ok(())
}

/// Scale the capture to fill the canvas, whatever resolution the game runs at.
async fn fit_capture(app: &AppHandle) -> Result<(), String> {
    let v = req(app, "GetVideoSettings", json!({})).await?;
    let id = req(app, "GetSceneItemId", json!({ "sceneName": SCENE, "sourceName": CAPTURE })).await?["sceneItemId"].clone();
    req(
        app,
        "SetSceneItemTransform",
        json!({ "sceneName": SCENE, "sceneItemId": id, "sceneItemTransform": { "positionX": 0, "positionY": 0, "alignment": 5, "boundsType": "OBS_BOUNDS_SCALE_INNER", "boundsAlignment": 0, "boundsWidth": v["baseWidth"], "boundsHeight": v["baseHeight"] } }),
    )
    .await
    .map(|_| ())
}

/// Whether Game Capture has a picture (it reports a size only while hooked).
async fn hooked(app: &AppHandle) -> Result<bool, String> {
    let id = req(app, "GetSceneItemId", json!({ "sceneName": SCENE, "sourceName": CAPTURE })).await?["sceneItemId"].clone();
    let t = req(app, "GetSceneItemTransform", json!({ "sceneName": SCENE, "sceneItemId": id })).await?;
    let t = &t["sceneItemTransform"];
    Ok(crate::util::num(&t["sourceWidth"]) > 0.0 && crate::util::num(&t["sourceHeight"]) > 0.0)
}

/// While a game runs: keep Game Capture on it, retargeting while OBS has no picture.
fn watch(app: &AppHandle) {
    let ob = o(app);
    if ob.watch_gen.load(Ordering::SeqCst) % 2 == 1 {
        return; // running already
    }
    let gen = ob.watch_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            sleep(3000).await;
            if o(&app).watch_gen.load(Ordering::SeqCst) != gen {
                return;
            }
            let _ = check_hook(&app).await;
        }
    });
}

fn unwatch(app: &AppHandle) {
    let ob = o(app);
    if ob.watch_gen.load(Ordering::SeqCst) % 2 == 1 {
        ob.watch_gen.fetch_add(1, Ordering::SeqCst);
    }
    ob.inner.lock().unwrap().unhooked_since = 0;
}

async fn check_hook(app: &AppHandle) -> Result<(), String> {
    let game = {
        let i = o(app).inner.lock().unwrap();
        if !connected(app) || !i.own_setup {
            return Ok(());
        }
        i.game.clone()
    };
    let Some(game) = game else { return Ok(()) };
    let Ok(_free) = o(app).busy.try_lock() else { return Ok(()) };
    let ok = hooked(app).await?;
    if state_of(app, "hooked") != ok {
        set_state(app, json!({ "hooked": ok }));
    }
    let now = now_ms();
    let pid = game["pid"].as_u64().unwrap_or(0);
    if ok {
        let (via, exe) = {
            let mut i = o(app).inner.lock().unwrap();
            i.unhooked_since = 0;
            (i.target_via.clone(), i.target_exe.clone())
        };
        // Took the window in front; switch to the game's own window once it has one.
        if via == "foreground" && window_for(app, &exe).await.is_some() {
            target(app, pid, false).await?;
        }
        return Ok(());
    }
    let since = {
        let mut i = o(app).inner.lock().unwrap();
        if i.unhooked_since == 0 {
            i.unhooked_since = now;
        }
        i.unhooked_since
    };
    if now - since >= 6000 {
        target(app, pid, now - since >= 15000).await?;
    }
    Ok(())
}

/* ---------------- Lifecycle ---------------- */

/// Bring OBS up and the replay buffer running for the current game.
async fn ensure(app: &AppHandle) {
    let ob = o(app);
    let Ok(_one) = ob.busy.try_lock() else {
        let _wait = ob.busy.lock().await;
        return;
    };
    ensure_loaded(app);
    if !truthy(&setting(app, "captureEnabled")) {
        return;
    }
    let r: Result<(), ObsError> = async {
        if !connected(app) {
            set_state(app, json!({ "status": "starting", "error": null }));
            start(app).await?;
        }
        // Never touch outputs before our own profile and collection are active.
        if !o(app).inner.lock().unwrap().own_setup {
            use_own_setup(app).await?;
            o(app).inner.lock().unwrap().own_setup = true;
        }
        ensure_capture_input(app, capture_method(app), setting(app, "captureGameAudioOnly") != false).await?;
        let game = o(app).inner.lock().unwrap().game.clone();
        if let Some(g) = &game {
            target(app, g["pid"].as_u64().unwrap_or(0), false).await?;
        }
        let busy = apply_settings(app).await?;
        let _ = fit_capture(app).await;
        let mut replay_error = None;
        if game.is_some() {
            watch(app);
            if !busy {
                replay_error = start_replay_reliable(app).await.err();
            }
        }
        let rb = req(app, "GetReplayBufferStatus", json!({})).await?;
        let rec = req(app, "GetRecordStatus", json!({})).await?;
        set_state(app, json!({ "status": "ready", "error": replay_error, "replay": truthy(&rb["outputActive"]), "recording": truthy(&rec["outputActive"]) }));
        Ok(())
    }
    .await;
    if let Err(e) = r {
        set_state(app, json!({ "status": e.status.unwrap_or("error"), "error": e.msg, "replay": false }));
    }
}

/// The running games changed (game monitor).
pub async fn on_running(app: &AppHandle, list: Value) {
    ensure_loaded(app);
    let mut running: Vec<Value> = list.as_array().cloned().unwrap_or_default();
    running.sort_by_key(|r| -r["since"].as_i64().unwrap_or(0));
    let next = running.first().map(|cur| {
        let id = cur["id"].as_str().unwrap_or("");
        let name = crate::library::find(app, id).and_then(|g| g["name"].as_str().map(str::to_string)).unwrap_or_else(|| "Game".into());
        json!({ "id": cur["id"], "pid": cur["pid"], "name": name })
    });
    let (changed, prev_game) = {
        let mut i = o(app).inner.lock().unwrap();
        let prev = i.game.clone();
        let changed = next.as_ref().map(|n| n["pid"].clone()) != prev.as_ref().map(|g| g["pid"].clone());
        i.game = next.clone();
        (changed, prev)
    };
    if !changed || !truthy(&setting(app, "captureEnabled")) {
        return;
    }
    {
        let mut i = o(app).inner.lock().unwrap();
        i.target_window = None;
        i.unhooked_since = 0;
    }
    if state_of(app, "hooked") == true {
        set_state(app, json!({ "hooked": false }));
    }
    if next.is_some() {
        // Settings (file names, video) can only change while the outputs are idle.
        if connected(app) {
            let _ = req(app, "StopReplayBuffer", json!({})).await;
            sleep(400).await;
        }
        ensure(app).await;
    } else if connected(app) {
        unwatch(app);
        if state_of(app, "recording") == true {
            let game = prev_game.unwrap_or_else(|| json!({ "id": Value::Null, "name": "Game" }));
            let _ = stop_recording(app, &game).await;
        }
        let _ = req(app, "StopReplayBuffer", json!({})).await;
        set_state(app, json!({ "replay": false }));
    }
}

/// Settings › Captures changed.
pub async fn on_settings(app: &AppHandle) {
    ensure_loaded(app);
    o(app).inner.lock().unwrap().target_window = None;
    if !truthy(&setting(app, "captureEnabled")) {
        shutdown(app).await;
        set_state(app, json!({ "status": "off", "error": null }));
        return;
    }
    if connected(app) && state_of(app, "replay") == true {
        let _ = req(app, "StopReplayBuffer", json!({})).await;
        sleep(400).await;
    }
    let has_game = o(app).inner.lock().unwrap().game.is_some();
    if connected(app) || has_game {
        ensure(app).await;
    } else {
        set_state(app, json!({ "status": "idle", "error": null, "installed": find_obs().is_some() }));
    }
}

/// Close OBS again if the launcher started it, restoring the user's setup.
pub async fn shutdown(app: &AppHandle) {
    ensure_loaded(app);
    unwatch(app);
    if connected(app) {
        if state_of(app, "recording") == true {
            let _ = req(app, "StopRecord", json!({})).await;
        }
        let _ = req(app, "StopReplayBuffer", json!({})).await;
        let (pc, pp) = {
            let i = o(app).inner.lock().unwrap();
            (i.store["prevCollection"].as_str().map(str::to_string), i.store["prevProfile"].as_str().map(str::to_string))
        };
        if let Some(c) = pc {
            let _ = request(app, "SetCurrentSceneCollection", json!({ "sceneCollectionName": c }), 30000).await;
        }
        if let Some(p) = pp {
            let _ = request(app, "SetCurrentProfile", json!({ "profileName": p }), 30000).await;
        }
    }
    let pid = {
        let mut i = o(app).inner.lock().unwrap();
        if let Some(m) = i.store.as_object_mut() {
            m.remove("prevCollection");
            m.remove("prevProfile");
        }
        i.store["pid"].as_u64().map(|p| p as u32)
    };
    o(app).conn_gen.fetch_add(1, Ordering::SeqCst);
    *o(app).ws.lock().unwrap() = None; // the writer task ends and closes the socket
    {
        let mut i = o(app).inner.lock().unwrap();
        i.own_setup = false;
        i.target_window = None;
    }
    if let Some(pid) = pid {
        // A normal close request (OBS exits cleanly within a second or two).
        let taskkill = move |force: bool| {
            let mut c = std::process::Command::new("taskkill");
            c.args(["/PID", &pid.to_string()]);
            if force {
                c.arg("/F");
            }
            let _ = c.no_window().output();
        };
        let _ = tauri::async_runtime::spawn_blocking(move || taskkill(false)).await;
        for _ in 0..12 {
            let alive = tauri::async_runtime::spawn_blocking(obs_pids).await.unwrap_or_default().contains(&pid);
            if !alive {
                break;
            }
            sleep(500).await;
        }
        if tauri::async_runtime::spawn_blocking(obs_pids).await.unwrap_or_default().contains(&pid) {
            let _ = tauri::async_runtime::spawn_blocking(move || taskkill(true)).await;
        }
    }
    if let Some(m) = o(app).inner.lock().unwrap().store.as_object_mut() {
        m.remove("pid");
    }
    save_store(app);
    set_state(app, json!({ "status": "off", "replay": false, "recording": false, "hooked": false }));
}

/* ---------------- Captures ---------------- */

fn ready(app: &AppHandle) -> Result<Value, String> {
    if !truthy(&setting(app, "captureEnabled")) {
        return Err("Turn on recording in Settings › Captures.".into());
    }
    let (game, own) = {
        let i = o(app).inner.lock().unwrap();
        (i.game.clone(), i.own_setup)
    };
    let Some(game) = game else { return Err("Start a game to capture it.".into()) };
    if !connected(app) || !own {
        return Err(state_of(app, "error").as_str().filter(|e| !e.is_empty()).unwrap_or("OBS is still starting.").to_string());
    }
    Ok(game)
}

/// A small picture of the game right now (gallery thumbnail).
async fn thumbnail(app: &AppHandle, for_file: &str) -> Option<String> {
    let name = format!("{}.jpg", crate::util::basename(for_file));
    let file = thumb_dir(app).join(&name);
    let _ = tokio::fs::create_dir_all(thumb_dir(app)).await;
    req(app, "SaveSourceScreenshot", json!({ "sourceName": CAPTURE, "imageFormat": "jpg", "imageFilePath": file.to_string_lossy(), "imageWidth": 480, "imageCompressionQuality": 80 })).await.ok().map(|_| name)
}

fn add_to_index(app: &AppHandle, entry: Value) {
    {
        let mut i = o(app).inner.lock().unwrap();
        let file = entry["file"].clone();
        i.index.retain(|e| e["file"] != file);
        i.index.insert(0, entry);
        i.index.truncate(2000);
    }
    save_index(app);
}

/// Save the replay buffer ("Save Recent Gameplay").
pub async fn save_clip(app: &AppHandle) -> Result<Value, String> {
    ensure_loaded(app);
    let game = ready(app)?;
    if state_of(app, "replay") != true {
        if !start_replay_reliable(app).await? {return Err("Replay capture is no longer active.".into());}
        set_state(app,json!({"replay":true}));
        return Err("Replay buffer started. Play for a few seconds and try again.".into());
    }
    let (tx, rx) = oneshot::channel();
    o(app).replay_waiters.lock().unwrap().push(tx);
    req(app, "SaveReplayBuffer", json!({})).await?;
    let mut file = tokio::time::timeout(Duration::from_secs(15), rx).await.ok().and_then(|r| r.ok()).flatten();
    if file.is_none() {
        file = req(app, "GetLastReplayBufferReplay", json!({})).await.ok().and_then(|v| v["savedReplayPath"].as_str().map(str::to_string));
    }
    let Some(file) = file.filter(|f| !f.is_empty()) else { return Err("OBS did not save the clip.".into()) };
    let file = name_for_game(app, &file).await;
    // The real length: shorter than the setting when the game hasn't been running that long.
    let max = { let n = crate::util::num(&setting(app, "captureClipLength")); if n != 0.0 { n } else { 60.0 } };
    let f2 = PathBuf::from(&file);
    let probed = tauri::async_runtime::spawn_blocking(move || video_seconds(&f2)).await.ok().flatten();
    let since = o(app).inner.lock().unwrap().replay_since;
    let seconds = probed.or(Some(if since != 0 { max.min((now_ms() - since) as f64 / 1000.0) } else { max }));
    let entry = json!({ "file": crate::util::basename(&file), "type": "clip", "game": game["name"], "gameId": game["id"], "time": now_ms(), "thumb": thumbnail(app, &file).await, "seconds": round_seconds(seconds), "probed": probed.is_some() });
    add_to_index(app, entry.clone());
    Ok(describe(&entry))
}

pub async fn screenshot(app: &AppHandle) -> Result<Value, String> {
    ensure_loaded(app);
    let game = ready(app)?;
    let ext = if setting(app, "captureShotFormat") == "jpg" { "jpg" } else { "png" };
    let t = crate::winapi::local_now();
    let stem = format!("{} {:04}-{:02}-{:02} {:02}-{:02}-{:02}", safe_name(game["name"].as_str().unwrap_or("")), t.0, t.1, t.2, t.3, t.4, t.5);
    let d = dir(app);
    let mut name = format!("{stem}.{ext}");
    let mut n = 2;
    while d.join(&name).exists() {
        name = format!("{stem} ({n}).{ext}");
        n += 1;
    }
    let _ = tokio::fs::create_dir_all(&d).await;
    if let Err(e) = req(app, "SaveSourceScreenshot", json!({ "sourceName": CAPTURE, "imageFormat": ext, "imageFilePath": d.join(&name).to_string_lossy(), "imageCompressionQuality": 95 })).await {
        // Game Capture has no picture (not hooked yet, or the game blocks capture).
        return Err(if e.to_lowercase().contains("render") { "The game isn’t being captured. Some games block capture tools.".into() } else { e });
    }
    let entry = json!({ "file": name, "type": "screenshot", "game": game["name"], "gameId": game["id"], "time": now_ms(), "thumb": null });
    add_to_index(app, entry.clone());
    Ok(describe(&entry))
}

/// Start a recording, or stop the running one (returns the saved file then).
pub async fn toggle_recording(app: &AppHandle) -> Result<Value, String> {
    ensure_loaded(app);
    let game = ready(app)?;
    let st = req(app, "GetRecordStatus", json!({})).await?;
    if !truthy(&st["outputActive"]) {
        req(app, "StartRecord", json!({})).await?;
        o(app).inner.lock().unwrap().record_since = now_ms();
        set_state(app, json!({ "recording": true }));
        return Ok(json!({ "started": true }));
    }
    stop_recording(app, &game).await
}

/// Stop an active OBS recording (works even after the game exited and `i.game` became None).
async fn stop_recording(app: &AppHandle, game: &Value) -> Result<Value, String> {
    let thumb = thumbnail(app, &format!("rec-{}", now_ms())).await;
    let since = o(app).inner.lock().unwrap().record_since;
    let r = match request(app, "StopRecord", json!({}), 30000).await {
        Ok(r) => r,
        Err(e) => {
            if let Some(t) = thumb {
                let _ = tokio::fs::remove_file(thumb_dir(app).join(t)).await;
            }
            return Err(e);
        }
    };
    o(app).inner.lock().unwrap().record_since = 0;
    set_state(app, json!({ "recording": false }));
    let Some(out) = r["outputPath"].as_str().filter(|p| !p.is_empty()) else {
        if let Some(t) = thumb {
            let _ = tokio::fs::remove_file(thumb_dir(app).join(t)).await;
        }
        return Ok(json!({ "stopped": true }));
    };
    let out = name_for_game(app, out).await;
    let mut thumb_name: Option<String> = None;
    if let Some(t) = thumb {
        let want = format!("{}.jpg", crate::util::basename(&out));
        thumb_name = Some(if tokio::fs::rename(thumb_dir(app).join(&t), thumb_dir(app).join(&want)).await.is_ok() { want } else { t });
    }
    let f2 = PathBuf::from(&out);
    let probed = tauri::async_runtime::spawn_blocking(move || video_seconds(&f2)).await.ok().flatten();
    let seconds = probed.or_else(|| (since != 0).then(|| (now_ms() - since) as f64 / 1000.0));
    let entry = json!({ "file": crate::util::basename(&out), "type": "video", "game": game["name"], "gameId": game["id"], "time": now_ms(), "thumb": thumb_name, "seconds": round_seconds(seconds), "probed": probed.is_some() });
    add_to_index(app, entry.clone());
    Ok(json!({ "stopped": true, "capture": describe(&entry) }))
}

/* ---------------- Gallery ---------------- */

fn describe(e: &Value) -> Value {
    let url = |root: &str, f: &str| format!("app://{root}/{}", crate::util::encode_uri_component(f));
    let mut m: Map<String, Value> = e.as_object().cloned().unwrap_or_default();
    let file = e["file"].as_str().unwrap_or("");
    m.insert("url".into(), json!(url("captures", file)));
    m.insert("thumbUrl".into(), e["thumb"].as_str().filter(|t| !t.is_empty()).map(|t| json!(url("capthumbs", t))).unwrap_or(Value::Null));
    m.insert("kind".into(), json!(if IMAGE_EXT.is_match(file) { "image" } else { "video" }));
    Value::Object(m)
}

fn game_from_file(f: &str) -> String {
    static DATE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+\d{4}-\d{2}-\d{2}.*$").unwrap());
    static CLIP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^Clip\s*").unwrap());
    let s = DATE.replace(f, "");
    CLIP.replace(&s, "").into_owned()
}

fn mtime_ms(m: &fs::Metadata) -> f64 {
    m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

/// Everything in the captures folder, newest first (with what the index knows).
pub async fn list(app: &AppHandle) -> Value {
    ensure_loaded(app);
    let d = dir(app);
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let app = app2;
        let names: Vec<String> = fs::read_dir(&d).map(|rd| rd.flatten().filter_map(|e| e.file_name().into_string().ok()).filter(|f| VIDEO_EXT.is_match(f) || IMAGE_EXT.is_match(f)).collect()).unwrap_or_default();
        let mut out = Vec::new();
        let mut dirty = false;
        for f in names {
            let Ok(st) = fs::metadata(d.join(&f)) else { continue };
            let known = o(&app).inner.lock().unwrap().index.iter().find(|e| e["file"] == f.as_str()).cloned();
            let mut e = known.clone().unwrap_or_else(|| json!({ "file": f, "type": if IMAGE_EXT.is_match(&f) { "screenshot" } else { "video" }, "game": game_from_file(&f), "time": mtime_ms(&st), "thumb": null }));
            // Videos without a measured length (older clips, files from elsewhere): read it from the file once.
            if VIDEO_EXT.is_match(&f) && !truthy(&e["probed"]) {
                let key = format!("{f}|{}|{}", st.len(), mtime_ms(&st));
                let cached = o(&app).inner.lock().unwrap().durations.get(&key).copied();
                let secs = match cached {
                    Some(s) => s,
                    None => {
                        let s = video_seconds(&d.join(&f));
                        o(&app).inner.lock().unwrap().durations.insert(key, s);
                        s
                    }
                };
                if let Some(s) = secs {
                    e["seconds"] = round_seconds(Some(s));
                    if known.is_some() {
                        let mut i = o(&app).inner.lock().unwrap();
                        if let Some(k) = i.index.iter_mut().find(|x| x["file"] == f.as_str()) {
                            k["seconds"] = e["seconds"].clone();
                            k["probed"] = json!(true);
                        }
                        dirty = true;
                    }
                }
            }
            e["size"] = json!(st.len());
            if !truthy(&e["time"]) {
                e["time"] = json!(mtime_ms(&st));
            }
            out.push(describe(&e));
        }
        if dirty {
            save_index(&app);
        }
        out.sort_by(|a, b| crate::util::num(&b["time"]).partial_cmp(&crate::util::num(&a["time"])).unwrap_or(std::cmp::Ordering::Equal));
        Value::Array(out)
    })
    .await
    .unwrap_or(json!([]))
}

fn capture_name(file: &Value) -> Option<String> {
    let name = crate::util::basename(&crate::util::js_str(file));
    (!name.is_empty() && name != "null" && (VIDEO_EXT.is_match(&name) || IMAGE_EXT.is_match(&name))).then_some(name)
}

/// Mark a capture as a favourite (Media Gallery › Favorites).
pub fn set_favorite(app: &AppHandle, file: &Value, on: bool) -> bool {
    ensure_loaded(app);
    let Some(name) = capture_name(file) else { return false };
    {
        let mut i = o(app).inner.lock().unwrap();
        if !i.index.iter().any(|x| x["file"] == name.as_str()) {
            // A file the launcher didn't save itself: it gets an entry to remember this.
            let Ok(st) = fs::metadata(dir(app).join(&name)) else { return false };
            i.index.push(json!({ "file": name, "type": if IMAGE_EXT.is_match(&name) { "screenshot" } else { "video" }, "game": game_from_file(&name), "time": mtime_ms(&st), "thumb": null }));
        }
        let e = i.index.iter_mut().find(|x| x["file"] == name.as_str()).unwrap();
        if on {
            e["favorite"] = json!(true);
        } else if let Some(m) = e.as_object_mut() {
            m.remove("favorite");
        }
    }
    save_index(app);
    true
}

/// Delete a capture (to the Recycle Bin).
pub async fn remove(app: &AppHandle, file: &Value) -> Result<bool, String> {
    ensure_loaded(app);
    let Some(name) = capture_name(file) else { return Ok(false) };
    let path = dir(app).join(&name);
    if !crate::winapi::trash(&path.to_string_lossy()) {
        return Err("The file couldn’t be moved to the Recycle Bin.".into());
    }
    let thumb = o(app).inner.lock().unwrap().index.iter().find(|x| x["file"] == name.as_str()).and_then(|e| e["thumb"].as_str().map(str::to_string));
    if let Some(t) = thumb {
        let _ = tokio::fs::remove_file(thumb_dir(app).join(t)).await;
    }
    o(app).inner.lock().unwrap().index.retain(|x| x["file"] != name.as_str());
    save_index(app);
    Ok(true)
}

#[allow(dead_code)]
fn _unused(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window("main")
}
