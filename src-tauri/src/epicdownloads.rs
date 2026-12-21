//! Epic Games downloads: installs and updates under way in the Epic Games
//! Launcher (the new one, %LOCALAPPDATA%\com.epicgames.eglv2), for the
//! Downloads screen, the game hub and the tiles' progress bars. Everything is
//! read from the launcher's own log (the newest logs\EpicGamesLauncher_*.log);
//! nothing is sent to Epic and its auth folder isn't read.
//!
//!  - "ProductState transition ... new_state=X ... app_id=ns:item:appName":
//!    Queued, Installing / Updating (downloading), Paused / CanResumeInstall,
//!    CanLaunch (done).
//!  - "(Install|Update) prepared, requesting the first chunk ... bytes=N": how
//!    much this download fetches.
//!  - "event Download.Started / Paused / Ended ... attempt_id=.. bytes_transferred=N".
//!
//! The launcher doesn't log a running byte count, so progress in between comes
//! from EpicGamesLauncher.exe's network I/O (the helper's procIo, read about
//! once a second while something downloads), as for Steam.

use crate::util::{now_ms, send};
use crate::{launcher, library};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Seek, SeekFrom},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        LazyLock, Mutex,
    },
    time::Duration,
};
use tauri::AppHandle;

const BUSY_POLL: u64 = 1000;
const IDLE_POLL: u64 = 5000;
/// At most this much of a log is read when the launcher starts looking at it.
const FIRST_READ: u64 = 32 * 1024 * 1024;
/// The launcher's process (lower case, no .exe, as the monitor and procIo name it).
const PROCESS: &str = "epicgameslauncher";

#[derive(Clone, Default)]
struct Product {
    state: String,
    /// Bytes this download fetches ("prepared" line), 0 until then.
    total: f64,
    install: bool,
    prepared_at: i64,
    /// The attempt under way (Download.Started), so its own bytes aren't counted as earlier traffic.
    attempt: String,
    since: i64,
}

#[derive(Clone, Copy)]
struct Io {
    t: i64,
    pid: u64,
    other: f64,
}

#[derive(Clone, Copy)]
struct Live {
    done: f64,
    other: f64,
    pid: u64,
    total: f64,
    /// Where it had got to the last time we looked.
    last: f64,
}

#[derive(Default)]
struct State {
    log: Option<PathBuf>,
    pos: u64,
    products: HashMap<String, Product>,
    /// attempt id -> (app key, bytes it fetched), from Paused / Ended events of this log.
    attempts: HashMap<String, (String, f64)>,
    io: Option<Io>,
    samples: Vec<Io>,
    speed: f64,
    live: HashMap<String, Live>,
    /// app key -> (status last announced, game id, name, install)
    notified: HashMap<String, (String, Value, Value, bool)>,
    last_sig: String,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(|| Mutex::new(State::default()));
static GEN: AtomicU64 = AtomicU64::new(0);
static STOPPED: AtomicBool = AtomicBool::new(false);

fn base() -> PathBuf {
    PathBuf::from(std::env::var("LOCALAPPDATA").unwrap_or_default()).join("com.epicgames.eglv2")
}

/// The new Epic Games Launcher has been used on this PC.
pub fn available() -> bool {
    base().join("logs").is_dir()
}

pub fn start(app: &AppHandle) {
    if !available() {
        return;
    }
    STOPPED.store(false, Ordering::SeqCst);
    let gen = GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            if GEN.load(Ordering::SeqCst) != gen || STOPPED.load(Ordering::SeqCst) {
                return;
            }
            let running = launcher_running(&app);
            let has_active = STATE.lock().unwrap().products.values().any(|p| status_of(&p.state).is_some());
            // Skip log directory scans when Epic Games Launcher isn't running and no download is tracked.
            if running || has_active {
                let _ = tauri::async_runtime::spawn_blocking(read_log).await;
            }
            let busy = running && STATE.lock().unwrap().products.values().any(|p| matches!(status_of(&p.state), Some("downloading" | "installing" | "queued")));
            if busy {
                sample_io(&app).await;
            } else {
                let mut s = STATE.lock().unwrap();
                s.samples.clear();
                s.speed = 0.0;
            }
            if running || has_active {
                announce(&app);
                publish(&app);
            }
            let wait_ms = if busy {
                BUSY_POLL
            } else if crate::games::asleep(&app) {
                30_000
            } else {
                IDLE_POLL
            };
            tokio::time::sleep(Duration::from_millis(wait_ms)).await;
        }
    });
}

pub fn stop() {
    STOPPED.store(true, Ordering::SeqCst);
    GEN.fetch_add(1, Ordering::SeqCst);
}

/* ---------------------------------------------------------------- */
/* The log                                                           */
/* ---------------------------------------------------------------- */

fn newest_log() -> Option<PathBuf> {
    fs::read_dir(base().join("logs"))
        .ok()?
        .flatten()
        .filter(|e| {
            let n = e.file_name().to_string_lossy().to_lowercase();
            n.starts_with("epicgameslauncher") && n.ends_with(".log")
        })
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .max_by_key(|(m, _)| *m)
        .map(|(_, p)| p)
}

/// Reads what the launcher wrote since the last look (a new log: its last FIRST_READ bytes),
/// streaming lines with a 64 KB BufReader outside the STATE mutex to avoid large memory spikes.
fn read_log() {
    use std::io::BufRead;
    let Some(file) = newest_log() else { return };
    let len = fs::metadata(&file).map(|m| m.len()).unwrap_or(0);
    let (reset, start_pos) = {
        let s = STATE.lock().unwrap();
        let reset = s.log.as_ref() != Some(&file) || len < s.pos;
        let pos = if reset { len.saturating_sub(FIRST_READ) } else { s.pos };
        (reset, pos)
    };
    if !reset && len <= start_pos {
        return;
    }
    let from = if len.saturating_sub(start_pos) > FIRST_READ { len - FIRST_READ } else { start_pos };
    let Ok(mut f) = fs::File::open(&file) else { return };
    if f.seek(SeekFrom::Start(from)).is_err() {
        return;
    }
    let mut reader = std::io::BufReader::with_capacity(64 * 1024, f.take(len - from));
    let mut lines: Vec<String> = Vec::new();
    let mut raw = Vec::new();
    let mut consumed = 0u64;
    let mut first_line = from > 0 && (reset || from > start_pos);
    loop {
        raw.clear();
        let Ok(n) = reader.read_until(b'\n', &mut raw) else { break };
        if n == 0 || !raw.ends_with(b"\n") {
            break; // partial trailing line stays for next read
        }
        consumed += n as u64;
        if first_line {
            first_line = false;
            continue;
        }
        let line = String::from_utf8_lossy(&raw);
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.contains("category=Library.ProductStateChanged")
            || trimmed.contains("category=Download.InstallPrepared")
            || trimmed.contains("category=Download.UpdatePrepared")
            || trimmed.contains("category=Download.Started")
            || trimmed.contains("category=Download.Paused")
            || trimmed.contains("category=Download.Ended")
        {
            lines.push(trimmed.to_string());
        }
    }
    let mut s = STATE.lock().unwrap();
    if reset {
        s.log = Some(file);
        s.pos = from + consumed;
        s.products.clear();
        s.attempts.clear();
        s.live.clear();
    } else if consumed > 0 {
        s.pos = from + consumed;
    }
    for line in &lines {
        parse_line(&mut s, line);
    }
}

static FIELD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"\b([a-z_]+)=("[^"]*"|\S+)"#).unwrap());

fn fields(line: &str) -> HashMap<&str, &str> {
    FIELD
        .captures_iter(line)
        .filter_map(|c| {
            let k = c.get(1)?.as_str();
            let v = c.get(2)?.as_str();
            Some((k, v.strip_prefix('"').and_then(|v| v.strip_suffix('"')).unwrap_or(v)))
        })
        .collect()
}

/// "2026-12-05T20:19:51.676053Z" (UTC) -> ms since 1970.
fn utc_ms(s: &str) -> Option<i64> {
    let n = |a: usize, b: usize| s.get(a..b)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, se) = (n(0, 4)?, n(5, 7)?, n(8, 10)?, n(11, 13)?, n(14, 16)?, n(17, 19)?);
    let ms = if s.as_bytes().get(19) == Some(&b'.') { n(20, 23).unwrap_or(0) } else { 0 };
    // Days from 1970-01-01 (proleptic Gregorian).
    let (y2, m2) = if mo <= 2 { (y - 1, mo + 9) } else { (y, mo - 3) };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * m2 + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(((days * 24 + h) * 60 + mi) * 60_000 + se * 1000 + ms)
}

fn parse_line(s: &mut State, line: &str) {
    let interesting = line.contains("category=Library.ProductStateChanged")
        || line.contains("category=Download.InstallPrepared")
        || line.contains("category=Download.UpdatePrepared")
        || line.contains("category=Download.Started")
        || line.contains("category=Download.Paused")
        || line.contains("category=Download.Ended");
    if !interesting {
        return;
    }
    let at = utc_ms(line).unwrap_or_else(now_ms);
    let f = fields(line);
    if line.contains("category=Library.ProductStateChanged") {
        let (Some(key), Some(state)) = (f.get("app_id"), f.get("new_state")) else { return };
        let p = s.products.entry(key.to_string()).or_default();
        if status_of(&p.state).is_none() {
            // Something new starts: forget the last download's numbers.
            *p = Product { since: at, ..Default::default() };
        }
        p.state = state.to_string();
        if status_of(state).is_none() {
            p.total = 0.0;
            p.attempt.clear();
        }
    } else if line.contains("category=Download.InstallPrepared") || line.contains("category=Download.UpdatePrepared") {
        let Some(key) = f.get("app_id") else { return };
        let p = s.products.entry(key.to_string()).or_default();
        p.total = f.get("bytes").and_then(|b| b.parse().ok()).unwrap_or(0.0);
        p.install = line.contains("category=Download.InstallPrepared");
        p.prepared_at = at;
        s.live.remove(*key);
    } else {
        let (Some(ns), Some(item), Some(name), Some(attempt)) = (f.get("namespace_id"), f.get("item_id"), f.get("app_name"), f.get("attempt_id")) else { return };
        let key = format!("{ns}:{item}:{name}");
        if line.contains("category=Download.Started") {
            s.products.entry(key).or_default().attempt = attempt.to_string();
        } else {
            let bytes: f64 = f.get("bytes_transferred").and_then(|b| b.parse().ok()).unwrap_or(0.0);
            let slot = s.attempts.entry(attempt.to_string()).or_insert((key, 0.0));
            slot.1 = slot.1.max(bytes);
        }
    }
}

/// The launcher's product state -> our status (None: nothing to show).
fn status_of(state: &str) -> Option<&'static str> {
    match state {
        "Queued" | "WaitingForDiskSpace" => Some("queued"),
        "Installing" | "Updating" | "Downloading" => Some("downloading"),
        "Verifying" | "Repairing" | "Moving" => Some("installing"),
        "Paused" | "CanResumeInstall" | "CanResumeUpdate" => Some("paused"),
        _ => None,
    }
}

/* ---------------------------------------------------------------- */
/* Progress                                                          */
/* ---------------------------------------------------------------- */

fn launcher_running(app: &AppHandle) -> bool {
    launcher(app).monitor.program_running(PROCESS)
}

async fn sample_io(app: &AppHandle) {
    let sys = launcher(app).system.clone();
    if !sys.available() {
        return;
    }
    let Ok(list) = sys.request("procIo", json!({ "name": PROCESS }), 3000).await else { return };
    let Some(p) = list.as_array().and_then(|a| a.iter().max_by(|x, y| crate::util::num(&x["other"]).total_cmp(&crate::util::num(&y["other"])))) else { return };
    let now = Io { t: now_ms(), pid: crate::util::num(&p["pid"]) as u64, other: crate::util::num(&p["other"]) };
    let mut s = STATE.lock().unwrap();
    if s.io.is_some_and(|io| io.pid != now.pid) {
        // The launcher restarted: its counters started again from zero.
        s.samples.clear();
        s.live.clear();
    }
    s.samples.retain(|x| now.t - x.t <= 30000);
    s.samples.push(now);
    let recent: Vec<Io> = s.samples.iter().copied().filter(|x| now.t - x.t <= 4000).collect();
    if let Some(first) = recent.first() {
        if now.t - first.t >= 900 {
            s.speed = ((now.other - first.other) / ((now.t - first.t) as f64 / 1000.0)).max(0.0);
        }
    }
    s.io = Some(now);
}

/// The launcher's traffic counter when a download was prepared: from the
/// samples taken around then, or (it started before we looked) everything
/// but what the session's other downloads fetched.
fn anchor(s: &State, key: &str, p: &Product, io: Io) -> Live {
    let before = s.samples.iter().filter(|x| x.pid == io.pid && x.t <= p.prepared_at).next_back();
    let after = s.samples.iter().find(|x| x.pid == io.pid && x.t >= p.prepared_at);
    if let (Some(a), Some(b)) = (before, after) {
        if b.t - a.t <= 10000 {
            let k = if b.t > a.t { (p.prepared_at - a.t) as f64 / (b.t - a.t) as f64 } else { 0.0 };
            return Live { done: 0.0, other: a.other + (b.other - a.other) * k, pid: io.pid, total: p.total, last: 0.0 };
        }
    }
    let others: f64 = s.attempts.iter().filter(|(id, (k, _))| **id != p.attempt || k != key).map(|(_, (_, b))| *b).sum();
    let done = (io.other - others).clamp(0.0, p.total * 0.98);
    Live { done, other: io.other, pid: io.pid, total: p.total, last: done }
}

/// Epic games being installed or updated, shaped like steamdownloads' items.
pub fn items(app: &AppHandle) -> Vec<Value> {
    if !available() || !STATE.lock().unwrap().products.values().any(|p| status_of(&p.state).is_some()) {
        return Vec::new();
    }
    // Look up only the lightweight fields of matching Epic games without cloning all of library.json.
    let epic_games: HashMap<String, (String, bool)> = library::with_games(app, |games| {
        games
            .iter()
            .filter(|g| g["source"] == "epic")
            .filter_map(|g| Some((g["id"].as_str()?.to_string(), (g["name"].as_str().unwrap_or("").to_string(), g["installed"] != false))))
            .collect()
    });
    let running = launcher_running(app);
    let mut s = STATE.lock().unwrap();
    let mut out = Vec::new();
    let mut taken = false; // the traffic goes to one download (the launcher fetches one at a time)
    let mut keys: Vec<String> = s.products.keys().cloned().collect();
    keys.sort_by_key(|k| std::cmp::Reverse(s.products[k].prepared_at));
    for key in keys {
        let p = s.products[&key].clone();
        let Some(mut status) = status_of(&p.state) else {
            s.live.remove(&key);
            continue;
        };
        let app_name = key.rsplit(':').next().unwrap_or("");
        let id = format!("epic-{app_name}");
        // Add-ons and other parts of a game have no tile of their own.
        let Some((game_name, game_installed)) = epic_games.get(&id) else { continue };
        if !running && status != "paused" {
            status = "paused"; // the launcher closed in the middle: it picks up again when it starts
        }
        let mut done = 0.0;
        let mut bps = 0.0;
        let mut phase = "";
        if status == "downloading" && p.total == 0.0 {
            phase = "preparing";
        }
        if status == "downloading" && p.total > 0.0 && !taken {
            if let Some(io) = s.io.filter(|io| now_ms() - io.t < 10000) {
                if !s.live.get(&key).is_some_and(|l| l.pid == io.pid && l.total == p.total) {
                    let lv = anchor(&s, &key, &p, io);
                    s.live.insert(key.clone(), lv);
                }
                let lv = s.live[&key];
                taken = true;
                done = (lv.done + io.other - lv.other).max(0.0);
                bps = s.speed;
                if done >= p.total {
                    // Everything is in: the launcher puts the files together.
                    status = "installing";
                    phase = "committing";
                    bps = 0.0;
                }
                done = done.min(p.total);
                if let Some(l) = s.live.get_mut(&key) {
                    l.last = done;
                }
            }
        } else if let Some(lv) = s.live.get(&key).filter(|l| l.total == p.total) {
            // Paused or queued again: where it got to.
            done = lv.last.min(p.total);
        }
        let install = p.install || !*game_installed;
        out.push(json!({
            "appid": format!("epic:{app_name}"),
            "source": "epic",
            "gameId": id,
            "name": game_name,
            "status": status,
            "phase": phase,
            "install": install,
            "total": p.total,
            "done": done,
            "stageTotal": 0,
            "staged": 0,
            "speed": crate::util::js_round(bps),
            "eta": if bps > 0.0 && p.total > done { json!(crate::util::js_round((p.total - done) / bps)) } else { Value::Null },
            "error": "",
            "scheduled": 0,
            "launcherRunning": running,
            "since": if p.prepared_at != 0 { p.prepared_at } else { p.since },
        }));
    }
    out
}

/* ---------------------------------------------------------------- */
/* Telling the interface                                             */
/* ---------------------------------------------------------------- */

fn publish(app: &AppHandle) {
    let list = items(app);
    let busy = list.iter().any(|i| matches!(i["status"].as_str(), Some("downloading" | "installing")));
    let sig = Value::Array(
        list.iter()
            .map(|i| {
                let done = crate::util::num(&i["done"]);
                json!([i["appid"], i["status"], i["phase"], i["total"], i["launcherRunning"], if busy { json!(crate::util::js_round(done / 1e5)) } else { i["done"].clone() }])
            })
            .collect(),
    )
    .to_string();
    {
        let mut s = STATE.lock().unwrap();
        if sig == s.last_sig {
            return;
        }
        s.last_sig = sig;
    }
    send(app, "downloads:state", crate::steamdownloads::public_state(app));
}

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

fn notify(app: &AppHandle, n: Value) {
    let mut out = json!({ "icon": "download", "kind": "downloads" });
    if let (Value::Object(o), Value::Object(m)) = (&mut out, n) {
        o.extend(m);
    }
    send(app, "notify", out);
}

/// "Downloading" when one starts, "Download complete" / "Update complete" when the launcher says it can be played.
fn announce(app: &AppHandle) {
    let list = items(app);
    let gone: Vec<(String, (String, Value, Value, bool))> = {
        let s = STATE.lock().unwrap();
        s.notified.iter().filter(|(k, _)| !list.iter().any(|i| i["appid"] == k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect()
    };
    for (appid, (was, game_id, name, install)) in gone {
        let finished = {
            let mut s = STATE.lock().unwrap();
            s.notified.remove(&appid);
            let app_name = appid.trim_start_matches("epic:");
            s.products.iter().any(|(k, p)| k.rsplit(':').next() == Some(app_name) && (p.state == "CanLaunch" || p.state == "Running"))
        };
        if finished && was != "available" {
            notify(app, json!({ "completedDownload": appid, "title": if install { "Download complete" } else { "Update complete" }, "body": name, "gameId": game_id }));
            if install {
                // A game finished installing: the library picks it up as installed.
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    library::scan(&app, true).await;
                });
            }
        }
    }
    for it in &list {
        let appid = crate::util::js_str(&it["appid"]);
        let status = crate::util::js_str(&it["status"]);
        let install = it["install"] == true;
        let was = {
            let mut s = STATE.lock().unwrap();
            let was = s.notified.get(&appid).map(|v| v.0.clone());
            if was.as_deref() == Some(status.as_str()) {
                continue;
            }
            s.notified.insert(appid.clone(), (status.clone(), it["gameId"].clone(), it["name"].clone(), install));
            was
        };
        let busy = |s: &str| s == "downloading" || s == "installing";
        if busy(&status) && !was.as_deref().is_some_and(busy) && was.as_deref() != Some("paused") {
            let name = crate::util::js_str(&it["name"]);
            let total = crate::util::num(&it["total"]);
            let body = if total != 0.0 { format!("{name} · {}", fmt_bytes(total)) } else { name };
            notify(app, json!({ "title": if install { "Downloading" } else { "Downloading update" }, "body": body, "gameId": it["gameId"], "silent": was.is_none() }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_utc_times() {
        assert_eq!(utc_ms("2026-12-05T20:19:51.676053Z  INFO"), Some(1796501991676));
        assert_eq!(utc_ms("1970-01-01T00:00:00Z"), Some(0));
    }

    #[test]
    fn follows_a_download() {
        let mut s = State::default();
        let lines = [
            "2026-12-05T20:19:29.548327Z  INFO x: ProductState transition old_state=Some(CanLaunch) new_state=Queued category=Library.ProductStateChanged app_id=fn:4fe7:Fortnite",
            "2026-12-05T20:19:51.295133Z  INFO x: ProductState transition old_state=Some(Queued) new_state=Updating category=Library.ProductStateChanged app_id=fn:4fe7:Fortnite",
            r#"2026-12-05T20:19:51.628955Z EVENT x: event Download.Started category=Download.Started app_name="Fortnite" attempt_id="a1" automatic=true item_id="4fe7" namespace_id="fn""#,
            "2026-12-05T20:19:51.676053Z  INFO x: Update prepared, requesting the first chunk category=Download.UpdatePrepared app_id=fn:4fe7:Fortnite duration_ms=22115 chunk_count=20752 bytes=19622220797",
        ];
        for l in lines {
            parse_line(&mut s, l);
        }
        let p = &s.products["fn:4fe7:Fortnite"];
        assert_eq!(p.state, "Updating");
        assert_eq!(p.total, 19622220797.0);
        assert_eq!(p.attempt, "a1");
        assert!(!p.install);
        parse_line(&mut s, r#"2026-12-05T20:30:17.664597Z EVENT x: event Download.Ended category=Download.Ended app_name="Fortnite" attempt_id="a1" bytes_transferred=19622220797 item_id="4fe7" namespace_id="fn" outcome="completed""#);
        parse_line(&mut s, "2026-12-05T20:30:17.663377Z  INFO x: ProductState transition old_state=Some(Updating) new_state=CanLaunch category=Library.ProductStateChanged app_id=fn:4fe7:Fortnite");
        assert_eq!(s.attempts["a1"].1, 19622220797.0);
        assert_eq!(s.products["fn:4fe7:Fortnite"].state, "CanLaunch");
        assert!(status_of("CanLaunch").is_none());
    }
}
