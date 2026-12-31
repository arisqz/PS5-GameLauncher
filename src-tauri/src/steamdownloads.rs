//! Steam downloads (port of main/steamdownloads.js): which Steam games need an
//! update and how their downloads are going, for the game hub ("Update"), the
//! quick menu and the Downloads screen. Everything is read from Steam's own
//! files; nothing talks to Steam except starting an update, which goes through
//! steam.exe like a steam:// link (no Steam window).
//!
//!  - steamapps\appmanifest_<appid>.acf (every library): StateFlags,
//!    BytesToDownload / BytesDownloaded, BytesToStage / BytesStaged,
//!    UpdateResult (why it stopped).
//!  - logs\content_log.txt: state changes as they happen and the current
//!    download rate, logged about once a minute.
//!
//! Starting an update: the game's manifest is marked "update started" while
//! Steam is closed and Steam is started in the tray (big games, or Steam not
//! running), else steam://validate. Installing into a library picked in the
//! launcher writes the game's manifest there and restarts Steam the same way.
//! While a download runs, progress comes from steam.exe's I/O counters (read
//! by the helper about once a second), added to the exact numbers Steam logs
//! when the download starts or resumes.

use crate::util::{normalize, now_ms, send, tidy_name};
use crate::{launcher, library, scanner, vdf};
#[cfg(windows)]
use crate::{games, setting, util::truthy};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Seek, SeekFrom},
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        LazyLock, Mutex,
    },
    time::{Duration, UNIX_EPOCH},
};
use tauri::AppHandle;

/// A game this big (on disk) is updated by restarting Steam, not by validating it.
const QUICK_UPDATE_MIN: f64 = 5.0 * 1024.0 * 1024.0 * 1024.0;

// EAppState bits used in StateFlags.
const UPDATE_REQUIRED: u32 = 2;
const INSTALLED: u32 = 4;
const UPDATE_RUNNING: u32 = 256;
const UPDATE_PAUSED: u32 = 512;
const UPDATE_STARTED: u32 = 1024;

/// EAppUpdateError (UpdateResult), the ones worth a sentence.
fn update_error(code: i64) -> Option<&'static str> {
    Some(match code {
        5 => "You no longer own this game.",
        6 => "No connection to Steam.",
        7 => "Steam timed out.",
        10 => "Steam couldn’t read from the disk.",
        11 => "Steam couldn’t write to the disk.",
        12 | 43 => "Not enough disk space.",
        13 => "Some game files are corrupt.",
        15 => "The install folder isn’t valid.",
        16 => "The game is running.",
        21 => "No download servers are available.",
        27 => "Steam’s download cache is corrupt.",
        31 => "The update files are corrupt.",
        32 => "Downloads are turned off in Steam.",
        36 => "The download was corrupt.",
        37 => "The disk reported an error.",
        38 => "Steam isn’t allowed to write to the game folder.",
        39 => "A game file is in use.",
        _ => return None,
    })
}
/// Results that are just Steam pausing or rescheduling, not failures.
const NOT_ERRORS: [i64; 5] = [0, 2, 3, 4, 19];

const LOG_TAIL: u64 = 1024 * 1024; // read at most this much of the log at a time
const SLOW_POLL: u64 = 20000;
const FAST_POLL: u64 = 2000; // manifests, while something downloads
const PUBLISH_MS: u64 = 1000;
const START_TIMEOUT: i64 = 30000; // Steam should react to an update request within this

/// "2026-10-09 00:05:45", local time.
#[cfg(windows)]
fn local_time(s: &str) -> i64 {
    let num = |a: usize, b: usize| s.get(a..b).and_then(|x| x.parse::<i32>().ok());
    match (num(0, 4), num(5, 7), num(8, 10), num(11, 13), num(14, 16), num(17, 19)) {
        (Some(y), Some(mo), Some(d), Some(h), Some(mi), Some(se)) => crate::winapi::local_to_utc_ms(y, mo, d, h, mi, se).unwrap_or_else(now_ms),
        _ => now_ms(),
    }
}

fn labels(s: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for x in s.split(',').map(str::trim).filter(|x| !x.is_empty() && *x != "None") {
        if !out.iter().any(|o| o == x) {
            out.push(x.to_string());
        }
    }
    out
}

#[derive(Clone, Default)]
struct App {
    appid: String,
    file: String,
    mtime: f64,
    size: u64,
    name: String,
    flags: u32,
    to_download: f64,
    downloaded: f64,
    to_stage: f64,
    staged: f64,
    result: i64,
    on_disk: f64,
    scheduled: f64,
    target_build: String,
}

#[derive(Clone, Copy)]
struct Started {
    at: i64,
    done: f64,
    total: f64,
    staged: f64,
    stage_total: f64,
}

#[derive(Clone, Default)]
struct Log {
    state: Vec<String>,
    update: Vec<String>,
    steps: Option<Vec<String>>,
    at: i64,
    started: Option<Started>,
}

#[derive(Default)]
struct Speed {
    samples: Vec<(i64, f64)>,
    bps: f64,
    shown: f64,
}

#[derive(Clone, Copy)]
struct Io {
    t: i64,
    pid: u64,
    other: f64,
    write: f64,
}

#[derive(Clone, Copy)]
struct Live {
    done: f64,
    staged: f64,
    other: f64,
    write: f64,
    pid: u64,
}

#[derive(Clone)]
struct Install {
    at: i64,
    name: String,
    game_id: Value,
    restarting: bool,
}

#[derive(Default)]
struct Inner {
    steam_path: Option<String>,
    log_file: Option<String>,
    libs: Vec<String>,
    apps: Vec<App>,
    logs: HashMap<String, Log>,
    rate: Option<(f64, i64)>,
    speed: HashMap<String, Speed>,
    requests: HashMap<String, i64>,
    waiting_steam: HashSet<String>,
    installs: Vec<(String, Install)>,
    auto_asked: HashMap<String, String>,
    notified: Vec<(String, String)>,
    io: Option<Io>,
    io_samples: Vec<Io>,
    io_speed: f64,
    live: HashMap<String, Live>,
    anchor_due: HashSet<String>,
    first_read: bool,
    log_pos: u64,
    last_sig: String,
}

pub struct Downloads {
    inner: Mutex<Inner>,
    restarting_steam: AtomicBool,
    publishing: AtomicBool,
    timer_gen: AtomicU64,
    publish_gen: AtomicU64,
    change_gen: AtomicU64,
    stopped: AtomicBool,
    restart_queue: tokio::sync::Mutex<()>,
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
}

impl Downloads {
    pub fn new(_data_dir: &Path) -> Self {
        Self {
            inner: Mutex::new(Inner { first_read: true, ..Default::default() }),
            restarting_steam: AtomicBool::new(false),
            publishing: AtomicBool::new(false),
            timer_gen: AtomicU64::new(0),
            publish_gen: AtomicU64::new(0),
            change_gen: AtomicU64::new(0),
            stopped: AtomicBool::new(false),
            restart_queue: tokio::sync::Mutex::new(()),
            watcher: Mutex::new(None),
        }
    }
}

fn d(app: &AppHandle) -> &Downloads {
    &launcher(app).inner().downloads
}

pub fn steam_path(app: &AppHandle) -> Option<String> {
    d(app).inner.lock().unwrap().steam_path.clone()
}

pub fn libs(app: &AppHandle) -> Vec<String> {
    d(app).inner.lock().unwrap().libs.clone()
}

fn sleep(ms: u64) -> tokio::time::Sleep {
    tokio::time::sleep(Duration::from_millis(ms))
}

pub async fn start(app: &AppHandle) {
    let Some(sp) = tauri::async_runtime::spawn_blocking(scanner::find_steam_path).await.ok().flatten() else { return };
    {
        let mut i = d(app).inner.lock().unwrap();
        i.log_file = Some(crate::util::join(&[&sp, "logs", "content_log.txt"]));
        i.steam_path = Some(sp);
    }
    find_libraries(app);
    read_all_manifests(app);
    read_log(app, true);
    watch(app);
    schedule(app);
    publish(app, true);
}

pub fn stop(app: &AppHandle) {
    let dl = d(app);
    dl.stopped.store(true, Ordering::SeqCst);
    dl.timer_gen.fetch_add(1, Ordering::SeqCst);
    dl.publish_gen.fetch_add(1, Ordering::SeqCst);
    *dl.watcher.lock().unwrap() = None;
}

/* ---------------------------------------------------------------- */
/* Reading Steam's files                                             */
/* ---------------------------------------------------------------- */

fn find_libraries(app: &AppHandle) {
    let Some(sp) = steam_path(app) else { return };
    // One entry per folder (Windows paths ignore case); libraryfolders.vdf has the nicer spelling.
    let key_for = |p: &str| if cfg!(windows) { normalize(p).to_lowercase() } else { normalize(p) };
    let mut libs: Vec<(String, String)> = vec![(key_for(&sp), normalize(&sp))];
    if let Ok(text) = fs::read_to_string(crate::util::join(&[&sp, "steamapps", "libraryfolders.vdf"])) {
        let root = vdf::parse(&text);
        if let Some(folders) = vdf::get_ci(&root, &["libraryfolders"]).and_then(|v| v.as_object()) {
            for v in folders.values() {
                let p = match v {
                    Value::Object(_) => vdf::str_ci(v, &["path"]).filter(|p| !p.is_empty()).map(str::to_string),
                    Value::String(s) if s.contains(['\\', '/']) => Some(s.clone()),
                    _ => None,
                };
                if let Some(p) = p {
                    let key = key_for(&p);
                    match libs.iter_mut().find(|(k, _)| *k == key) {
                        Some(slot) => slot.1 = normalize(&p),
                        None => libs.push((key, normalize(&p))),
                    }
                }
            }
        }
    }
    let list: Vec<String> = libs.into_iter().map(|(_, l)| crate::util::join(&[&l, "steamapps"])).filter(|dir| Path::new(dir).exists()).collect();
    d(app).inner.lock().unwrap().libs = list;
}

static MANIFEST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^appmanifest_(\d+)\.acf$").unwrap());

fn read_all_manifests(app: &AppHandle) {
    let mut seen = HashSet::new();
    let cached: HashMap<String, (f64, u64)> = {
        let i = d(app).inner.lock().unwrap();
        i.apps.iter().map(|a| (a.appid.clone(), (a.mtime, a.size))).collect()
    };
    for dir in libs(app) {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let Ok(f) = e.file_name().into_string() else { continue };
            let Some(m) = MANIFEST.captures(&f) else { continue };
            let appid = m[1].to_string();
            seen.insert(appid.clone());
            // Skip reading & VDF-parsing manifests whose mtime and size are unchanged.
            if let (Some(&(cm, cs)), Ok(meta)) = (cached.get(&appid), e.metadata()) {
                if mtime_of(&meta) == cm && meta.len() == cs {
                    continue;
                }
            }
            read_manifest(app, &crate::util::join(&[&dir, &f]));
        }
    }
    let mut i = d(app).inner.lock().unwrap();
    i.apps.retain(|a| seen.contains(&a.appid)); // uninstalled
    i.speed.retain(|k, _| seen.contains(k));
    i.logs.retain(|k, _| seen.contains(k));
    i.auto_asked.retain(|k, _| seen.contains(k));
}

fn mtime_of(m: &fs::Metadata) -> f64 {
    m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

/// Re-read only the manifests that changed on disk.
fn refresh_manifests(app: &AppHandle) {
    let apps = d(app).inner.lock().unwrap().apps.clone();
    for a in apps {
        match fs::metadata(&a.file) {
            Ok(m) => {
                if mtime_of(&m) != a.mtime || m.len() != a.size {
                    read_manifest(app, &a.file);
                }
            }
            Err(_) => d(app).inner.lock().unwrap().apps.retain(|x| x.appid != a.appid),
        }
    }
}

fn read_manifest(app: &AppHandle, file: &str) {
    let (Ok(meta), Ok(text)) = (fs::metadata(file), fs::read_to_string(file)) else { return };
    let root = vdf::parse(&text);
    let Some(s) = vdf::get_ci(&root, &["AppState"]) else { return }; // written half-way; the next change reads it again
    let appid = vdf::str_ci(s, &["appid"]).unwrap_or("").to_string();
    if appid.is_empty() {
        return;
    }
    let n = |k: &str| vdf::str_ci(s, &[k]).and_then(|v| v.trim().parse::<f64>().ok()).unwrap_or(0.0);
    let a = App {
        appid: appid.clone(),
        file: file.to_string(),
        mtime: mtime_of(&meta),
        size: meta.len(),
        name: tidy_name(vdf::str_ci(s, &["name"]).unwrap_or("")),
        flags: n("StateFlags") as u32,
        to_download: n("BytesToDownload"),
        downloaded: n("BytesDownloaded"),
        to_stage: n("BytesToStage"),
        staged: n("BytesStaged"),
        result: n("UpdateResult") as i64,
        on_disk: n("SizeOnDisk"),
        scheduled: n("ScheduledAutoUpdate") * 1000.0,
        target_build: vdf::str_ci(s, &["TargetBuildID"]).unwrap_or("").to_string(),
    };
    let downloaded = a.downloaded;
    let mut i = d(app).inner.lock().unwrap();
    match i.apps.iter_mut().find(|x| x.appid == appid) {
        Some(slot) => *slot = a,
        None => i.apps.push(a),
    }
    sample(&mut i, &appid, downloaded);
}

/// Read what was added to content_log.txt since last time (or its recent end, at first).
fn read_log(app: &AppHandle, first: bool) {
    let (file, prev_pos) = {
        let i = d(app).inner.lock().unwrap();
        let Some(f) = i.log_file.clone() else { return };
        (f, i.log_pos)
    };
    let Ok(mut f) = fs::File::open(&file) else { return };
    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
    let base_pos = if size < prev_pos { 0 } else { prev_pos };
    let mut from = if first { size.saturating_sub(LOG_TAIL) } else { base_pos };
    if size.saturating_sub(from) > LOG_TAIL {
        from = size - LOG_TAIL;
    }
    if size <= from {
        let mut i = d(app).inner.lock().unwrap();
        i.log_pos = size;
        i.first_read = false;
        return;
    }
    let mut buf = vec![0u8; (size - from) as usize];
    if f.seek(SeekFrom::Start(from)).is_err() || f.read_exact(&mut buf).is_err() {
        return;
    }
    // Only advance to the last complete newline so partial lines flushed mid-write
    // are read in full next time rather than lost.
    let Some(end) = buf.iter().rposition(|&b| b == b'\n') else {
        if size < prev_pos {
            d(app).inner.lock().unwrap().log_pos = 0;
        }
        return;
    };
    let next_pos = from + end as u64 + 1;
    let skipped_head = from > 0 && (first || from > base_pos);
    let raw = String::from_utf8_lossy(&buf[..end]);
    let slice = if skipped_head {
        raw.split_once('\n').map(|(_, r)| r).unwrap_or("")
    } else {
        &raw
    };
    let mut i = d(app).inner.lock().unwrap();
    i.log_pos = next_pos;
    for line in slice.split('\n') {
        parse_line(&mut i, line.strip_suffix('\r').unwrap_or(line));
    }
    i.first_read = false;
}

fn parse_line(i: &mut Inner, line: &str) {
    static LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\] (.*)$").unwrap());
    static RATE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^Current download rate: ([\d.]+) Mbps").unwrap());
    static APPID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^AppID (\d+) (.*)$").unwrap());
    static STATE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^state changed : ([^(]*)(?:\((.*)\))?").unwrap());
    static UPDATE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^App update changed : (.*)$").unwrap());
    static STARTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^update started : download (\d+)/(\d+)(?:.*?stage (\d+)/(\d+))?").unwrap());
    static SCHED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^scheduler finished : removed from schedule \(result ([^,]+)").unwrap());
    let Some(m) = LINE.captures(line) else { return };
    #[cfg(windows)]
    let at = local_time(&m[1]);
    #[cfg(target_os = "linux")]
    let at = crate::linux::local_time(&m[1]).unwrap_or_else(now_ms);
    let msg = &m[2];
    if msg.starts_with("Client version:") {
        // Steam (re)started: what it said before no longer holds.
        i.logs.clear();
        i.rate = None;
        return;
    }
    if let Some(x) = RATE.captures(msg) {
        i.rate = Some((x[1].parse::<f64>().unwrap_or(0.0) * 1e6 / 8.0, at));
        return;
    }
    let Some(x) = APPID.captures(msg) else { return };
    let appid = x[1].to_string();
    let rest = &x[2];
    let mut l = i.logs.get(&appid).cloned().unwrap_or_default();
    let f = |c: &regex::Captures, k: usize| c.get(k).and_then(|v| v.as_str().parse::<f64>().ok()).unwrap_or(0.0);
    if let Some(y) = STATE.captures(rest) {
        l.state = labels(&y[1]);
        l.at = at;
    } else if let Some(y) = UPDATE.captures(rest) {
        l.update = labels(&y[1]);
        // Between steps Steam logs a bare "Running Update": keep showing the last step.
        if l.update.len() > 1 || !l.update.iter().any(|u| u == "Running Update") {
            l.steps = Some(l.update.clone());
        }
        l.at = at;
    } else if let Some(y) = STARTED.captures(rest) {
        l.started = Some(Started { at, done: f(&y, 1), total: f(&y, 2), staged: f(&y, 3), stage_total: f(&y, 4) });
        i.live.remove(&appid);
        if !i.first_read {
            i.anchor_due.insert(appid.clone());
        }
    } else if rest.starts_with("finished update") {
        l.update = Vec::new();
        l.steps = None;
    } else if SCHED.is_match(rest) {
        l.at = at;
    } else {
        return;
    }
    i.logs.insert(appid, l);
}

fn watch(app: &AppHandle) {
    use notify::{RecursiveMode, Watcher};
    let (libs_, log_file) = {
        let i = d(app).inner.lock().unwrap();
        (i.libs.clone(), i.log_file.clone())
    };
    let a = app.clone();
    let Ok(mut w) = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        for p in &ev.paths {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if let Some(m) = MANIFEST.captures(name) {
                // A manifest Steam just created (a game being installed): read it right away.
                let known = d(&a).inner.lock().unwrap().apps.iter().any(|x| x.appid == m[1]);
                if !known {
                    read_manifest(&a, &p.to_string_lossy());
                }
                changed_soon(&a);
            } else if name.eq_ignore_ascii_case("libraryfolders.vdf") || name.eq_ignore_ascii_case("content_log.txt") || name.is_empty() {
                changed_soon(&a);
            }
        }
    }) else {
        return;
    };
    for dir in libs_ {
        let _ = w.watch(Path::new(&dir), RecursiveMode::NonRecursive);
    }
    if let Some(f) = log_file {
        let _ = w.watch(Path::new(&crate::util::dirname(&f)), RecursiveMode::NonRecursive);
    }
    *d(app).watcher.lock().unwrap() = Some(w);
}

fn changed_soon(app: &AppHandle) {
    let gen = d(app).change_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        sleep(400).await;
        if d(&app).change_gen.load(Ordering::SeqCst) == gen {
            refresh(&app).await;
        }
    });
}

fn busy_status(s: &str) -> bool {
    s == "downloading" || s == "installing"
}

fn schedule(app: &AppHandle) {
    let dl = d(app);
    if dl.stopped.load(Ordering::SeqCst) {
        return;
    }
    let gen = dl.timer_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let busy = items(app).iter().any(|i| matches!(i["status"].as_str(), Some("downloading" | "installing" | "starting")));
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let wait_ms = if busy {
            FAST_POLL
        } else if crate::games::asleep(&app) {
            60_000
        } else {
            SLOW_POLL
        };
        sleep(wait_ms).await;
        if d(&app).timer_gen.load(Ordering::SeqCst) != gen {
            return;
        }
        if !busy && !crate::games::asleep(&app) {
            // A library added in Steam, a game installed: look at everything again now and then.
            let a = app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                find_libraries(&a);
                read_all_manifests(&a);
            })
            .await;
        }
        if busy || !crate::games::asleep(&app) {
            refresh(&app).await;
        }
        if d(&app).timer_gen.load(Ordering::SeqCst) == gen {
            schedule(&app);
        }
    });
}

async fn refresh(app: &AppHandle) {
    {
        let a = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            refresh_manifests(&a);
            read_log(&a, false);
        })
        .await;
    }
    let due = !d(app).inner.lock().unwrap().anchor_due.is_empty();
    if due {
        #[cfg(windows)]
        sample_io(app).await;
        let mut i = d(app).inner.lock().unwrap();
        let due: Vec<String> = i.anchor_due.drain().collect();
        for appid in due {
            if let (Some(started), Some(io)) = (i.logs.get(&appid).and_then(|l| l.started), i.io) {
                i.live.insert(appid, Live { done: started.done, staged: started.staged, other: io.other, write: io.write, pid: io.pid });
            }
        }
    }
    #[cfg(windows)]
    check_requests(app);
    #[cfg(windows)]
    auto_update(app);
    announce(app);
    publish(app, false);
}

/* ---------------------------------------------------------------- */
/* Speed                                                              */
/* ---------------------------------------------------------------- */

fn sample(i: &mut Inner, appid: &str, bytes: f64) {
    let now = now_ms();
    let s = i.speed.entry(appid.to_string()).or_default();
    let last = s.samples.last().copied();
    if last.is_none_or(|l| l.1 != bytes) {
        s.samples.push((now, bytes));
    }
    if last.is_some_and(|l| bytes < l.1) {
        s.samples = vec![(now, bytes)]; // a new download
    }
    let newest = s.samples.last().copied();
    s.samples.retain(|x| now - x.0 < 60000);
    if s.samples.len() > 30 {
        let cut = s.samples.len() - 30;
        s.samples.drain(..cut);
    }
    if s.samples.is_empty() {
        if let Some(n) = newest {
            s.samples = vec![n];
        }
    }
    if let (Some(first), Some(end)) = (s.samples.first(), s.samples.last()) {
        if end.0 - first.0 >= 3000 {
            s.bps = (end.1 - first.1) / ((end.0 - first.0) as f64 / 1000.0);
        }
    }
}

/// steam.exe's I/O counters now, and the network speed over the last few seconds.
#[cfg(windows)]
async fn sample_io(app: &AppHandle) {
    let sys = launcher(app).system.clone();
    if !sys.available() {
        return;
    }
    let Ok(list) = sys.request("procIo", json!({ "name": "steam" }), 3000).await else { return };
    let Some(p) = list.as_array().and_then(|a| a.iter().max_by(|x, y| crate::util::num(&x["other"]).partial_cmp(&crate::util::num(&y["other"])).unwrap_or(std::cmp::Ordering::Equal))) else { return };
    let now = Io { t: now_ms(), pid: crate::util::num(&p["pid"]) as u64, other: crate::util::num(&p["other"]), write: crate::util::num(&p["write"]) };
    let mut i = d(app).inner.lock().unwrap();
    if i.io.is_some_and(|io| io.pid != now.pid) {
        // Steam restarted: its counters started again from zero.
        i.io_samples.clear();
        i.live.clear();
    }
    i.io_samples.retain(|x| now.t - x.t <= 4000);
    i.io_samples.push(now);
    let first = i.io_samples[0];
    if now.t - first.t >= 900 {
        i.io_speed = ((now.other - first.other) / ((now.t - first.t) as f64 / 1000.0)).max(0.0);
    }
    i.io = Some(now);
}

#[cfg(windows)]
fn steam_running(app: &AppHandle) -> bool {
    launcher(app).monitor.program_running("steam")
}

/* ---------------------------------------------------------------- */
/* What is going on                                                  */
/* ---------------------------------------------------------------- */

fn game_for(games: &[Value], appid: &str) -> Option<Value> {
    let mut fallback: Option<&Value> = None;
    for g in games {
        if crate::util::js_str(&g["steamAppId"]) == appid {
            if g["source"] == "steam" {
                return Some(json!({ "id": g["id"], "name": g["name"], "installed": g["installed"] }));
            }
            if fallback.is_none() {
                fallback = Some(g);
            }
        }
    }
    fallback.map(|g| json!({ "id": g["id"], "name": g["name"], "installed": g["installed"] }))
}

/// Every Steam app with an update to do or under way:
/// status: available | starting | queued | downloading | installing | paused | error
fn items(app: &AppHandle) -> Vec<Value> {
    let steam_on = steam_running(app);
    let restarting = d(app).restarting_steam.load(Ordering::SeqCst);
    let now = now_ms();
    // Extract only the lightweight fields needed for apps we track, avoiding cloning all of library.json.
    let game_lookup: HashMap<String, Value> = {
        let appids: Vec<String> = {
            let i = d(app).inner.lock().unwrap();
            i.apps.iter().map(|a| a.appid.clone()).chain(i.installs.iter().map(|(id, _)| id.clone())).collect()
        };
        if appids.is_empty() {
            HashMap::new()
        } else {
            library::with_games(app, |games| {
                let mut map = HashMap::new();
                for id in &appids {
                    if !map.contains_key(id) {
                        if let Some(g) = game_for(games, id) {
                            map.insert(id.clone(), g);
                        }
                    }
                }
                map
            })
        }
    };
    let mut i = d(app).inner.lock().unwrap();
    let mut out: Vec<(i64, Value)> = Vec::new();
    let mut live_taken = false; // the I/O counters go to one game (the first one under way)
    let apps = i.apps.clone();
    for a in &apps {
        let game = game_lookup.get(&a.appid).cloned();
        if game.is_none() && (scanner::STEAM_EXCLUDED_IDS.contains(&a.appid.as_str()) || scanner::STEAM_EXCLUDED_NAMES.is_match(&a.name)) {
            continue;
        }
        let l = i.logs.get(&a.appid).cloned().unwrap_or_default();
        let f = a.flags;
        // The log is newer than the manifest while Steam works on it (it writes the manifest less often).
        let log_newer = !l.state.is_empty() && (l.at as f64) >= a.mtime - 2000.0;
        let flag = |bit: u32, label: &str| if log_newer { l.state.iter().any(|s| s == label) } else { f & bit != 0 };
        let needs = flag(UPDATE_REQUIRED, "Update Required");
        let started = flag(UPDATE_STARTED, "Update Started");
        // Steam's finishing steps after the update is in place don't count.
        let running_update = steam_on && (needs || started) && (l.update.iter().any(|u| u == "Running Update") || (f & UPDATE_RUNNING != 0 && l.update.is_empty()));
        let paused = flag(UPDATE_PAUSED, "Update Paused");
        let queued = l.state.iter().any(|s| s == "Update Queued");
        let asked = i.requests.get(&a.appid).copied();
        if !needs && !started && !running_update {
            continue;
        }
        let mut status = "available";
        let mut phase = "";
        if running_update {
            let steps = l.steps.as_ref().unwrap_or(&l.update);
            let has = |p: &str| steps.iter().any(|x| x.starts_with(p));
            phase = if has("Committing") {
                "committing"
            } else if has("Verifying Installed") || has("Validating") {
                "checking" // steam://validate looks at the game first
            } else if has("Verifying") {
                "verifying"
            } else if has("Preallocating") || has("Reconfiguring") {
                "preparing"
            } else if has("Staging") && !has("Downloading") {
                "staging"
            } else {
                "downloading"
            };
            status = if phase == "downloading" || phase == "preparing" { "downloading" } else { "installing" };
        } else if queued && steam_on {
            status = "queued";
        } else if asked.is_some_and(|t| i.waiting_steam.contains(&a.appid) || now - t < START_TIMEOUT) {
            status = "starting";
        } else if paused || started {
            status = "paused";
        }
        let err_text = if !NOT_ERRORS.contains(&a.result) && a.result != 0 { update_error(a.result).map(str::to_string).unwrap_or_else(|| format!("Steam error {}.", a.result)) } else { String::new() };
        if status == "paused" && !err_text.is_empty() {
            status = "error";
        }
        // Bytes: the manifest, or what the log said when the update started.
        let mut total = a.to_download;
        let mut done = a.downloaded;
        if total == 0.0 {
            if let Some(s) = l.started {
                total = s.total;
                done = done.max(s.done);
            }
        }
        let mut bps = 0.0;
        let mut staged = a.staged;
        let working = busy_status(status);
        if let (true, Some(io)) = (working, i.io) {
            if !i.live.contains_key(&a.appid) && !live_taken {
                // Under way since before the launcher looked: start from what is known.
                let (bd, bs) = match l.started.filter(|s| s.done > a.downloaded) {
                    Some(s) => (s.done, if s.staged != 0.0 { s.staged } else { a.staged }),
                    None => (a.downloaded, a.staged),
                };
                i.live.insert(a.appid.clone(), Live { done: bd, staged: bs, other: io.other, write: io.write, pid: io.pid });
            }
        }
        if !working {
            i.live.remove(&a.appid);
        }
        let lv = if working && !live_taken { i.live.get(&a.appid).copied() } else { None };
        let io = i.io;
        let rate = i.rate;
        let io_speed = i.io_speed;
        let sp = i.speed.entry(a.appid.clone()).or_default();
        match (lv, io) {
            (Some(lv), Some(io)) if io.pid == lv.pid => {
                // Steam downloads one game at a time: its traffic since the anchor is this game's.
                live_taken = true;
                if let Some(s) = l.started.filter(|s| s.total != 0.0) {
                    if total == 0.0 {
                        total = s.total;
                    }
                }
                done = done.max(lv.done + (io.other - lv.other));
                staged = staged.max(lv.staged + (io.write - lv.write));
                bps = if status == "downloading" { io_speed } else { 0.0 };
                sp.shown = 0.0;
            }
            _ if status == "downloading" => {
                let fresh = sp.samples.len() > 1 && sp.samples.last().is_some_and(|x| now - x.0 < 15000);
                bps = if fresh && sp.bps > 0.0 {
                    sp.bps
                } else if let Some((r, at)) = rate.filter(|r| now - r.1 < 120000) {
                    let _ = at;
                    r
                } else {
                    sp.bps
                };
                // Between manifest writes, move on at the measured speed (never backwards, never past the end).
                if let Some(last) = sp.samples.last() {
                    if bps > 0.0 {
                        done = done.max((total - 1.0).min(last.1 + bps * (now - last.0) as f64 / 1000.0));
                    }
                }
                done = done.max(sp.shown);
                sp.shown = done;
            }
            _ => sp.shown = 0.0,
        }
        let stage_total = if a.to_stage != 0.0 { a.to_stage } else { l.started.map(|s| s.stage_total).unwrap_or(0.0) };
        let since = l.started.map(|s| s.at).filter(|t| *t != 0).unwrap_or(l.at);
        let waiting = i.waiting_steam.contains(&a.appid);
        out.push((
            since,
            json!({
                "appid": a.appid,
                "gameId": game.as_ref().map(|g| g["id"].clone()).unwrap_or(Value::Null),
                "name": game.as_ref().map(|g| g["name"].clone()).unwrap_or(json!(a.name)),
                "status": status,
                "phase": phase,
                "total": total,
                "done": done.min(total),
                "stageTotal": stage_total,
                "staged": staged.min(if stage_total != 0.0 { stage_total } else { staged }),
                "speed": crate::util::js_round(bps),
                "eta": if bps > 0.0 && total > done { json!(crate::util::js_round((total - done) / bps)) } else { Value::Null },
                "error": if status == "error" { err_text.clone() } else { String::new() },
                "scheduled": if status == "available" && a.scheduled > now as f64 { a.scheduled } else { 0.0 },
                "steamRunning": steam_on,
                "waitingSteam": status == "starting" && waiting,
                "restartingSteam": status == "starting" && waiting && restarting,
                "since": since,
            }),
        ));
    }
    // Installs asked for whose dialog is still open in Steam (no manifest yet).
    let known: HashSet<String> = i.apps.iter().map(|a| a.appid.clone()).collect();
    i.installs.retain(|(appid, inst)| !known.contains(appid) && now - inst.at <= 3 * 60000);
    for (appid, inst) in i.installs.clone() {
        out.push((
            inst.at,
            json!({
                "appid": appid, "gameId": inst.game_id, "name": inst.name, "status": "starting",
                "phase": if inst.restarting { "restarting" } else { "confirm" }, "install": true,
                "total": 0, "done": 0, "stageTotal": 0, "staged": 0, "speed": 0, "eta": null, "error": "",
                "scheduled": 0, "steamRunning": steam_on, "waitingSteam": i.waiting_steam.contains(&appid), "since": inst.at,
            }),
        ));
    }
    // Under way first, then queued, then the rest; Steam's own order within each.
    let rank = |s: &str| match s {
        "downloading" | "installing" => 0,
        "starting" => 1,
        "queued" => 2,
        "paused" => 3,
        "error" => 4,
        _ => 5,
    };
    out.sort_by(|x, y| {
        rank(x.1["status"].as_str().unwrap_or("")).cmp(&rank(y.1["status"].as_str().unwrap_or(""))).then(x.0.cmp(&y.0)).then_with(|| crate::files::natural_cmp(x.1["name"].as_str().unwrap_or(""), y.1["name"].as_str().unwrap_or("")))
    });
    out.into_iter().map(|(_, v)| v).collect()
}

#[cfg(windows)]
pub fn public_state(app: &AppHandle) -> Value {
    // Epic installs and updates show in the same list (epicdownloads.rs).
    let mut list = items(app);
    list.extend(crate::epicdownloads::items(app));
    // And those running through Legendary (legendary.rs).
    list.extend(crate::legendary::items(app));
    // And Xbox games in the Microsoft Store's install queue (xboxinstalls.rs).
    list.extend(crate::xboxinstalls::items(app));
    json!({ "available": steam_path(app).is_some() || crate::epicdownloads::available() || crate::legendary::account(app).is_some() || crate::xboxinstalls::any(app), "steamRunning": steam_running(app), "items": list })
}

fn publish(app: &AppHandle, now: bool) {
    let gen = d(app).publish_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if !now {
            sleep(150).await;
        }
        loop {
            let dl = d(&app);
            if dl.publish_gen.load(Ordering::SeqCst) != gen || dl.stopped.load(Ordering::SeqCst) {
                return;
            }
            if dl.publishing.swap(true, Ordering::SeqCst) {
                // Another publisher tick is mid-flight; yield briefly so this newer gen isn't dropped.
                sleep(50).await;
                continue;
            }
            let steam_busy = items(&app).iter().any(|i| busy_status(i["status"].as_str().unwrap_or("")));
            if steam_busy {
                #[cfg(windows)]
        sample_io(&app).await;
            }
            dl.publishing.store(false, Ordering::SeqCst);
            if dl.stopped.load(Ordering::SeqCst) {
                return;
            }
            let st = public_state(&app);
            let list = st["items"].as_array().cloned().unwrap_or_default();
            let any_busy = list.iter().any(|i| busy_status(i["status"].as_str().unwrap_or("")));
            let sig = Value::Array(
                list.iter()
                    .map(|i| {
                        let done = crate::util::num(&i["done"]);
                        json!([i["appid"], i["status"], i["phase"], i["error"], i["total"], if any_busy { json!(crate::util::js_round(done / 1e5)) } else { i["done"].clone() }])
                    })
                    .collect(),
            )
            .to_string();
            let changed = {
                let mut inner = dl.inner.lock().unwrap();
                let c = sig != inner.last_sig;
                if c {
                    inner.last_sig = sig;
                }
                c
            };
            if changed {
                crate::util::send_value(&app, "downloads:state", st);
            }
            // Only keep Steam's 1s interpolation loop alive while a Steam download is active
            // (Epic, Legendary, and Xbox publish their own progress).
            if !steam_busy {
                return;
            }
            sleep(PUBLISH_MS).await;
        }
    });
}

/* ---------------------------------------------------------------- */
/* Notifications                                                     */
/* ---------------------------------------------------------------- */

fn fmt_bytes(n: f64) -> String {
    let u = ["B", "KB", "MB", "GB", "TB"];
    let mut i = 0;
    let mut v = n;
    while v >= 1000.0 && i < u.len() - 1 {
        v /= 1000.0;
        i += 1;
    }
    if v >= 100.0 || i == 0 {
        format!("{} {}", crate::util::js_round(v), u[i])
    } else {
        format!("{:.1} {}", v, u[i])
    }
}

fn notify(app: &AppHandle, mut n: Value) {
    let mut out = json!({ "icon": "download", "kind": "downloads" });
    if let (Value::Object(o), Value::Object(m)) = (&mut out, &mut n) {
        for (k, v) in std::mem::take(m) {
            o.insert(k, v);
        }
    }
    send(app, "notify", out);
}

fn announce(app: &AppHandle) {
    let list = items(app);
    let current: HashMap<String, String> = list.iter().map(|i| (i["appid"].as_str().unwrap_or("").to_string(), i["status"].as_str().unwrap_or("").to_string())).collect();
    let notified = d(app).inner.lock().unwrap().notified.clone();
    for (appid, was) in &notified {
        if current.contains_key(appid) {
            continue;
        }
        // Gone from the list: done, if it was being updated.
        let a = {
            let mut i = d(app).inner.lock().unwrap();
            i.notified.retain(|(x, _)| x != appid);
            i.apps.iter().find(|a| a.appid == *appid).cloned()
        };
        if let Some(a) = a {
            if a.flags & UPDATE_REQUIRED == 0 && ["downloading", "installing", "queued", "paused", "starting"].contains(&was.as_str()) {
                let game = library::with_games(app, |games| game_for(games, appid));
                let fresh = game.as_ref().is_some_and(|g| g["installed"] == false);
                notify(
                    app,
                    json!({ "completedDownload": appid, "title": if fresh { "Download complete" } else { "Update complete" }, "body": game.as_ref().map(|g| g["name"].clone()).unwrap_or(json!(a.name)), "gameId": game.as_ref().map(|g| g["id"].clone()) }),
                );
                if fresh {
                    // A game finished installing: the library picks it up as installed.
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        library::scan(&app, true).await;
                    });
                }
            }
        }
    }
    for it in &list {
        let appid = it["appid"].as_str().unwrap_or("").to_string();
        let status = it["status"].as_str().unwrap_or("").to_string();
        let was = {
            let mut i = d(app).inner.lock().unwrap();
            let was = i.notified.iter().find(|(x, _)| *x == appid).map(|(_, s)| s.clone());
            if was.as_deref() == Some(status.as_str()) {
                continue;
            }
            match i.notified.iter_mut().find(|(x, _)| *x == appid) {
                Some(slot) => slot.1 = status.clone(),
                None => i.notified.push((appid.clone(), status.clone())),
            }
            was
        };
        if was.is_none() && status == "available" {
            continue; // seen at startup: the hub says so
        }
        if busy_status(&status) && !was.as_deref().is_some_and(busy_status) {
            let game = library::with_games(app, |games| game_for(games, &appid));
            let title = if game.as_ref().is_some_and(|g| g["installed"] == false) { "Downloading" } else { "Downloading update" };
            let name = crate::util::js_str(&it["name"]);
            let total = crate::util::num(&it["total"]);
            let body = if total != 0.0 { format!("{name} · {}", fmt_bytes(total)) } else { name };
            notify(app, json!({ "title": title, "body": body, "gameId": it["gameId"], "silent": was.is_none() }));
        } else if status == "error" && was.is_some() {
            notify(app, json!({ "title": format!("Couldn't update {}", crate::util::js_str(&it["name"])), "body": it["error"], "icon": "info", "error": true, "gameId": it["gameId"] }));
        }
    }
}

/* ---------------------------------------------------------------- */
/* Starting updates                                                  */
/* ---------------------------------------------------------------- */

fn valid_appid(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_digit())
}

/// Ask Steam to update a game now (it would otherwise wait for its schedule or
/// the next start of the game). Steam starts minimized to the tray if it isn't running.
#[cfg(windows)]
pub async fn update(app: &AppHandle, appid: &str) -> Result<Value, String> {
    let appid = appid.to_string();
    if steam_path(app).is_none() || !valid_appid(&appid) {
        return Err("Steam was not found.".into());
    }
    {
        let mut i = d(app).inner.lock().unwrap();
        i.requests.insert(appid.clone(), now_ms());
        i.waiting_steam.insert(appid.clone());
    }
    publish(app, true);
    schedule(app);
    let r: Result<(), String> = async {
        if !update_by_restart(app, &appid).await? {
            ensure_steam(app).await?;
            quietly(app, &format!("steam://validate/{appid}")).await?;
        }
        Ok(())
    }
    .await;
    {
        let mut i = d(app).inner.lock().unwrap();
        i.waiting_steam.remove(&appid);
        if r.is_err() {
            i.requests.remove(&appid);
        } else {
            i.requests.insert(appid.clone(), now_ms()); // Steam has START_TIMEOUT from now to take it up
        }
    }
    r?;
    publish(app, true);
    Ok(json!(true))
}

/// Start an update without Steam checking the game's files: mark it started in
/// its manifest while Steam is closed, then start Steam in the tray. One
/// restart at a time. False when validate is the better way.
#[cfg(windows)]
async fn update_by_restart(app: &AppHandle, appid: &str) -> Result<bool, String> {
    let _one = d(app).restart_queue.lock().await;
    {
        let a = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || refresh_manifests(&a)).await;
    }
    let a = d(app).inner.lock().unwrap().apps.iter().find(|x| x.appid == appid).cloned();
    let Some(a) = a else { return Ok(false) };
    if a.flags & INSTALLED == 0 || !launcher(app).monitor.is_empty() {
        return Ok(false);
    }
    if a.flags & UPDATE_RUNNING != 0 {
        return Ok(true); // already going
    }
    let running = steam_process();
    if running && a.on_disk < QUICK_UPDATE_MIN {
        return Ok(false);
    }
    d(app).restarting_steam.store(running, Ordering::SeqCst);
    publish(app, true);
    let r: Result<bool, String> = async {
        stop_steam(app).await?; // Steam writes its manifests as it closes: change them after
        let text = fs::read_to_string(&a.file).map_err(|e| e.to_string())?;
        static FLAGS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"("StateFlags"\s+")(\d+)(")"#).unwrap());
        let Some(m) = FLAGS.captures(&text) else { return Ok(false) };
        let old: u32 = m[2].parse().unwrap_or(0);
        let flags = old | UPDATE_STARTED;
        if flags != old {
            let whole = m.get(0).unwrap();
            let new_text = format!("{}{}{}{}{}", &text[..whole.start()], &m[1], flags, &m[3], &text[whole.end()..]);
            crate::util::atomic_write(Path::new(&a.file), new_text)?;
        }
        start_steam(app).await?;
        read_manifest(app, &a.file);
        Ok(true)
    }
    .await;
    d(app).restarting_steam.store(false, Ordering::SeqCst);
    r
}

/// Install a game the user owns: Steam's install dialog opens (in front of the
/// launcher); once the user confirms, the download shows up like an update.
#[cfg(windows)]
pub async fn install(app: &AppHandle, appid: &str, name: &str, game_id: Value) -> Result<Value, String> {
    let appid = appid.to_string();
    if steam_path(app).is_none() || !valid_appid(&appid) {
        return Err("Steam was not found.".into());
    }
    let inst = || Install { at: now_ms(), name: name.to_string(), game_id: game_id.clone(), restarting: false };
    {
        let mut i = d(app).inner.lock().unwrap();
        i.installs.retain(|(x, _)| *x != appid);
        i.installs.push((appid.clone(), inst()));
        i.waiting_steam.insert(appid.clone());
    }
    publish(app, true);
    schedule(app);
    let r = ensure_steam(app).await;
    {
        let mut i = d(app).inner.lock().unwrap();
        i.waiting_steam.remove(&appid);
        if r.is_err() {
            i.installs.retain(|(x, _)| *x != appid);
        }
    }
    r?;
    let sys_ok = launcher(app).system.available();
    let main = if sys_ok { steam_window(app).await } else { None };
    let shown: HashSet<i64> = steam_windows(app).await.iter().filter(|w| truthy(&w["visible"])).filter_map(|w| w["hwnd"].as_i64()).collect();
    {
        let mut i = d(app).inner.lock().unwrap();
        i.installs.retain(|(x, _)| *x != appid);
        i.installs.push((appid.clone(), inst()));
    }
    steam_url(app, &format!("steam://install/{appid}")).await?;
    publish(app, true);
    let main_open = main.as_ref().is_some_and(|m| truthy(&m["visible"]) && !truthy(&m["minimized"]));
    let a = app.clone();
    tauri::async_runtime::spawn(async move { follow_dialog(&a, shown, main_open).await });
    Ok(json!(true))
}

/// The Steam libraries (drives) a game can go to, with their free space, and the game's sizes.
#[cfg(windows)]
pub async fn install_info(app: &AppHandle, appid: &str) -> Result<Value, String> {
    let Some(sp) = steam_path(app) else { return Err("Steam was not found.".into()) };
    find_libraries(app);
    let mut libraries: Vec<Value> = Vec::new();
    for dir in libs(app) {
        let root = crate::util::dirname(&dir);
        let (total, free) = crate::winapi::disk_space(&root).unwrap_or((0, 0));
        if !libraries.iter().any(|l| l["path"].as_str().is_some_and(|p| p.eq_ignore_ascii_case(&root))) {
            libraries.push(json!({ "path": root, "drive": root.chars().take(2).collect::<String>().to_uppercase(), "free": free, "total": total }));
        }
    }
    let (sp2, id) = (sp.clone(), appid.to_string());
    let details = tauri::async_runtime::spawn_blocking(move || crate::steamowned::app_details(&sp2, &id)).await.ok().flatten();
    Ok(json!({
        "libraries": libraries,
        "size": details.as_ref().map(|d| d["size"].clone()).filter(truthy).unwrap_or(json!(0)),
        "download": details.as_ref().map(|d| d["download"].clone()).filter(truthy).unwrap_or(json!(0)),
        "steamRunning": steam_process(),
        "gameRunning": !launcher(app).monitor.is_empty(),
    }))
}

/// Install into a library the user picked in the launcher, without Steam's
/// dialog: the manifest goes into that library, Steam restarts in the tray (it
/// only reads manifests when it starts) and is told to install.
#[cfg(windows)]
pub async fn install_to(app: &AppHandle, appid: &str, library_dir: &str, name: &str, game_id: Value) -> Result<Value, String> {
    let appid = appid.to_string();
    let Some(sp) = steam_path(app).filter(|_| valid_appid(&appid)) else { return Err("Steam was not found.".into()) };
    if !launcher(app).monitor.is_empty() {
        return Err("Close the game first: Steam restarts in the background to start the download.".into());
    }
    find_libraries(app);
    let Some(lib) = libs(app).into_iter().find(|dir| crate::util::dirname(dir).to_lowercase() == library_dir.to_lowercase()) else {
        return Err("That Steam library folder is gone.".into());
    };
    let (sp2, id) = (sp.clone(), appid.clone());
    let details = tauri::async_runtime::spawn_blocking(move || crate::steamowned::app_details(&sp2, &id)).await.ok().flatten();
    let Some(details) = details.filter(|d| d["installdir"].as_str().is_some_and(|s| !s.is_empty())) else {
        return Err("Steam has no install details for this game yet. Open it in Steam once, then try again.".into());
    };
    let (active, _) = crate::steamowned::steam_accounts(&sp);
    let dname = details["name"].as_str().filter(|n| !n.is_empty()).unwrap_or(name).to_string();
    {
        let mut i = d(app).inner.lock().unwrap();
        i.requests.insert(appid.clone(), now_ms());
        i.waiting_steam.insert(appid.clone());
        i.installs.retain(|(x, _)| *x != appid);
        i.installs.push((appid.clone(), Install { at: now_ms(), name: if name.is_empty() { dname.clone() } else { name.to_string() }, game_id, restarting: true }));
    }
    publish(app, true);
    schedule(app);
    let r: Result<(), String> = async {
        let _one = d(app).restart_queue.lock().await;
        let file = crate::util::join(&[&lib, &format!("appmanifest_{appid}.acf")]);
        if !Path::new(&file).exists() {
            let q = |v: &str| v.replace(['"', '\\'], "");
            let owner = active.as_deref().and_then(|a| a.parse::<u64>().ok()).map(|a| (a + 76561197960265728).to_string()).unwrap_or_else(|| "0".into());
            let fields: [(&str, String); 20] = [
                ("appid", appid.clone()),
                ("universe", "1".into()),
                ("name", q(&dname)),
                ("StateFlags", "1026".into()), // update required + update started: Steam downloads it
                ("installdir", q(details["installdir"].as_str().unwrap_or(""))),
                ("LastUpdated", "0".into()),
                ("SizeOnDisk", "0".into()),
                ("StagingSize", "0".into()),
                ("buildid", "0".into()),
                ("LastOwner", owner),
                ("UpdateResult", "0".into()),
                ("BytesToDownload", "0".into()),
                ("BytesDownloaded", "0".into()),
                ("BytesToStage", "0".into()),
                ("BytesStaged", "0".into()),
                ("TargetBuildID", "0".into()),
                ("AutoUpdateBehavior", "0".into()),
                ("AllowOtherDownloads", "0".into()),
                ("ScheduledAutoUpdate", "0".into()),
                ("", String::new()),
            ];
            let body: Vec<String> = fields.iter().filter(|(k, _)| !k.is_empty()).map(|(k, v)| format!("\t\"{k}\"\t\t\"{v}\"")).collect();
            crate::util::atomic_write(Path::new(&file), format!("\"AppState\"\n{{\n{}\n}}\n", body.join("\n")))?;
        }
        restart_steam(app).await?;
        d(app).inner.lock().unwrap().installs.retain(|(x, _)| *x != appid);
        quietly(app, &format!("steam://install/{appid}")).await?;
        // Steam asked anyway (it didn't take the manifest): let the user answer it.
        if let Some(dialog) = steam_windows(app).await.into_iter().find(|w| w["title"] == "Install") {
            let _ = launcher(app).system.request("fgSet", json!({ "hwnd": dialog["hwnd"] }), 3000).await;
        }
        Ok(())
    }
    .await;
    {
        let mut i = d(app).inner.lock().unwrap();
        i.waiting_steam.remove(&appid);
        if r.is_err() {
            i.requests.remove(&appid);
            i.installs.retain(|(x, _)| *x != appid);
        } else {
            i.requests.insert(appid.clone(), now_ms());
        }
    }
    r?;
    let a = app.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || read_all_manifests(&a)).await;
    publish(app, true);
    Ok(json!(true))
}

/// Steam closed (cleanly) and started again in the tray, signed in.
#[cfg(windows)]
async fn restart_steam(app: &AppHandle) -> Result<(), String> {
    d(app).restarting_steam.store(true, Ordering::SeqCst);
    publish(app, true);
    let r = async {
        stop_steam(app).await?;
        start_steam(app).await
    }
    .await;
    d(app).restarting_steam.store(false, Ordering::SeqCst);
    r
}

/// Steam closed cleanly (if it was running).
#[cfg(windows)]
async fn stop_steam(app: &AppHandle) -> Result<(), String> {
    if !steam_process() {
        return Ok(());
    }
    steam_url(app, "-shutdown").await?;
    for _ in 0..60 {
        sleep(500).await;
        if !steam_process() {
            return Ok(());
        }
    }
    Err("Steam didn’t close. Close Steam, then try again.".into())
}

/// Steam started in the tray and signed in.
#[cfg(windows)]
async fn start_steam(app: &AppHandle) -> Result<(), String> {
    let since = now_ms() - 2000;
    steam_url(app, "-silent").await?;
    for _ in 0..120 {
        sleep(1000).await;
        if signed_in_since(app, since) {
            sleep(3000).await; // its library and downloads come up right after
            return Ok(());
        }
    }
    Err("Steam didn’t sign in. Open Steam and sign in, then try again.".into())
}

/// Uninstall games without Steam's dialog: Steam closes, each game's manifest
/// and folders go (its files in steamapps\common, downloads, shader cache and
/// workshop items, as Steam's own uninstall does), and Steam starts again in
/// the tray if it was running. Cloud saves and userdata stay.
#[cfg(windows)]
pub async fn uninstall(app: &AppHandle, appids: Vec<String>) -> Result<Vec<String>, String> {
    if steam_path(app).is_none() {
        return Err("Steam was not found.".into());
    }
    let mut ids: Vec<String> = Vec::new();
    for a in appids {
        if valid_appid(&a) && !ids.contains(&a) {
            ids.push(a);
        }
    }
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    if !launcher(app).monitor.is_empty() {
        return Err("Close the game first: Steam restarts in the background to remove games.".into());
    }
    find_libraries(app);
    let list = items(app);
    let mut targets: Vec<(String, String, String, Option<String>)> = Vec::new();
    for appid in &ids {
        if list.iter().any(|it| it["appid"] == *appid && matches!(it["status"].as_str(), Some("starting" | "queued" | "downloading" | "installing"))) {
            return Err("Stop its download in Steam first.".into());
        }
        for lib in libs(app) {
            let manifest = crate::util::join(&[&lib, &format!("appmanifest_{appid}.acf")]);
            if !Path::new(&manifest).exists() {
                continue;
            }
            let installdir = fs::read_to_string(&manifest).ok().map(|t| vdf::parse(&t)).and_then(|r| vdf::get_ci(&r, &["AppState"]).and_then(|s| vdf::str_ci(s, &["installdir"])).map(str::to_string)).unwrap_or_default();
            let common = crate::util::join(&[&lib, "common"]);
            // Only ever a folder inside steamapps\common, never common itself.
            let dir = if installdir.is_empty() { None } else { Some(crate::util::resolve(&crate::util::join(&[&common, &installdir]))) };
            let inside = dir.as_ref().is_some_and(|d| d.to_lowercase().starts_with(&format!("{}\\", common.to_lowercase())));
            targets.push((appid.clone(), lib.clone(), manifest, if inside { dir } else { None }));
        }
    }
    let _one = d(app).restart_queue.lock().await;
    let was_running = steam_process();
    d(app).restarting_steam.store(true, Ordering::SeqCst);
    publish(app, true);
    let mut removed = Vec::new();
    let r = stop_steam(app).await;
    if r.is_ok() {
        for (appid, lib, manifest, dir) in &targets {
            let mut paths = vec![manifest.clone()];
            if let Some(d) = dir {
                paths.push(d.clone());
            }
            for p in [
                crate::util::join(&[lib, "downloading", appid]),
                crate::util::join(&[lib, "temp", appid]),
                crate::util::join(&[lib, "shadercache", appid]),
                crate::util::join(&[lib, "workshop", "content", appid]),
                crate::util::join(&[lib, "workshop", &format!("appworkshop_{appid}.acf")]),
            ] {
                paths.push(p);
            }
            let paths2 = paths.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                for p in paths2 {
                    let path = Path::new(&p);
                    for _ in 0..4 {
                        let r = if path.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) };
                        if r.is_ok() || !path.exists() {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
            })
            .await;
            if !Path::new(manifest).exists() {
                removed.push(appid.clone());
            }
        }
    }
    let restart = if was_running { start_steam(app).await } else { Ok(()) };
    d(app).restarting_steam.store(false, Ordering::SeqCst);
    let a = app.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || read_all_manifests(&a)).await;
    publish(app, true);
    r?;
    restart?;
    Ok(removed)
}

/// Every visible titled window of Steam's interface.
#[cfg(windows)]
async fn steam_windows(app: &AppHandle) -> Vec<Value> {
    let sys = launcher(app).system.clone();
    if !sys.available() {
        return Vec::new();
    }
    sys.request("appWindows", json!({ "name": "steamwebhelper", "title": "" }), 3000)
        .await
        .ok()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
        .into_iter()
        .filter(|w| truthy(&w["visible"]) && !truthy(&w["minimized"]))
        .collect()
}

/// Steam's install dialog: bring it to the front when it appears, and once it
/// is gone, put Steam's main window back in the tray if it came up with it
/// (unless it was open before), then hand the focus back to the launcher.
#[cfg(windows)]
async fn follow_dialog(app: &AppHandle, before: HashSet<i64>, main_was_open: bool) {
    let sys = launcher(app).system.clone();
    let mut dialog: Option<Value> = None;
    for _ in 0..60 {
        sleep(250).await;
        let main = steam_window(app).await;
        let fresh: Vec<Value> = steam_windows(app).await.into_iter().filter(|w| !before.contains(&w["hwnd"].as_i64().unwrap_or(0)) && main.as_ref().is_none_or(|m| w["hwnd"] != m["hwnd"])).collect();
        if let Some(f) = fresh.into_iter().next() {
            dialog = Some(f);
            break;
        }
    }
    let Some(dialog) = dialog else { return };
    let _ = sys.request("fgSet", json!({ "hwnd": dialog["hwnd"] }), 3000).await;
    // Wait for the user to answer it (up to a few minutes).
    for _ in 0..720 {
        sleep(250).await;
        if !steam_windows(app).await.iter().any(|w| w["hwnd"] == dialog["hwnd"]) {
            break;
        }
    }
    if !main_was_open {
        if let Some(main) = steam_window(app).await {
            if truthy(&main["visible"]) && !truthy(&main["minimized"]) {
                let _ = sys.request("windowCmd", json!({ "hwnd": main["hwnd"], "action": "close" }), 3000).await;
            }
        }
    }
    games::downloads_focus(app);
}

/// Steam's main window (a steamwebhelper window titled "Steam"), or None.
#[cfg(windows)]
async fn steam_window(app: &AppHandle) -> Option<Value> {
    let list = launcher(app).system.request("appWindows", json!({ "name": "steamwebhelper", "title": "Steam" }), 3000).await.ok()?;
    let list = list.as_array()?;
    list.iter().find(|w| truthy(&w["visible"])).or(list.first()).cloned()
}

/// Steam answers a steam:// link by showing its window on the Downloads page.
/// The launcher stays on top meanwhile, and the window goes back to how it
/// was: closed to the tray (its own X) if it was hidden, minimized if it was.
#[cfg(windows)]
async fn quietly(app: &AppHandle, url: &str) -> Result<(), String> {
    let sys = launcher(app).system.clone();
    let before = if sys.available() { steam_window(app).await } else { None };
    let was_open = before.as_ref().is_some_and(|b| truthy(&b["visible"]) && !truthy(&b["minimized"]));
    games::downloads_cover(app, true);
    let r = async {
        steam_url(app, url).await?;
        if was_open || !sys.available() {
            return Ok(());
        }
        // Steam may still be bringing the window up when it is first seen (and
        // then show it again): keep at it until it has stayed away for a moment.
        let mut sent_at = 0i64;
        for _ in 0..50 {
            sleep(150).await;
            let w = steam_window(app).await;
            match w {
                Some(w) if truthy(&w["visible"]) && !truthy(&w["minimized"]) => {
                    let action = if before.as_ref().is_some_and(|b| truthy(&b["visible"])) { "minimize" } else { "close" };
                    let _ = sys.request("windowCmd", json!({ "hwnd": w["hwnd"], "action": action }), 3000).await;
                    sent_at = now_ms();
                }
                _ => {
                    if sent_at != 0 && now_ms() - sent_at > 1500 {
                        break;
                    }
                }
            }
        }
        Ok(())
    }
    .await;
    games::downloads_cover(app, false);
    r
}

/// Hand a steam:// link (or a switch) to Steam through steam.exe, which passes it on to a running Steam.
#[cfg(windows)]
async fn steam_url(app: &AppHandle, args: &str) -> Result<(), String> {
    let Some(sp) = steam_path(app) else { return Ok(()) };
    let exe = crate::util::join(&[&sp, "steam.exe"]);
    let sys = launcher(app).system.clone();
    if Path::new(&exe).exists() && sys.available() {
        sys.request("launch", json!({ "file": exe, "args": args, "cwd": sp }), 30000).await.map(|_| ())
    } else if args.starts_with("steam://") {
        crate::winapi::open_external(args);
        Ok(())
    } else {
        Ok(())
    }
}

/// Is steam.exe running (checked now)?
#[cfg(windows)]
fn steam_process() -> bool {
    crate::winapi::processes().iter().any(|(_, _, n)| n.eq_ignore_ascii_case("steam.exe"))
}

/// Steam running and signed in; started in the tray if it isn't running.
#[cfg(windows)]
async fn ensure_steam(app: &AppHandle) -> Result<(), String> {
    if steam_process() {
        return Ok(());
    }
    start_steam(app).await
}

/// Whether connection_log.txt says Steam signed in after `since`.
#[cfg(windows)]
fn signed_in_since(app: &AppHandle, since: i64) -> bool {
    let Some(sp) = steam_path(app) else { return false };
    let Ok(mut f) = fs::File::open(crate::util::join(&[&sp, "logs", "connection_log.txt"])) else { return false };
    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
    let len = size.min(64 * 1024);
    let mut buf = vec![0u8; len as usize];
    if f.seek(SeekFrom::Start(size - len)).is_err() || f.read_exact(&mut buf).is_err() {
        return false;
    }
    static ON: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\] \[Logged On,").unwrap());
    String::from_utf8_lossy(&buf).lines().any(|line| ON.captures(line).is_some_and(|m| local_time(&m[1]) >= since))
}

/// Steam didn't take an update request up: say so (it may want the user in its own window).
#[cfg(windows)]
fn check_requests(app: &AppHandle) {
    if d(app).inner.lock().unwrap().requests.is_empty() {
        return;
    }
    let now = now_ms();
    let list = items(app);
    let reqs: Vec<(String, i64)> = d(app).inner.lock().unwrap().requests.iter().map(|(k, v)| (k.clone(), *v)).collect();
    for (appid, at) in reqs {
        let it = list.iter().find(|x| x["appid"] == appid.as_str());
        let mut i = d(app).inner.lock().unwrap();
        match it {
            None => {
                i.requests.remove(&appid); // done
                continue;
            }
            Some(it) if matches!(it["status"].as_str(), Some("queued" | "downloading" | "installing")) => {
                i.requests.remove(&appid); // under way
                continue;
            }
            _ => {}
        }
        if i.waiting_steam.contains(&appid) || now - at < START_TIMEOUT {
            continue;
        }
        i.requests.remove(&appid);
        drop(i);
        let it = it.unwrap();
        notify(app, json!({ "title": "Steam didn't start the update", "body": format!("{} · Open Steam › Downloads to start it.", crate::util::js_str(&it["name"])), "icon": "info", "error": true, "gameId": it["gameId"] }));
    }
}

/// Settings › Library › Update Steam Games Right Away: don't wait for Steam's schedule.
#[cfg(windows)]
fn auto_update(app: &AppHandle) {
    if !truthy(&setting(app, "steamAutoUpdate")) || !launcher(app).monitor.is_empty() || !steam_running(app) {
        return;
    }
    for it in items(app) {
        if it["status"] != "available" || !truthy(&it["gameId"]) {
            continue;
        }
        let appid = it["appid"].as_str().unwrap_or("").to_string();
        let key = {
            let mut i = d(app).inner.lock().unwrap();
            let key = i.apps.iter().find(|a| a.appid == appid).map(|a| a.target_build.clone()).filter(|t| !t.is_empty()).unwrap_or_else(|| "any".into());
            if i.auto_asked.get(&appid) == Some(&key) {
                continue;
            }
            i.auto_asked.insert(appid.clone(), key.clone());
            key
        };
        let _ = key;
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = update(&app, &appid).await;
        });
    }
}

#[cfg(target_os = "linux")]
fn steam_running(_: &AppHandle) -> bool {
    crate::linux::steam_running()
}

#[cfg(target_os = "linux")]
pub fn public_state(app: &AppHandle) -> Value {
    if steam_path(app).is_none() {
        return json!({ "available": false, "steamRunning": false, "items": [] });
    }
    json!({ "available": true, "steamRunning": steam_running(app), "items": items(app) })
}
