//! Debug mode (Settings › System › Debug): a flight recorder for hitches.
//!
//! Slowdowns that come and go can't be reproduced on demand, so while debug
//! mode is on everything needed to explain one is recorded as it happens:
//!
//! - the page (renderer/js/debug.js): every frame's time, Chromium's
//!   long-animation-frame breakdown (which script, style/layout, paint),
//!   button-to-screen times, view changes, requests, image loads, GC;
//! - here: how long each request from a page took (and what came back), what
//!   was sent to the pages, stalls of the main thread (it hosts the WebView2
//!   windows: a stall there holds up their input), and once a second the CPU
//!   and memory of every launcher process, the whole system's CPU and GPU
//!   load, and the other programs using the most of either.
//!
//! All of it goes to logs\debug\session-<time>.jsonl (one JSON object per
//! line, times in ms since 1970 on both sides). A frame over the hitch limit
//! is written at once. F8 or L3 + R3 exports the last 30 seconds in a
//! filtered ZIP. Advanced Debug opens the local Chromium port on startup.

mod events;
mod export;
mod hardware;
mod trace;
use crate::{launcher, setting, util::truthy, winapi};
pub use events::{cache, failure, helper, http, network_error};
pub use export::export;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};
use tauri::AppHandle;

static BACKEND: Mutex<Value> = Mutex::new(Value::Null);
static ON: AtomicBool = AtomicBool::new(false);
/// Bumped on every start/stop: the recorder's threads stop when it changes.
static GEN: AtomicU64 = AtomicU64::new(0);
/// The performance overlay is showing (samples go to the page too).
static HUD: AtomicBool = AtomicBool::new(false);

/// What the native side kept of the last RING_MS.
const RING_MS: f64 = 60_000.0;
/// Rotate on the writer thread so even long sessions keep recent records.
const SESSION_CAP: u64 = 64 * 1024 * 1024;

struct Rec {
    ring: VecDeque<Value>,
    out: Option<mpsc::Sender<String>>,
    session: Option<PathBuf>,
}

static REC: Mutex<Rec> = Mutex::new(Rec { ring: VecDeque::new(), out: None, session: None });
static TRACE: Mutex<Option<tokio::sync::mpsc::UnboundedSender<tokio::sync::oneshot::Sender<Option<PathBuf>>>>> = Mutex::new(None);

pub fn on() -> bool {
    ON.load(Ordering::Relaxed)
}

/// ms since 1970 with fractions (the page uses performance.timeOrigin + now()).
pub fn now() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

pub fn dir(app: &AppHandle) -> PathBuf {
    launcher(app).dirs.data.join("logs").join("debug")
}

/// Only Advanced Debug needs a browser debugging endpoint.
pub fn at_start(settings: &Value) -> bool {
    truthy(&settings["debugMode"]) && truthy(&settings["debugTrace"])
}

fn stamp() -> String {
    crate::util::iso_now().replace([':', '.'], "-").trim_end_matches('Z').replace('T', "_")
}

/// Keep a record: in the ring, and in the session file when `file`.
fn keep(v: Value, file: bool) {
    let mut r = REC.lock().unwrap();
    if !on() {
        return;
    }
    if file {
        if let Some(out) = &r.out {
            let line = v.to_string();
            let _ = out.send(line);
        }
    }
    let cutoff = v["t"].as_f64().unwrap_or(0.0) - RING_MS;
    r.ring.push_back(v);
    while r.ring.len() > 8192 || r.ring.front().is_some_and(|f| f["t"].as_f64().unwrap_or(0.0) < cutoff) {
        r.ring.pop_front();
    }
}

/// Something that happened on the native side ("game", "sleep", "focus"...).
pub fn note(kind: &str, data: Value) {
    if !on() {
        return;
    }
    let mut v = json!({ "t": now(), "type": kind, "src": "native" });
    if let (Value::Object(o), Value::Object(d)) = (&mut v, data) {
        o.extend(d);
        o.remove("game");
        o.remove("image");
        if let Some(killed) = o.get_mut("killed").and_then(Value::as_object_mut) {
            killed.remove("err");
        }
    }
    keep(v, true);
}

/// A request from a page: how long the handler took and how big the answer was.
pub fn ipc(from: &str, channel: &str, started: Instant, answer: &Result<Value, String>) {
    let ms = started.elapsed().as_secs_f64() * 1000.0;
    // The size only when it may matter (serializing again costs time too).
    let bytes = match answer {
        Ok(v) if ms >= 4.0 => serde_json::to_vec(v).map(|b| b.len()).unwrap_or(0),
        _ => 0,
    };
    let v = json!({ "t": now(), "type": "ipc", "src": "native", "from": from, "ch": channel, "ms": round2(ms), "bytes": bytes, "ok": answer.is_ok() });
    if let Err(e) = answer {
        failure("ipc", channel, e);
    }
    keep(v, ms >= 8.0 || answer.is_err());
}

/// An event sent to a page, and its size.
pub fn emit(target: &str, channel: &str, payload: &Value) {
    let bytes = serde_json::to_vec(payload).map(|b| b.len()).unwrap_or(0);
    let v = json!({ "t": now(), "type": "emit", "src": "native", "to": target, "ch": channel, "bytes": bytes });
    keep(v, bytes >= 32 * 1024);
}

fn round2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

pub fn shutdown() {
    ON.store(false, Ordering::SeqCst);
    GEN.fetch_add(1, Ordering::SeqCst);
    let mut r = REC.lock().unwrap();
    r.out = None;
    if let Some(session) = r.session.take() {
        let _ = std::fs::remove_file(session.with_file_name("recording-v1"));
    }
    r.ring = VecDeque::new();
    drop(r);
    *TRACE.lock().unwrap() = None;
    *BACKEND.lock().unwrap() = Value::Null;
}

/// Start or stop recording to match the settings (at start and on every change).
pub fn apply(app: &AppHandle) {
    let want = truthy(&setting(app, "debugMode"));
    HUD.store(want && truthy(&setting(app, "debugHud")), Ordering::Relaxed);
    if want == on() {
        if want {
            sync_trace(app);
        }
        return;
    }
    use tauri::Manager;
    for window in app.webview_windows().values() {
        watch_webview(window, want);
    }
    if !want {
        shutdown();
        return;
    }
    let gen = GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let dir = dir(app);
    let _ = std::fs::create_dir_all(&dir);
    if !export::busy() {
        prune(&dir);
    }
    let session = dir.join(format!("session-{}.jsonl", stamp()));
    export::begin(&dir, &session);
    let (tx, rx) = mpsc::channel::<String>();
    {
        let path = session.clone();
        std::thread::Builder::new()
            .name("debug-writer".into())
            .spawn(move || {
                let Ok(f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) else { return };
                let mut w = std::io::BufWriter::new(f);
                let mut written = 0u64;
                let mut last_flush = Instant::now();
                loop {
                    match rx.recv_timeout(Duration::from_millis(1000)) {
                        Ok(line) => {
                            if written >= SESSION_CAP {
                                if w.flush().is_err() {
                                    break;
                                }
                                if export::rotate(&path).is_err() {
                                    break;
                                }
                                written = 2 * 1024 * 1024;
                            }
                            written += line.len() as u64 + 1;
                            if w.write_all(line.as_bytes()).is_err() {
                                break;
                            }
                            let _ = w.write_all(b"\n");
                            if last_flush.elapsed() >= Duration::from_secs(1) || line.contains("\"type\":\"error\"") || line.contains("\"type\":\"start\"") {
                                let _ = w.flush();
                                last_flush = Instant::now();
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            let _ = w.flush();
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
                let _ = w.flush();
            })
            .ok();
    }
    {
        let mut r = REC.lock().unwrap();
        r.out = Some(tx);
        r.session = Some(session);
    }
    ON.store(true, Ordering::SeqCst);
    keep(json!({ "t": now(), "type": "start", "src": "native", "info": info(app) }), true);
    start_sampler(app.clone(), gen);
    start_watchdog(app.clone(), gen);
    sync_trace(app);
}

/// Only register WebView2 failure handlers while the recorder is on.
pub fn watch_webview(win: &tauri::WebviewWindow, enable: bool) {
    use webview2_com::ProcessFailedEventHandler;
    let label = win.label().to_owned();
    let _ = win.with_webview(move |w| unsafe {
        thread_local! {
            static TOKENS: std::cell::RefCell<HashMap<String,i64>> = std::cell::RefCell::new(HashMap::new());
        }
        let Ok(core) = w.controller().CoreWebView2() else { return };
        TOKENS.with(|tokens| {
            let mut tokens = tokens.borrow_mut();
            if let Some(old) = tokens.remove(&label) {
                let _ = core.remove_ProcessFailed(old);
            }
            if !enable {
                return;
            }
            let page = label.clone();
            let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
                let mut kind = Default::default();
                if let Some(a) = args {
                    a.ProcessFailedKind(&mut kind)?;
                }
                note("error", json!({"component":"webview2","page":page,"processFailureKind":kind.0}));
                Ok(())
            }));
            let mut token = 0;
            if core.add_ProcessFailed(&handler, &mut token).is_ok() {
                tokens.insert(label, token);
            }
        });
    });
}

/// Keep a Chromium trace only while Advanced Debug is on.
fn sync_trace(app: &AppHandle) {
    let want = truthy(&setting(app, "debugTrace")) && PORT_OPEN.load(Ordering::Relaxed);
    let has = TRACE.lock().unwrap().is_some();
    if want && !has {
        start_trace(app.clone());
    } else if !want && has {
        *TRACE.lock().unwrap() = None;
    }
}

/// The browser was started with the debugging port (debug mode at start).
pub static PORT_OPEN: AtomicBool = AtomicBool::new(false);

/// What the launcher runs on, for the session's first line and reports.
fn info(app: &AppHandle) -> Value {
    let s = launcher(app).settings.lock().unwrap().data.clone();
    // Only what bears on smoothness (no keys or names).
    let mut picked = serde_json::Map::new();
    for k in [
        "background",
        "heroMotion",
        "reduceMotion",
        "uiScale",
        "hardwareAcceleration",
        "fullscreen",
        "ambient",
        "themeMusic",
        "uiSounds",
        "overlay",
        "controllerPassthrough",
        "captureEnabled",
        "replayBuffer",
        "tileStyle",
        "homeCount",
        "captureEncoder",
        "captureCodec",
        "appearance",
        "designFocus",
        "designBanner",
        "showClock",
        "debugHud",
        "debugTrace",
    ] {
        if !s[k].is_object() && !s[k].is_array() {
            picked.insert(k.into(), s[k].clone());
        }
    }
    json!({
        "format": 1, "installation": crate::updater::installation(),
        "version": app.package_info().version.to_string(),
        "webview2": tauri::webview_version().unwrap_or_default(),
        "cpus": std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1),
        "debugPort": PORT_OPEN.load(Ordering::Relaxed),
        "settings": Value::Object(picked),
    })
}

/// Keep the newest 20 sessions and reports, and 3 traces (they're big).
fn prune(dir: &std::path::Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(String, std::time::SystemTime, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if name.ends_with(".part") && (name.starts_with("filtered-") || name.starts_with("trace-") || name.starts_with("PS5GL-Diagnostics-")) {
                let _ = std::fs::remove_file(e.path());
                return None;
            }
            if !["session-", "trace-", "report-"].iter().any(|prefix| name.starts_with(prefix)) {
                return None;
            }
            let kind = name.split('-').next()?.to_string();
            Some((kind, e.metadata().ok()?.modified().ok()?, e.path()))
        })
        .collect();
    files.sort_by(|a, b| b.1.cmp(&a.1));
    let mut seen: HashMap<String, usize> = HashMap::new();
    for (kind, _, path) in files {
        let n = seen.entry(kind.clone()).or_default();
        *n += 1;
        let keep = if kind == "trace" { 3 } else { 20 };
        if *n > keep {
            let _ = std::fs::remove_file(path);
        }
    }
}

/* ---------------- Records from the pages ---------------- */

/// debug:record: the page's hitches and its per-second ticks.
pub fn record(from: &str, recs: &Value) {
    if !on() {
        return;
    }
    let Some(list) = recs.as_array() else { return };
    for r in list {
        let mut v = r.clone();
        v["src"] = json!(from);
        keep(v, true);
    }
}

/// debug:state: for the settings rows and the overlay.
pub fn state(app: &AppHandle) -> Value {
    let session = REC.lock().unwrap().session.clone();
    json!({
        "on": on(),
        "recovery": on() && export::recovery(&dir(app)).is_some(),
        "dir": dir(app).to_string_lossy(),
        "session": session.map(|p| p.to_string_lossy().to_string()),
        "port": PORT_OPEN.load(Ordering::Relaxed),
        "trace": TRACING.load(Ordering::Relaxed),
    })
}

/* ---------------- Once a second: CPU, memory, GPU ---------------- */

#[derive(Default)]
struct ProcTimes {
    /// pid -> (creation time, kernel + user time) at the last sample.
    last: HashMap<u32, (u64, u64)>,
    /// pid -> what it is (from its command line), for our own processes.
    kinds: HashMap<u32, String>,
    /// pid -> page faults so far, for our own processes (a storm of them shows
    /// memory being brought back in: paged out, or unpacked from compression).
    faults: HashMap<u32, u64>,
}

fn ft(f: windows::Win32::Foundation::FILETIME) -> u64 {
    ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64
}

/// (creation, kernel + user) in 100 ns units; private bytes, working set, page faults and priority class for `mem`.
fn proc_times(pid: u32, mem: bool) -> Option<(u64, u64, u64, u64, u64, u32)> {
    use windows::Win32::Foundation::{CloseHandle, FILETIME};
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
    use windows::Win32::System::Threading::{GetPriorityClass, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let (mut c, mut e, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        let ok = GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u).is_ok();
        let (mut private, mut ws, mut faults, mut prio) = (0, 0, 0, 0);
        if ok && mem {
            let mut m = PROCESS_MEMORY_COUNTERS_EX { cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32, ..Default::default() };
            if GetProcessMemoryInfo(h, &mut m as *mut _ as *mut PROCESS_MEMORY_COUNTERS, m.cb).is_ok() {
                private = m.PrivateUsage as u64;
                ws = m.WorkingSetSize as u64;
                faults = m.PageFaultCount as u64;
            }
            prio = GetPriorityClass(h);
        }
        let _ = CloseHandle(h);
        ok.then(|| (ft(c), ft(k) + ft(u), private, ws, faults, prio))
    }
}

/// A priority class by name (WebView2 runs its GPU process above normal, hidden pages at idle).
fn prio_name(p: u32) -> &'static str {
    match p {
        0x40 => "idle",
        0x4000 => "below",
        0x20 => "normal",
        0x8000 => "above",
        0x80 => "high",
        0x100 => "realtime",
        _ => "?",
    }
}

/// "renderer", "gpu-process", "utility"... from a WebView2 process's command line.
fn proc_kind(pid: u32) -> String {
    use windows::Wdk::System::Threading::{NtQueryInformationProcess, PROCESSINFOCLASS};
    use windows::Win32::Foundation::{CloseHandle, UNICODE_STRING};
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return String::new() };
        let mut buf = vec![0u64; 1024];
        let mut len = 0u32;
        // ProcessCommandLineInformation (60): a UNICODE_STRING and its text.
        let byte_len = buf.len() * std::mem::size_of::<u64>();
        let st = NtQueryInformationProcess(h, PROCESSINFOCLASS(60), buf.as_mut_ptr() as *mut _, byte_len as u32, &mut len);
        let _ = CloseHandle(h);
        if st.is_err() {
            return String::new();
        }
        let us = &*(buf.as_ptr() as *const UNICODE_STRING);
        if us.Buffer.0.is_null() || us.Length == 0 {
            return String::new();
        }
        let start = buf.as_ptr() as usize;
        let ptr = us.Buffer.0 as usize;
        let bytes = us.Length as usize;
        if ptr < start || ptr.saturating_add(bytes) > start + byte_len {
            return String::new();
        }
        let cmd = String::from_utf16_lossy(std::slice::from_raw_parts(us.Buffer.0, bytes / 2));
        let kind = cmd.split(" --").find_map(|a| a.strip_prefix("type=")).map(|s| s.trim_matches('"').to_string());
        match kind {
            Some(k) if k == "utility" => {
                cmd.split(" --").find_map(|a| a.strip_prefix("utility-sub-type=")).map(|s| format!("utility:{}", s.rsplit('.').nth(1).unwrap_or(s))).unwrap_or(k)
            }
            Some(k) => k,
            None => "browser".into(),
        }
    }
}

fn system_times() -> Option<(u64, u64)> {
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::GetSystemTimes;
    let (mut i, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default());
    unsafe { GetSystemTimes(Some(&mut i), Some(&mut k), Some(&mut u)).ok()? };
    // (busy, total): kernel time includes idle.
    let total = ft(k).saturating_add(ft(u));
    Some((total.saturating_sub(ft(i)), total))
}

/// GPU load per process from Windows' "GPU Engine" counters (3D engines).
struct Gpu {
    query: windows::Win32::System::Performance::PDH_HQUERY,
    counter: windows::Win32::System::Performance::PDH_HCOUNTER,
}
unsafe impl Send for Gpu {}

impl Gpu {
    fn open() -> Option<Gpu> {
        Self::open_counter(windows::core::w!("\\GPU Engine(*engtype_3D)\\Utilization Percentage"))
    }

    fn open_counter(path: windows::core::PCWSTR) -> Option<Gpu> {
        use windows::Win32::System::Performance::{PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhOpenQueryW, PDH_HCOUNTER, PDH_HQUERY};
        unsafe {
            let mut q = PDH_HQUERY::default();
            if PdhOpenQueryW(None, 0, &mut q) != 0 {
                return None;
            }
            let mut c = PDH_HCOUNTER::default();
            if PdhAddEnglishCounterW(q, path, 0, &mut c) != 0 {
                let _ = PdhCloseQuery(q);
                return None;
            }
            PdhCollectQueryData(q);
            Some(Gpu { query: q, counter: c })
        }
    }

    /// pid -> % of the GPU's 3D engines in the last interval.
    fn sample(&self) -> HashMap<u32, f64> {
        let mut out = HashMap::new();
        for (name, value) in self.values() {
            let Some(pid) = name.strip_prefix("pid_").and_then(|r| r.split('_').next()).and_then(|p| p.parse::<u32>().ok()) else { continue };
            *out.entry(pid).or_insert(0.0) += value;
        }
        out
    }

    fn values(&self) -> Vec<(String, f64)> {
        use windows::Win32::System::Performance::{PdhCollectQueryData, PdhGetFormattedCounterArrayW, PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE};
        let mut out = Vec::new();
        unsafe {
            if PdhCollectQueryData(self.query) != 0 {
                return out;
            }
            let (mut size, mut count) = (0u32, 0u32);
            PdhGetFormattedCounterArrayW(self.counter, PDH_FMT_DOUBLE, &mut size, &mut count, None);
            if size == 0 {
                return out;
            }
            let mut buf = vec![0u64; (size as usize).div_ceil(8)];
            let items = buf.as_mut_ptr() as *mut PDH_FMT_COUNTERVALUE_ITEM_W;
            if PdhGetFormattedCounterArrayW(self.counter, PDH_FMT_DOUBLE, &mut size, &mut count, Some(items)) != 0 {
                return out;
            }
            for i in 0..count as usize {
                let it = &*items.add(i);
                let name = it.szName.to_string().unwrap_or_default();
                if it.FmtValue.CStatus <= 1 {
                    out.push((name, it.FmtValue.Anonymous.doubleValue));
                }
            }
        }
        out
    }
}

impl Drop for Gpu {
    fn drop(&mut self) {
        unsafe {
            windows::Win32::System::Performance::PdhCloseQuery(self.query);
        }
    }
}

fn start_sampler(app: AppHandle, gen: u64) {
    std::thread::Builder::new()
        .name("debug-sampler".into())
        .spawn(move || {
            let own = std::process::id();
            let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f64;
            let mut pt = ProcTimes::default();
            let mut sys_last = system_times();
            let gpu = Gpu::open();
            let mut wall = Instant::now();
            loop {
                std::thread::sleep(Duration::from_millis(1000));
                if GEN.load(Ordering::SeqCst) != gen {
                    break;
                }
                let secs = wall.elapsed().as_secs_f64().max(0.001);
                wall = Instant::now();
                let procs = winapi::processes();
                let names: HashMap<u32, &str> = procs.iter().map(|(p, _, n)| (*p, n.as_str())).collect();
                // Ours: the launcher, its helper and WebView2's processes.
                let (browser, helpers) = winapi::webview_processes(own);
                let mut ours: Vec<u32> = vec![own];
                ours.extend(procs.iter().filter(|(_, pp, n)| *pp == own && n.eq_ignore_ascii_case("syshelper.exe")).map(|p| p.0));
                ours.extend(&browser);
                ours.extend(&helpers);
                let mut mine = Vec::new();
                let mut ours_cpu = 0.0;
                let mut others: Vec<(f64, u32)> = Vec::new();
                let mut seen = HashMap::new();
                for (pid, _, _) in &procs {
                    if *pid == 0 {
                        continue;
                    }
                    let is_ours = ours.contains(pid);
                    let Some((created, busy, private, ws, faults, prio)) = proc_times(*pid, is_ours) else { continue };
                    seen.insert(*pid, (created, busy));
                    let cpu = match pt.last.get(pid) {
                        Some((c, b)) if *c == created => (busy.saturating_sub(*b)) as f64 / (secs * 1e7) / cpus * 100.0,
                        _ => 0.0,
                    };
                    if is_ours {
                        ours_cpu += cpu;
                        let kind = pt.kinds.entry(*pid).or_insert_with(|| {
                            if *pid == own {
                                "launcher".into()
                            } else if browser.contains(pid) || helpers.contains(pid) {
                                proc_kind(*pid)
                            } else {
                                names.get(pid).copied().unwrap_or("").to_string()
                            }
                        });
                        // Page faults a second since the last sample (soft and hard).
                        let pf = pt.faults.insert(*pid, faults).map(|f| (faults.saturating_sub(f) as f64 / secs).round()).unwrap_or(0.0);
                        mine.push(json!({ "pid": pid, "kind": kind, "cpu": round2(cpu), "privMB": round2(private as f64 / 1048576.0), "wsMB": round2(ws as f64 / 1048576.0), "faults": pf, "prio": prio_name(prio) }));
                    } else if cpu >= 1.0 {
                        others.push((cpu, *pid));
                    }
                }
                pt.last = seen;
                pt.kinds.retain(|p, _| pt.last.contains_key(p));
                pt.faults.retain(|p, _| pt.last.contains_key(p));
                others.sort_by(|a, b| b.0.total_cmp(&a.0));
                let top: Vec<Value> = others.iter().take(5).map(|(c, p)| json!({ "pid": p, "cpu": round2(*c) })).collect();
                let sys_now = system_times();
                let system = match (sys_last, sys_now) {
                    (Some((b0, t0)), Some((b1, t1))) if t1 > t0 => (b1 - b0) as f64 / (t1 - t0) as f64 * 100.0,
                    _ => 0.0,
                };
                sys_last = sys_now;
                let mut sample = json!({
                    "t": now(), "type": "sample", "src": "native",
                    "cpu": { "system": round2(system), "launcher": round2(ours_cpu) },
                    "procs": mine, "top": top,
                    "mainLagMax": round2(f64::from_bits(MAIN_LAG_MAX.swap(0, Ordering::Relaxed))),
                });
                if let Some(g) = &gpu {
                    let per = g.sample();
                    let total: f64 = per.values().sum();
                    let ours_gpu: f64 = per.iter().filter(|(p, _)| ours.contains(p)).map(|(_, v)| v).sum();
                    let mut gtop: Vec<(&u32, &f64)> = per.iter().filter(|(p, v)| !ours.contains(p) && **v >= 2.0).collect();
                    gtop.sort_by(|a, b| b.1.total_cmp(a.1));
                    sample["gpu"] = json!({
                        "total3d": round2(total.min(100.0)),
                        "launcher": round2(ours_gpu),
                        "top": gtop.iter().take(3).map(|(p, v)| json!({ "pid": p, "pct": round2(**v) })).collect::<Vec<_>>(),
                    });
                }
                if HUD.load(Ordering::Relaxed) {
                    crate::util::send_to(&app, "main", "debug:sample", &sample);
                }
                keep(sample, true);
            }
        })
        .ok();
}

/* ---------------- Main thread stalls ---------------- */

/// The longest main-thread wait since the last sample (f64 bits).
static MAIN_LAG_MAX: AtomicU64 = AtomicU64::new(0);

/// Every 50 ms: how long the main thread takes to run a task posted to it.
/// It runs the windows (and WebView2's input goes through its queue), so a
/// wait there is felt as a hitch even when the page itself is idle.
fn start_watchdog(app: AppHandle, gen: u64) {
    std::thread::Builder::new()
        .name("debug-watchdog".into())
        .spawn(move || loop {
            std::thread::sleep(Duration::from_millis(50));
            if GEN.load(Ordering::SeqCst) != gen {
                break;
            }
            let (tx, rx) = mpsc::sync_channel::<()>(1);
            let t0 = Instant::now();
            if app
                .run_on_main_thread(move || {
                    let _ = tx.send(());
                })
                .is_err()
            {
                break;
            }
            let waited = match rx.recv_timeout(Duration::from_secs(10)) {
                Ok(()) => t0.elapsed(),
                Err(_) => Duration::from_secs(10),
            };
            let ms = waited.as_secs_f64() * 1000.0;
            let prev = f64::from_bits(MAIN_LAG_MAX.load(Ordering::Relaxed));
            if ms > prev {
                MAIN_LAG_MAX.store(ms.to_bits(), Ordering::Relaxed);
            }
            if ms >= 25.0 {
                // When it started, not when it was noticed.
                keep(json!({ "t": now() - ms, "type": "mainStall", "src": "native", "ms": round2(ms) }), true);
            }
        })
        .ok();
}

/* ---------------- Chromium trace (Record Chromium Trace) ---------------- */

static TRACING: AtomicBool = AtomicBool::new(false);

/// What Edge's DevTools › Performance shows (main thread, frames, GPU tasks,
/// garbage collection), without the compositor's own detail ("cc": two
/// thirds of the events, a 390 MB file for 20 s at 360 Hz).
const TRACE_CATEGORIES: &[&str] = &[
    "devtools.timeline",
    "disabled-by-default-devtools.timeline",
    "disabled-by-default-devtools.timeline.frame",
    "toplevel",
    "v8.execute",
    "blink.user_timing",
    "latencyInfo",
    "loading",
    "gpu",
    "benchmark",
    "disabled-by-default-v8.gc",
    // What the GPU process does inside a draw (Skia Graphite on Dawn/D3D11):
    // new textures, shader compiles, buffer maps. After a game, some draws took
    // 11-20 ms of the compositor's CPU with nothing else traced (2026-12-08).
    "gpu.dawn",
    "skia.gpu",
];

/// The trace of the last ~15-30 s, to a file (None when no trace is kept).
async fn dump_trace() -> Option<PathBuf> {
    let tx = TRACE.lock().unwrap().clone()?;
    let (rtx, rrx) = tokio::sync::oneshot::channel();
    tx.send(rtx).ok()?;
    tokio::time::timeout(Duration::from_secs(60), rrx).await.ok()?.ok()?
}

fn start_trace(app: AppHandle) {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let weak = tx.downgrade();
    *TRACE.lock().unwrap() = Some(tx);
    tauri::async_runtime::spawn(async move {
        if let Err(e) = trace_task(&app, rx).await {
            failure("trace", "recording", &e);
        }
        let mut active = TRACE.lock().unwrap();
        if active.as_ref().is_none_or(|current| weak.upgrade().is_some_and(|tx| current.same_channel(&tx))) {
            *active = None;
            TRACING.store(false, Ordering::Relaxed);
        }
    });
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn cdp(ws: &mut Ws, id: &mut u64, method: &str, params: Value) -> Result<Value, String> {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    *id += 1;
    let my = *id;
    ws.send(Message::Text(json!({ "id": my, "method": method, "params": params }).to_string().into())).await.map_err(|e| e.to_string())?;
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(30), ws.next()).await.map_err(|_| format!("{method}: no answer"))?;
        let Some(Ok(Message::Text(t))) = msg else {
            if matches!(msg, None | Some(Err(_)) | Some(Ok(Message::Close(_)))) {
                return Err("the debugging connection closed".into());
            }
            continue;
        };
        let v: Value = serde_json::from_str(&t).unwrap_or(Value::Null);
        if v["id"] == my {
            if v["error"].is_object() {
                return Err(format!("{method}: {}", v["error"]["message"]));
            }
            return Ok(v["result"].clone());
        }
        if v["method"] == "Tracing.tracingComplete" {
            // Arrives after Tracing.end's answer; kept for the caller.
            PENDING_STREAM.lock().unwrap().replace(v["params"]["stream"].as_str().unwrap_or("").to_string());
        }
    }
}

static PENDING_STREAM: Mutex<Option<String>> = Mutex::new(None);

async fn start_tracing(ws: &mut Ws, id: &mut u64) -> Result<(), String> {
    cdp(
        ws,
        id,
        "Tracing.start",
        json!({
            "transferMode": "ReturnAsStream",
            "streamCompression": "gzip",
            "traceConfig": {
                "recordMode": "recordContinuously",
                "traceBufferSizeInKb": 96 * 1024,
                "includedCategories": TRACE_CATEGORIES,
            },
        }),
    )
    .await
    .map(|_| ())
}

async fn trace_task(app: &AppHandle, mut rx: tokio::sync::mpsc::UnboundedReceiver<tokio::sync::oneshot::Sender<Option<PathBuf>>>) -> Result<(), String> {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::Message;
    // The browser's own endpoint (it has Tracing).
    let mut url = String::new();
    for _ in 0..20 {
        if rx.is_closed() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(1000)).await;
        if let Ok(r) = crate::metadata::client().get("http://127.0.0.1:9334/json/version").timeout(Duration::from_secs(2)).send().await {
            if let Ok(v) = r.json::<Value>().await {
                url = v["webSocketDebuggerUrl"].as_str().unwrap_or("").to_string();
                if !url.is_empty() {
                    break;
                }
            }
        }
    }
    if url.is_empty() {
        return Err("the debugging port didn't answer".into());
    }
    let (mut ws, _) = tokio_tungstenite::connect_async(url.as_str()).await.map_err(|e| e.to_string())?;
    let mut id = 0u64;
    if rx.is_closed() {
        return Ok(());
    }
    if let Ok(info) = cdp(&mut ws, &mut id, "SystemInfo.getInfo", json!({})).await {
        let attrs = &info["gpu"]["auxAttributes"];
        *BACKEND.lock().unwrap() = events::select(attrs, &["glRenderer", "glImplementationParts", "skiaBackendType", "softwareRendering", "directRenderingVersion"]);
    }
    if rx.is_closed() {
        return Ok(());
    }
    start_tracing(&mut ws, &mut id).await?;
    TRACING.store(true, Ordering::Relaxed);
    note("trace", json!({ "state": "recording" }));
    while let Some(reply) = rx.recv().await {
        if !on() {
            break;
        }
        PENDING_STREAM.lock().unwrap().take();
        let mut saved = None;
        if cdp(&mut ws, &mut id, "Tracing.end", json!({})).await.is_ok() {
            // Wait for tracingComplete (it names the stream to read).
            let t0 = Instant::now();
            let mut stream = PENDING_STREAM.lock().unwrap().take();
            while stream.is_none() && t0.elapsed() < Duration::from_secs(30) {
                match tokio::time::timeout(Duration::from_secs(30), ws.next()).await {
                    Ok(Some(Ok(Message::Text(t)))) => {
                        let v: Value = serde_json::from_str(&t).unwrap_or(Value::Null);
                        if v["method"] == "Tracing.tracingComplete" {
                            stream = v["params"]["stream"].as_str().map(str::to_string);
                        }
                    }
                    Ok(Some(Ok(_))) => {}
                    _ => break,
                }
            }
            if let Some(handle) = stream {
                let path = dir(app).join(format!("trace-{}.raw.part", stamp()));
                if let Ok(mut f) = std::fs::File::create(&path) {
                    let mut ok = true;
                    loop {
                        let Ok(r) = cdp(&mut ws, &mut id, "IO.read", json!({ "handle": handle, "size": 4 << 20 })).await else {
                            ok = false;
                            break;
                        };
                        let data = r["data"].as_str().unwrap_or("");
                        let write = if r["base64Encoded"] == true {
                            use base64::Engine;
                            base64::engine::general_purpose::STANDARD.decode(data).is_ok_and(|b| f.write_all(&b).is_ok())
                        } else {
                            f.write_all(data.as_bytes()).is_ok()
                        };
                        if !write {
                            ok = false;
                            break;
                        }
                        if r["eof"] == true {
                            break;
                        }
                    }
                    let _ = cdp(&mut ws, &mut id, "IO.close", json!({ "handle": handle })).await;
                    let complete = ok && f.flush().is_ok();
                    drop(f);
                    if complete {
                        saved = Some(path);
                    } else {
                        let _ = std::fs::remove_file(path);
                    }
                }
            }
        }
        if let Err(Some(abandoned)) = reply.send(saved) {
            let _ = std::fs::remove_file(abandoned);
        }
        if rx.is_closed() {
            return Ok(());
        }
        start_tracing(&mut ws, &mut id).await?;
    }
    let _ = cdp(&mut ws, &mut id, "Tracing.end", json!({})).await;
    Ok(())
}
