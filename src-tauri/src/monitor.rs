//! Detects which library game is running, however it was started (launcher,
//! Steam, Epic, a desktop shortcut…) (port of main/gamemonitor.js). Works from
//! the system process list: process names first, then the full image path of
//! the few candidates, both read through the helper without opening a handle
//! to any game process.
//!
//! Several library entries can share one executable (e.g. Switch games that
//! all start the same emulator). A process is only ever counted for ONE game,
//! chosen by: the game the launcher just started, then the window title (the
//! emulator shows the game name), then the most recently played candidate.

use crate::util::NoWindow;
use crate::scanner::EXE_SKIP;
use crate::system::SystemBridge;
use crate::util::{dirname, normalize, now_ms, stem};
use crate::{library, Launcher};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Manager};

const TICK_MS: u64 = 3000;
// Matched against folder names and program files only (.exe/.dll/.sys), never
// art or data files - a skin called "Vanguard" is not Riot Vanguard.
static ANTI_CHEAT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)easy.?anti.?cheat|battl.?eye|^beservice|anti.?cheat|xigncode|nprotect|gameguard|punkbuster|pnkbstr|^equ8|faceit|mhyprot|acebase|sguard|^vgk|riot.?vanguard").unwrap()
});
static SKIP_DIRS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(redist|_commonredist|directx|__installer|support|\.git)$").unwrap());

fn anti_cheat_name(name: &str, is_dir: bool) -> bool {
    let program = matches!(crate::util::extname(name).as_str(), ".exe" | ".dll" | ".sys");
    (is_dir || program) && ANTI_CHEAT.is_match(name)
}

fn norm_words(s: &str) -> String {
    let lower = s.to_lowercase().replace(['™', '®', '©'], "");
    let cleaned: String = lower.chars().map(|c| if c.is_ascii_lowercase() || c.is_ascii_digit() { c } else { ' ' }).collect();
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// How well a window title matches a game name (0..1).
pub fn title_score(title: &str, name: &str) -> f64 {
    let t = format!(" {} ", norm_words(title));
    let normalized = norm_words(name);
    let words: Vec<&str> = normalized.split(' ').filter(|w| w.len() > 1 || w.chars().any(|c| c.is_ascii_digit())).collect();
    if words.is_empty() {
        return 0.0;
    }
    if t.contains(&format!(" {} ", words.join(" "))) {
        return 1.0;
    }
    let hit = words.iter().filter(|w| t.contains(&format!(" {w} "))).count();
    hit as f64 / words.len() as f64
}

#[derive(Clone)]
struct Entry {
    /// In folder order, files before sub-folders (as the JS Set): the first
    /// one running is the one followed, so the game's own program comes
    /// before helpers that run beside it (CRS\crs-handler.exe, a crash
    /// reporter, was followed instead of the game now and then).
    names: Vec<String>,
    dir: Option<String>,
    alt: Vec<String>,
    exe: Option<String>,
    sig: String,
    anti_cheat: bool,
}

#[derive(Clone, Copy)]
pub struct Running {
    pub pid: u32,
    pub since: i64,
}

struct State {
    index: HashMap<String, Entry>,
    index_order: Vec<String>,
    index_ver: u64,
    pid_paths: HashMap<u32, String>,
    pid_seen: HashMap<u32, i64>,
    running: Vec<(String, Running)>,
    active: Option<u32>,
    // Last real foreground HWND per session, including owned game windows.
    windows: HashMap<u32, isize>,
    launches: HashMap<String, i64>,
    /// Every process name from the last tick (for others asking whether a program runs: Steam downloads).
    proc_names: HashSet<String>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            index: HashMap::new(),
            index_order: Vec::new(),
            index_ver: u64::MAX,
            pid_paths: HashMap::new(),
            pid_seen: HashMap::new(),
            running: Vec::new(),
            active: None,
            windows: HashMap::new(),
            launches: HashMap::new(),
            proc_names: HashSet::new(),
        }
    }
}

type OnChange = Box<dyn Fn(&AppHandle, Value) + Send + Sync>;
type OnEnded = Box<dyn Fn(&AppHandle, &str, i64) + Send + Sync>;

/// Callbacks into main: running list changed / a game ended (id, minutes).
pub struct Hooks {
    pub on_change: OnChange,
    pub on_ended: OnEnded,
}

pub struct GameMonitor {
    state: Mutex<State>,
    ticking: tokio::sync::Mutex<()>,
    hooks: Hooks,
}

/// Exe names in a game folder (files before sub-folders) + anti-cheat check.
fn scan_dir(dir: &str) -> (Vec<String>, bool) {
    let mut names: Vec<String> = Vec::new();
    let mut anti_cheat = false;
    let mut budget: i64 = 6000;
    let mut queue = VecDeque::from([(dir.to_string(), 0u32)]);
    while let Some((d, depth)) = queue.pop_front() {
        if budget <= 0 {
            break;
        }
        let Ok(rd) = fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            budget -= 1;
            if budget < 0 {
                break;
            }
            let Ok(name) = e.file_name().into_string() else { continue };
            let Ok(ft) = e.file_type() else { continue };
            if anti_cheat_name(&name, ft.is_dir()) {
                anti_cheat = true;
            }
            if ft.is_file() && name.to_lowercase().ends_with(".exe") && !EXE_SKIP.is_match(&name) {
                let n = name[..name.len() - 4].to_lowercase();
                if !names.contains(&n) {
                    names.push(n);
                }
            } else if ft.is_dir() && depth < 4 && !SKIP_DIRS.is_match(&name) {
                queue.push_back((crate::util::join(&[&d, &name]), depth + 1));
            }
        }
    }
    // Anti-cheat often lives next to the binaries folder: also peek at parents.
    let mut p = dir.to_string();
    for _ in 0..3 {
        if anti_cheat {
            break;
        }
        let up = dirname(&p);
        if up == p {
            break;
        }
        p = up;
        if let Ok(rd) = fs::read_dir(&p) {
            if rd.flatten().any(|e| e.file_name().into_string().is_ok_and(|n| anti_cheat_name(&n, e.file_type().is_ok_and(|t| t.is_dir())))) {
                anti_cheat = true;
            }
        }
    }
    (names, anti_cheat)
}

fn with_sep(p: &str) -> String {
    let n = normalize(p).to_lowercase();
    if n.ends_with('\\') {
        n
    } else {
        n + "\\"
    }
}

fn index_for(g: &Value, cached: Option<&Entry>) -> Entry {
    let launch = &g["launch"];
    let exe = g["exe"]
        .as_str()
        .filter(|e| !e.is_empty())
        .map(str::to_string)
        .or_else(|| (launch["type"] == "exe").then(|| launch["target"].as_str().unwrap_or("").to_string()).filter(|e| !e.is_empty()));
    // Shortcut games: the exe's folder is the install folder (catches games
    // that start through a small launcher exe in the same folder).
    let dir = g["installDir"].as_str().filter(|d| !d.is_empty()).map(str::to_string).or_else(|| exe.as_deref().map(dirname));
    let alt: Vec<String> = g["altDirs"].as_array().map(|a| a.iter().filter_map(|d| d.as_str()).map(with_sep).collect()).unwrap_or_default();
    let sig = format!("{}|{}|{}", exe.as_deref().unwrap_or("null"), dir.as_deref().unwrap_or("null"), alt.join("|"));
    if let Some(c) = cached.filter(|c| c.sig == sig) {
        return c.clone();
    }
    let (mut names, anti_cheat) = match &dir {
        Some(d) => scan_dir(d),
        None => (Vec::new(), true),
    };
    if let Some(e) = exe.as_deref().filter(|e| e.to_lowercase().ends_with(".exe")) {
        let n = stem(e).to_lowercase();
        if !names.contains(&n) {
            names.push(n);
        }
    }
    Entry {
        names,
        dir: dir.as_deref().map(with_sep),
        alt,
        exe: exe.as_deref().map(|e| normalize(e).to_lowercase()),
        sig,
        anti_cheat,
    }
}

fn matches(entry: &Entry, image: &str) -> bool {
    if image.is_empty() {
        return false;
    }
    entry.exe.as_deref() == Some(image) || entry.dir.as_deref().is_some_and(|d| image.starts_with(d)) || entry.alt.iter().any(|d| image.starts_with(d.as_str()))
}

// A bootstrapper can stay alive for the entire game (Longshot.exe, for
// example). Follow the window owner only if it descends from a process
// we're already tracking and is a game executable from that same install.
fn handoff_target(st: &State, pid: u32, image: &str, procs: &[(u32, u32, String)]) -> Option<usize> {
    if pid == 0 || st.running.iter().any(|(_, r)| r.pid == pid) {
        return None;
    }
    let name = stem(image);
    let mut child = pid;
    // Bound the walk even for a stale or cyclic parent chain after PID reuse.
    for _ in 0..16 {
        let parent = procs.iter().find(|p| p.0 == child)?.1;
        if parent == 0 || parent == pid {
            return None;
        }
        if let Some(i) = st.running.iter().position(|(_, r)| r.pid == parent) {
            let id = &st.running[i].0;
            let entry = st.index.get(id)?;
            if !entry.names.contains(&name) || !matches(entry, image) {
                return None;
            }
            if st.index.iter().any(|(other, e)| other != id && e.exe.as_deref() == Some(image)) {
                return None;
            }
            return Some(i);
        }
        child = parent;
    }
    None
}

/// Called with the actual game window at launch or just before Quick Access
/// takes focus. Keep the original session and play time across the handoff.
pub async fn follow_window(app: &AppHandle, hwnd: isize) -> bool {
    let pid = crate::winapi::window_pid(hwnd);
    let m = monitor(app);
    {
        let st = m.state.lock().unwrap();
        if pid == 0 || st.running.is_empty() || st.running.iter().any(|(_, r)| r.pid == pid) {
            return false;
        }
    }
    // A concurrent tick must not overwrite the new PID with its old snapshot.
    let Ok(_guard) = tokio::time::timeout(Duration::from_millis(250), m.ticking.lock()).await else { return false };
    let Ok(procs) = tauri::async_runtime::spawn_blocking(crate::winapi::processes).await else { return false };
    let Some((_, _, name)) = procs.iter().find(|p| p.0 == pid) else { return false };
    let name = stem(&name.to_lowercase());
    {
        let st = m.state.lock().unwrap();
        if !st.running.iter().any(|(id,_)| st.index.get(id).is_some_and(|e| e.names.contains(&name))) { return false; }
    }
    let Ok(image) = tokio::time::timeout(Duration::from_millis(350), path_of(app, pid)).await else { return false };
    if !crate::winapi::is_visible(hwnd) || crate::winapi::window_pid(hwnd) != pid {
        return false;
    }
    {
        let mut st = m.state.lock().unwrap();
        let Some(i) = handoff_target(&st, pid, &image, &procs) else { return false };
        let (id, running) = &mut st.running[i];
        crate::debug::note("gameWindow", json!({ "game": id, "from": running.pid, "pid": pid }));
        running.pid = pid;
        st.windows.insert(pid, hwnd);
        st.active = Some(pid);
    }
    (m.hooks.on_change)(app, m.list());
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn game_window_handoff() {
        let mut st = State::default();
        let child = r"c:\games\version\builds\default\longshot-game.exe";
        st.index.insert("oot".into(), Entry {
            names: vec!["longshot".into(), "longshot-game".into()],
            dir: Some("c:\\games\\version\\".into()),
            exe: Some(r"c:\games\version\longshot.exe".into()),
            alt: vec![], sig: String::new(), anti_cheat: false,
        });
        st.running.push(("oot".into(), Running { pid: 10, since: 123 }));
        let procs = [(10, 1, "Longshot.exe".into()), (11, 10, "builder.exe".into()), (12, 11, "longshot-game.exe".into())];
        assert_eq!(handoff_target(&st, 12, child, &procs), Some(0));
        assert_eq!(handoff_target(&st, 11, r"c:\games\version\builder.exe", &procs), None);
        assert_eq!(handoff_target(&st, 12, r"c:\games\other\longshot-game.exe", &procs), None);
        assert_eq!(handoff_target(&st, 12, child, &[(12, 99, "longshot-game.exe".into())]), None);
        let mut other = st.index["oot"].clone();
        other.exe = Some(child.into());
        st.index.insert("other".into(), other);
        assert_eq!(handoff_target(&st, 12, child, &procs), None);
        st.index.remove("other");
        st.running.push(("other".into(), Running { pid: 12, since: 456 }));
        assert_eq!(handoff_target(&st, 12, child, &procs), None);
    }
}

impl GameMonitor {
    pub fn new(hooks: Hooks) -> Self {
        Self { state: Mutex::new(State::default()), ticking: tokio::sync::Mutex::new(()), hooks }
    }

    pub fn start(app: &AppHandle) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            loop {
                tick(&app).await;
                tokio::time::sleep(Duration::from_millis(TICK_MS)).await;
            }
        });
    }

    pub fn is_empty(&self) -> bool {
        self.state.lock().unwrap().running.is_empty()
    }

    /// Is a program with this name (lower case, no .exe) running? From the last tick.
    pub fn program_running(&self, name: &str) -> bool {
        self.state.lock().unwrap().proc_names.contains(name)
    }

    pub fn list(&self) -> Value {
        let st = self.state.lock().unwrap();
        Value::Array(st.running.iter().map(|(id, r)| json!({ "id": id, "pid": r.pid, "since": r.since, "active": st.active == Some(r.pid) })).collect())
    }

    pub fn get(&self, id: &str) -> Option<Running> {
        self.state.lock().unwrap().running.iter().find(|(i, _)| i == id).map(|(_, r)| *r)
    }

    pub fn remember_window(&self, app: &AppHandle, hwnd: isize) {
        let pid = crate::winapi::window_pid(hwnd);
        if pid == 0 || !crate::winapi::is_visible(hwnd) || crate::winapi::is_iconic(hwnd) { return; }
        {
            let mut st = self.state.lock().unwrap();
            if !st.running.iter().any(|(_, r)| r.pid == pid) { return; }
            st.windows.insert(pid, hwnd);
        }
        self.activate(app, pid);
    }

    pub fn last_window(&self, pid: u32) -> Option<isize> {
        let hwnd = *self.state.lock().unwrap().windows.get(&pid)?;
        (crate::winapi::is_visible(hwnd) && crate::winapi::window_pid(hwnd) == pid).then_some(hwnd)
    }

    /// Prefer the game actually used, including switching back to an older game.
    pub fn activate(&self, app: &AppHandle, pid: u32) {
        {
            let mut st = self.state.lock().unwrap();
            if st.active == Some(pid) || !st.running.iter().any(|(_, r)| r.pid == pid) { return; }
            st.active = Some(pid);
        }
        (self.hooks.on_change)(app, self.list());
    }

    pub fn current(&self) -> Option<(String, Running)> {
        let st = self.state.lock().unwrap();
        st.running.iter().max_by_key(|(_, r)| (st.active == Some(r.pid), r.since)).cloned()
    }

    /// The launcher is starting this game: it wins any "which game is it?" question.
    pub fn note_launch(&self, id: &str) {
        self.state.lock().unwrap().launches.insert(id.to_string(), now_ms());
    }

    pub fn running_or_starting(&self, id: &str) -> bool {
        let state = self.state.lock().unwrap();
        state.running.iter().any(|(game, _)| game == id) || state.launches.get(id).is_some_and(|start| now_ms() - start < 180_000)
    }

    pub fn forget_launch(&self, id: &str) {
        self.state.lock().unwrap().launches.remove(id);
    }

    /// Unknown games count as having anti-cheat (never paused).
    pub fn has_anti_cheat(&self, id: &str) -> bool {
        self.state.lock().unwrap().index.get(id).is_none_or(|e| e.anti_cheat)
    }
}

fn monitor(app: &AppHandle) -> &GameMonitor {
    &app.state::<Launcher>().inner().monitor
}

fn system(app: &AppHandle) -> Arc<SystemBridge> {
    app.state::<Launcher>().system.clone()
}

/// Make the next tick come sooner (e.g. right after a launch).
pub fn poke(app: &AppHandle, delay_ms: u64) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        tick(&app).await;
    });
}

async fn path_of(app: &AppHandle, pid: u32) -> String {
    if let Some(p) = monitor(app).state.lock().unwrap().pid_paths.get(&pid) {
        return p.clone();
    }
    let p = system(app).request("procPath", json!({ "pid": pid }), 4000).await.ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default();
    let p = if p.is_empty() { String::new() } else { normalize(&p).to_lowercase() };
    monitor(app).state.lock().unwrap().pid_paths.insert(pid, p.clone());
    p
}

/// Pick one game for a process that several library entries could be.
async fn resolve(app: &AppHandle, pid: u32, ids: &[String]) -> Option<String> {
    if ids.len() == 1 {
        return Some(ids[0].clone());
    }
    let (first_seen, launches) = {
        let st = monitor(app).state.lock().unwrap();
        (st.pid_seen.get(&pid).copied().unwrap_or_else(now_ms), st.launches.clone())
    };
    // 1. Started from the launcher shortly before the process appeared.
    let mut best: Option<&String> = None;
    for id in ids {
        if let Some(&t) = launches.get(id) {
            if t >= first_seen - 120_000 && best.is_none_or(|b| t > launches[b]) {
                best = Some(id);
            }
        }
    }
    if let Some(b) = best {
        return Some(b.clone());
    }
    // 2. The window title names the game (emulators do this).
    let titles: Vec<String> = system(app)
        .request("windowTitles", json!({ "pid": pid }), 3000)
        .await
        .ok()
        .and_then(|v| v.as_array().map(|a| a.iter().filter_map(|t| t.as_str().map(str::to_string)).collect()))
        .unwrap_or_default();
    let mut top: Option<String> = None;
    let mut top_score = 0.0;
    for id in ids {
        let Some(g) = library::find(app, id) else { continue };
        let name = g["name"].as_str().unwrap_or("");
        let score = titles.iter().map(|t| title_score(t, name)).fold(0.0, f64::max);
        if score > top_score {
            top_score = score;
            top = Some(id.clone());
        }
    }
    if top.is_some() && top_score >= 0.6 {
        return top;
    }
    // 3. Still ambiguous after a while: the most recently played candidate.
    if now_ms() - first_seen > 20_000 {
        let mut games: Vec<Value> = ids.iter().filter_map(|id| library::find(app, id)).collect();
        games.sort_by_key(|g| -g["lastPlayed"].as_i64().unwrap_or(0));
        return games.first().and_then(|g| g["id"].as_str().map(str::to_string));
    }
    None
}

fn is_game(g: &Value) -> bool {
    // Wallpaper Engine is Steam software. Keep its library entry launchable,
    // but never pause, close or attach a game session to the wallpaper.
    g["category"] != "media" && g["id"] != "steam-431960"
        && ![&g["steamAppId"], &g["launch"]["appid"]].iter()
            .any(|v| v.as_str() == Some("431960") || v.as_u64() == Some(431960))
}

#[test]
fn excludes_steam_wallpaper_utility() {
    assert!(!is_game(&json!({"id":"steam-431960"})));
    assert!(!is_game(&json!({"steamAppId":431960})));
    assert!(!is_game(&json!({"launch":{"appid":"431960"}})));
    assert!(is_game(&json!({"name":"Wallpaper", "steamAppId":"1234"})));
}

pub async fn tick(app: &AppHandle) {
    let Ok(_guard) = monitor(app).ticking.try_lock() else { return };
    tick_locked(app).await;
}

/// A tick that waits for one already under way instead of skipping, so the
/// list is current afterwards.
async fn tick_fresh(app: &AppHandle) {
    let _guard = monitor(app).ticking.lock().await;
    tick_locked(app).await;
}

async fn tick_locked(app: &AppHandle) {
    let m = monitor(app);
    let sys = system(app);
    if !sys.available() {
        return;
    }
    // Enumerate processes directly via Win32 ToolHelp (no handle to any game,
    // zero IPC / JSON overhead in syshelper every 3 seconds).
    let procs: Vec<(u32, String)> = tauri::async_runtime::spawn_blocking(|| {
        crate::winapi::processes()
            .into_iter()
            .map(|(pid, _, name)| {
                let lower = name.to_ascii_lowercase();
                let stem = lower.strip_suffix(".exe").unwrap_or(&lower).to_string();
                (pid, stem)
            })
            .collect()
    })
    .await
    .unwrap_or_default();
    if procs.is_empty() {
        return;
    }
    let mut by_name: HashMap<&str, Vec<u32>> = HashMap::with_capacity(procs.len());
    let mut alive: HashSet<u32> = HashSet::with_capacity(procs.len());
    for (pid, name) in &procs {
        alive.insert(*pid);
        by_name.entry(name.as_str()).or_default().push(*pid);
    }

    // Only rebuild the folder/exe index when the library has actually changed.
    let lib_ver = library::version(app);
    let need_reindex = m.state.lock().unwrap().index_ver != lib_ver;
    if need_reindex {
        let to_index: Vec<Value> = library::with_games(app, |list| list.iter().filter(|g| is_game(g)).cloned().collect());
        let cached_index = m.state.lock().unwrap().index.clone();
        let rebuilt = tauri::async_runtime::spawn_blocking(move || {
            to_index
                .iter()
                .map(|g| {
                    let id = g["id"].as_str().unwrap_or("").to_string();
                    let e = index_for(g, cached_index.get(&id));
                    (id, e)
                })
                .collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default();
        let mut st = m.state.lock().unwrap();
        let mut next_map = HashMap::with_capacity(rebuilt.len());
        let mut next_order = Vec::with_capacity(rebuilt.len());
        for (id, e) in rebuilt {
            next_order.push(id.clone());
            next_map.insert(id, e);
        }
        st.index = next_map;
        st.index_order = next_order;
        st.index_ver = lib_ver;
    }

    // Match running processes against the cached index in library order.
    let (mut found, mut taken, hits): (Vec<(String, Running)>, HashSet<u32>, Vec<(String, Entry, Vec<u32>)>) = {
        let mut st = m.state.lock().unwrap();
        st.pid_paths.retain(|p, _| alive.contains(p));
        st.pid_seen.retain(|p, _| alive.contains(p));
        st.proc_names = by_name.keys().map(|k| k.to_string()).collect();
        // Keep following games we already know (one process = one game).
        let found: Vec<(String, Running)> = st.running.iter().filter(|(id, r)| alive.contains(&r.pid) && st.index.contains_key(id)).cloned().collect();
        let taken: HashSet<u32> = found.iter().map(|(_, r)| r.pid).collect();
        let mut hits = Vec::new();
        for id in &st.index_order {
            if found.iter().any(|(f, _)| f == id) {
                continue;
            }
            let Some(entry) = st.index.get(id) else { continue };
            if entry.names.is_empty() {
                continue;
            }
            let mut pids = Vec::new();
            for name in &entry.names {
                if let Some(list) = by_name.get(name.as_str()) {
                    for &pid in list {
                        if !taken.contains(&pid) && !pids.contains(&pid) {
                            pids.push(pid);
                        }
                    }
                }
            }
            if !pids.is_empty() {
                hits.push((id.clone(), entry.clone(), pids));
            }
        }
        (found, taken, hits)
    };

    // Collect candidate games for each matching process (only touches path_of for actual hits).
    let mut candidates: Vec<(u32, Vec<String>)> = Vec::new();
    for (id, entry, pids) in &hits {
        for &pid in pids {
            if taken.contains(&pid) || !matches(entry, &path_of(app, pid).await) {
                continue;
            }
            m.state.lock().unwrap().pid_seen.entry(pid).or_insert_with(now_ms);
            match candidates.iter_mut().find(|(p, _)| *p == pid) {
                Some((_, ids)) if !ids.contains(id) => ids.push(id.clone()),
                Some(_) => {}
                None => candidates.push((pid, vec![id.clone()])),
            }
        }
    }
    for (pid, ids) in candidates {
        let open: Vec<String> = ids.into_iter().filter(|id| !found.iter().any(|(f, _)| f == id)).collect();
        if open.is_empty() || taken.contains(&pid) {
            continue;
        }
        let Some(id) = resolve(app, pid, &open).await else { continue };
        let since = m.state.lock().unwrap().pid_seen.get(&pid).copied().unwrap_or_else(now_ms);
        if crate::debug::on() {
            crate::debug::note("gameFound", json!({ "game": id, "pid": pid, "image": path_of(app, pid).await }));
        }
        found.push((id.clone(), Running { pid, since }));
        taken.insert(pid);
        m.state.lock().unwrap().launches.remove(&id);
    }

    let (ended, changed) = {
        let mut st = m.state.lock().unwrap();
        let ended: Vec<(String, i64)> = st
            .running
            .iter()
            .filter(|(id, _)| !found.iter().any(|(f, _)| f == id))
            .map(|(id, r)| (id.clone(), ((now_ms() - r.since) as f64 / 60000.0).round() as i64))
            .collect();
        let added = found.iter().any(|(id, _)| !st.running.iter().any(|(r, _)| r == id));
        let front = crate::winapi::window_pid(crate::winapi::foreground_hwnd());
        let next = found.iter().max_by_key(|(_, r)| (r.pid == front, !added && st.active == Some(r.pid), r.since))
            .map(|(_, r)| r.pid);
        let switched = st.active != next;
        st.active = next;
        st.windows.retain(|pid, _| found.iter().any(|(_, r)| r.pid == *pid));
        let hwnd = crate::winapi::foreground_hwnd();
        if next == Some(front) && crate::winapi::window_pid(hwnd) == front && crate::winapi::is_visible(hwnd) && !crate::winapi::is_iconic(hwnd) {
            st.windows.insert(front, hwnd);
        }
        st.running = found;
        (ended.clone(), !ended.is_empty() || added || switched)
    };
    for (id, minutes) in ended {
        (m.hooks.on_ended)(app, &id, minutes);
    }
    if changed {
        (m.hooks.on_change)(app, m.list());
    }
}

/// Close a running game: ask its windows to close, then end the process.
/// Checked afterwards: a game still running under another process (it was
/// followed through a helper of its folder, which had no window to close)
/// gets the same once more, for that process.
pub async fn close(app: &AppHandle, id: &str) -> bool {
    let Some(mut r) = monitor(app).get(id) else {
        crate::debug::note("close", json!({ "game": id, "running": false }));
        return false;
    };
    for round in 0..2 {
        close_pid(app, id, r.pid).await;
        tick_fresh(app).await;
        match monitor(app).get(id) {
            Some(next) if round == 0 && next.pid != r.pid => r = next,
            _ => break,
        }
    }
    true
}

async fn close_pid(app: &AppHandle, id: &str, pid: u32) {
    let sys = system(app);
    let t0 = std::time::Instant::now();
    let image = if crate::debug::on() { path_of(app, pid).await } else { String::new() };
    // A paused game can't react to the close request.
    let _ = sys.request("resume", json!({ "pid": pid }), 8000).await;
    let asked = sys.request("closeWindows", json!({ "pid": pid }), 8000).await.ok().and_then(|v| v.as_i64());
    let gone = || async move {
        tauri::async_runtime::spawn_blocking(move || !crate::winapi::processes().iter().any(|(p, _, _)| *p == pid))
            .await
            .unwrap_or(false)
    };
    let mut closed = false;
    for _ in 0..10 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        if gone().await {
            closed = true;
            break;
        }
    }
    let mut killed = Value::Null;
    if !closed && !gone().await {
        let p = pid.to_string();
        let out = tauri::async_runtime::spawn_blocking(move || {
            std::process::Command::new("taskkill").args(["/PID", &p, "/T", "/F"]).no_window().output()
        })
        .await;
        killed = match out {
            Ok(Ok(o)) => json!({ "code": o.status.code(), "err": String::from_utf8_lossy(&o.stderr).trim() }),
            _ => json!("not started"),
        };
    }
    crate::debug::note(
        "close",
        json!({ "game": id, "pid": pid, "image": image, "windows": asked, "closed": closed, "killed": killed, "ms": t0.elapsed().as_millis() as u64 }),
    );
}
