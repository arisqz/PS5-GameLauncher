//! The game library (port of main/library.js): scanning and merging, artwork
//! and metadata, and the per-game actions. Games are kept as JSON objects in
//! library.json exactly like the Electron version, so both read the same file.
//!
//! Locking: the library store is only locked for short reads and writes,
//! never across a network request or a file system scan.

use crate::util::{basename, exists, now_ms, send, truthy};
use crate::{emulators, launcher, metadata, scanner, sgdb};
#[cfg(windows)]
use crate::winapi;
use crate::thememusic;
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc, Mutex},
};
use tauri::AppHandle;
use tokio::sync::Semaphore;

const ART_KEYS: [&str; 6] = ["hero", "logo", "capsule", "banner", "grid", "icon"];

/// Library state that isn't saved (scan lock, store detection results).
#[derive(Default)]
pub struct LibState {
    scan: tokio::sync::Mutex<()>,
    rescan_pending: std::sync::atomic::AtomicBool,
    rescan_silent: std::sync::atomic::AtomicBool,
    last_scan: Mutex<Value>,
    publish_gen: std::sync::atomic::AtomicU64,
    /// Bumped whenever the games list changes (lets monitor.rs skip re-indexing).
    version: std::sync::atomic::AtomicU64,
    /// Game IDs currently being metadata-fetched (deduplicates concurrent refreshes).
    fetching: Mutex<HashSet<String>>,
    info: Mutex<Info>,
    /// Games known installed (for theme music of new games).
    known: Mutex<HashSet<String>>,
}

#[derive(Default, Clone)]
pub struct Info {
    pub steam: Option<Value>,
    pub epic: bool,
    pub xbox: bool,
    pub ubisoft: bool,
    pub gog: bool,
    /// platform -> what the emulator is (emulators::detect_switch) and its game count
    pub emulators: Map<String, Value>,
}

pub fn art_path(app: &AppHandle, id: &str) -> PathBuf {
    let safe: String = id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect();
    launcher(app).dirs.art.join(safe)
}

fn s<'a>(g: &'a Value, k: &str) -> &'a str {
    g.get(k).and_then(|v| v.as_str()).unwrap_or("")
}

fn t(v: Option<&Value>) -> bool {
    v.is_some_and(truthy)
}

/// Monotonic revision of the library games list.
pub fn version(app: &AppHandle) -> u64 {
    launcher(app).lib.version.load(Ordering::SeqCst)
}

pub(crate) fn bump_version(app: &AppHandle) {
    launcher(app).lib.version.fetch_add(1, Ordering::SeqCst);
}

/// Inspect the games slice under the lock without cloning the entire library.
pub fn with_games<R>(app: &AppHandle, f: impl FnOnce(&[Value]) -> R) -> R {
    let l = launcher(app);
    let lib = l.library.lock().unwrap();
    let slice = lib.data["games"].as_array().map(|a| a.as_slice()).unwrap_or(&[]);
    f(slice)
}

pub fn has_source(app: &AppHandle, source: &str) -> bool {
    with_games(app, |list| list.iter().any(|g| s(g, "source") == source))
}

/// A copy of every game.
pub fn games(app: &AppHandle) -> Vec<Value> {
    launcher(app).library.lock().unwrap().data["games"].as_array().cloned().unwrap_or_default()
}

pub fn games_value(app: &AppHandle) -> Value {
    launcher(app).library.lock().unwrap().data["games"].clone()
}

pub fn find(app: &AppHandle, id: &str) -> Option<Value> {
    let l = launcher(app);
    let lib = l.library.lock().unwrap();
    lib.data["games"].as_array()?.iter().find(|g| s(g, "id") == id).cloned()
}

pub fn excluded_count(app: &AppHandle) -> usize {
    launcher(app).library.lock().unwrap().data["excluded"].as_array().map_or(0, |a| a.len())
}

/// Change one game in place (under the lock). Returns the result of `f`.
pub fn with_game<R>(app: &AppHandle, id: &str, f: impl FnOnce(&mut Map<String, Value>) -> R) -> Option<R> {
    let l = launcher(app);
    let mut lib = l.library.lock().unwrap();
    let g = lib.data["games"].as_array_mut()?.iter_mut().find(|g| s(g, "id") == id)?;
    let out = g.as_object_mut().map(f);
    drop(lib);
    if out.is_some() {
        bump_version(app);
    }
    out
}

/* ---------------------------------------------------------------- */

/// Theme music for games that newly appear installed (a scan found them, a
/// download finished): Settings › Sound › Get Theme Music for New Games.
fn theme_game(g: &Value) -> bool {
    g["installed"] != false && g["category"] != "media"
}

pub fn init(app: &AppHandle) {
    let ids: HashSet<String> = games(app).iter().filter(|g| theme_game(g)).map(|g| s(g, "id").to_string()).collect();
    *launcher(app).lib.known.lock().unwrap() = ids;
}

fn on_library_changed(app: &AppHandle, list: &[Value]) {
    let fresh: Vec<Value> = {
        let l = launcher(app);
        let mut known = l.lib.known.lock().unwrap();
        let fresh: Vec<Value> = list.iter().filter(|g| theme_game(g) && !known.contains(s(g, "id"))).cloned().collect();
        for g in &fresh {
            known.insert(s(g, "id").to_string());
        }
        fresh
    };
    if fresh.is_empty() {
        return;
    }
    let st = launcher(app).settings.lock().unwrap().data.clone();
    if st["themeMusic"] == true && st["themeMusicNewGames"] != false && launcher(app).ytdlp.installed() {
        thememusic::fetch_new(app, fresh);
    }
}

/// library:changed, debounced like the Electron version (250 ms), or now.
pub fn publish(app: &AppHandle, now: bool) {
    let l = launcher(app);
    let gen = l.lib.publish_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let go = |app: &AppHandle| {
        let list = games_value(app);
        on_library_changed(app, list.as_array().map(|a| a.as_slice()).unwrap_or(&[]));
        crate::util::send_value(app, "library:changed", list);
    };
    if now {
        go(app);
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        metadata::sleep(250).await;
        if launcher(&app).lib.publish_gen.load(Ordering::SeqCst) == gen {
            go(&app);
        }
    });
}

fn save_now(app: &AppHandle) {
    let _ = launcher(app).library.lock().unwrap().save();
}

/// library.js save(): write soon and tell the windows (soon).
pub fn save(app: &AppHandle) {
    crate::store::save_soon(&launcher(app).library, 400);
    publish(app, false);
}

fn progress(app: &AppHandle, p: Value) {
    send(app, "scan:progress", p);
}

fn notify(app: &AppHandle, title: &str, body: &str, icon: &str) {
    send(app, "notify", json!({ "title": title, "body": body, "icon": icon }));
}

fn new_game(r: &Value) -> Value {
    let mut g = r.as_object().cloned().unwrap_or_default();
    for (k, v) in [
        ("addedAt", json!(now_ms())),
        ("lastPlayed", json!(0)),
        ("playtime", json!(0)),
        ("launchCount", json!(0)),
        ("favorite", json!(false)),
        ("hidden", json!(false)),
        ("category", json!("game")),
        ("art", json!({})),
        ("artVersion", json!(0)),
        ("meta", json!({})),
        ("screenshots", json!([])),
        ("metaStatus", json!("pending")),
    ] {
        g.insert(k.into(), v);
    }
    Value::Object(g)
}

fn delete_art(app: &AppHandle, id: &str) {
    let dir = art_path(app, id);
    tauri::async_runtime::spawn_blocking(move || {
        let _ = std::fs::remove_dir_all(dir);
    });
}

fn delete_art_batch(app: &AppHandle, ids: Vec<String>) {
    if ids.is_empty() {
        return;
    }
    let dirs: Vec<PathBuf> = ids.iter().map(|id| art_path(app, id)).collect();
    tauri::async_runtime::spawn_blocking(move || {
        for dir in dirs {
            let _ = std::fs::remove_dir_all(dir);
        }
    });
}

/* ---------------------------------------------------------------- */
/* Scanning                                                          */
/* ---------------------------------------------------------------- */

/// Scan every enabled store and folder, merge, then fetch missing artwork.
/// If a second call arrives while a scan is running, mark a rescan pending so
/// changes to settings/folders/exclusions are never dropped; the active scan
/// runs one follow-up pass before releasing the lock.
pub async fn scan(app: &AppHandle, silent: bool) -> Value {
    #[cfg(windows)]
    crate::debug::note("scan", serde_json::json!({ "silent": silent }));
    let l = launcher(app);
    let guard = match l.lib.scan.try_lock() {
        Ok(g) => g,
        Err(_) => {
            if !silent {
                l.lib.rescan_silent.store(false, Ordering::SeqCst);
            }
            l.lib.rescan_pending.store(true, Ordering::SeqCst);
            let _wait = l.lib.scan.lock().await;
            return l.lib.last_scan.lock().unwrap().clone();
        }
    };
    let mut cur_silent = silent;
    let mut result;
    loop {
        l.lib.rescan_pending.store(false, Ordering::SeqCst);
        l.lib.rescan_silent.store(true, Ordering::SeqCst);
        result = scan_inner(app, cur_silent).await;
        *l.lib.last_scan.lock().unwrap() = result.clone();
        if !l.lib.rescan_pending.swap(false, Ordering::SeqCst) {
            break;
        }
        cur_silent = l.lib.rescan_silent.load(Ordering::SeqCst);
    }
    drop(guard);
    result
}

async fn scan_inner(app: &AppHandle, silent: bool) -> Value {
    // Exclude moves during discovery and merge, never while waiting for artwork.
    #[cfg(windows)]
    let relocation = launcher(app).inner().storage.relocation.lock().await;
    let settings = launcher(app).settings.lock().unwrap().data.clone();
    progress(app, json!({ "active": true, "label": "Scanning for games…", "current": 0, "total": 0 }));

    let scan_steam = truthy(&settings["scanSteam"]);
    // Signed in to Epic here (legendary.rs): its games come in even with the Epic scan off.
    #[cfg(windows)]
    let scan_epic = truthy(&settings["scanEpic"]) || crate::legendary::account(app).is_some();
    #[cfg(windows)]
    let data_dir = launcher(app).dirs.data.clone();
    #[cfg(windows)]
    let (scan_xbox, scan_ubi, scan_gog) = (settings["scanXbox"] != false, settings["scanUbisoft"] != false, settings["scanGog"] != false);
    let owned = settings["steamOwned"] != false;
    #[cfg(windows)]
    let epic_owned = settings["epicOwned"] != false;
    let folders: Vec<String> = settings["folders"].as_array().map(|a| a.iter().filter_map(|f| f.as_str().map(str::to_string)).collect()).unwrap_or_default();

    #[cfg(target_os = "linux")]
    let sources = crate::linux::discovery::Sources::new(&settings, &launcher(app).dirs.data);
    let mut found = Vec::new();
    let mut steam_shortcuts = Vec::new();
    let mut info = launcher(app).lib.info.lock().unwrap().clone();
    if scan_steam {
        let linked = settings["profiles"].as_array().is_some_and(|rows| rows.iter().any(|p|p["steamId64"].is_string()));
        let st = scanner::scan_steam(owned, linked).await;
        info.steam = st.as_ref().map(|st| {
            json!({ "path": st.path, "persona": st.persona, "count": st.installed_count, "owned": st.games.len() - st.installed_count, "ownedError": st.owned_error })
        });
        if let Some(st) = st {
            found.extend(st.games);
            steam_shortcuts = st.shortcuts;
        }
    }
    let app2 = app.clone();
    let (more, epic, xbox, ubi, gog) = tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "linux")]
        let (mut found, epic, xbox, ubi, gog) = sources.scan();
        #[cfg(windows)]
        let (mut found, epic, xbox, ubi, gog) = {
            let mut found = Vec::new();
            let (mut epic, mut xbox, mut ubi, mut gog) = (None, None, None, None);
            if scan_epic {
                let r = scanner::scan_epic(epic_owned);
                epic = Some(r.is_some());
                found.extend(crate::legendary::scan(&data_dir, r.unwrap_or_default(), epic_owned));
            }
            if scan_xbox {
                let (ok, games) = scanner::scan_xbox();
                xbox = Some(ok && !games.is_empty());
                // With the Xbox sign-in (xboxlive.rs): also played games that aren't installed.
                found.extend(crate::xboxlive::scan(&data_dir, games));
            }
            if scan_ubi {
                let (ok, games) = scanner::scan_ubisoft();
                ubi = Some(ok);
                found.extend(games);
            }
            if scan_gog {
                let (ok, games) = scanner::scan_gog();
                gog = Some(ok);
                found.extend(games);
            }
            (found, epic, xbox, ubi, gog)
        };
        for folder in &folders {
            let name = basename(folder);
            progress(&app2, json!({ "active": true, "label": format!("Scanning {}…", if name.is_empty() { folder.as_str() } else { name.as_str() }), "current": 0, "total": 0 }));
            found.extend(scanner::scan_folder(folder));
        }
        (found, epic, xbox, ubi, gog)
    })
    .await
    .unwrap_or_default();
    found.extend(more);
    if let Some(e) = epic {
        info.epic = e;
    }
    if let Some(x) = xbox {
        info.xbox = x;
    }
    if let Some(u) = ubi {
        info.ubisoft = u;
    }
    if let Some(g) = gog {
        info.gog = g;
    }
    // Each console's emulator (Switch, Switch 2), with its own game folders.
    for platform in emulators::PLATFORMS {
        let sw = settings["emulators"][platform].clone();
        if !t(sw.get("exe")) {
            info.emulators.remove(platform);
            continue;
        }
        let label = if platform == "switch2" { "Scanning Nintendo Switch 2 games…" } else { "Scanning Nintendo Switch games…" };
        progress(app, json!({ "active": true, "label": label, "current": 0, "total": 0 }));
        match emulators::scan_switch(&sw, platform).await {
            Ok((einfo, games)) => {
                let v = match einfo {
                    Some(Value::Object(mut m)) => {
                        m.insert("count".into(), json!(games.len()));
                        Value::Object(m)
                    }
                    _ => Value::Null,
                };
                info.emulators.insert(platform.to_string(), v);
                found.extend(games);
            }
            Err(e) => eprintln!("[scan] {platform} failed {e}"),
        }
    }
    // The other emulators: PlayStation 1-4, GameCube / Wii, Wii U.
    for id in crate::emus::IDS {
        let conf = settings["emulators"][id].clone();
        if !t(conf.get("exe")) {
            info.emulators.remove(id);
            continue;
        }
        progress(app, json!({ "active": true, "label": format!("Scanning {} games…", crate::emus::name_of(id)), "current": 0, "total": 0 }));
        match crate::emus::scan(id, &conf).await {
            Ok((einfo, games)) => {
                let v = match einfo {
                    Some(Value::Object(mut m)) => {
                        m.insert("count".into(), json!(games.len()));
                        Value::Object(m)
                    }
                    _ => Value::Null,
                };
                info.emulators.insert(id.to_string(), v);
                found.extend(games);
            }
            Err(e) => eprintln!("[scan] {id} failed {e}"),
        }
    }
    *launcher(app).lib.info.lock().unwrap() = info;

    let added = merge(app, &settings, found, &steam_shortcuts);
    #[cfg(windows)]
    drop(relocation);
    save_now(app);
    publish(app, true);

    let pending: Vec<String> = games(app)
        .iter()
        .filter(|g| matches!(s(g, "metaStatus"), "pending" | "error") || needs_epic_desc(g))
        .map(|g| s(g, "id").to_string())
        .collect();
    if !pending.is_empty() {
        fetch_metadata(app, pending, ArtRefresh::Pending).await;
    }

    progress(app, json!({ "active": false }));
    let total = games(app).len();
    // Owned Steam games that aren't installed join quietly (the library shows them as downloadable).
    let fresh: Vec<&Value> = added.iter().filter(|g| g["installed"] != false).collect();
    if !silent || !fresh.is_empty() {
        if !fresh.is_empty() {
            let names: Vec<&str> = fresh.iter().take(3).map(|g| s(g, "name")).collect();
            let title = if fresh.len() == 1 { "New game added".to_string() } else { format!("{} new games added", fresh.len()) };
            notify(app, &title, &format!("{}{}", names.join(", "), if fresh.len() > 3 { "…" } else { "" }), "library");
        } else if !silent {
            notify(app, "Library is up to date", &format!("{total} games in your library"), "check");
        }
    }
    json!({ "added": added.len(), "total": total })
}

/// Merge scan results into the library. Returns the newly added games.
fn merge(app: &AppHandle, settings: &Value, found: Vec<Value>, steam_shortcuts: &[scanner::SteamShortcut]) -> Vec<Value> {
    let l = launcher(app);
    let mut lib = l.library.lock().unwrap();
    let excluded: HashSet<String> = lib.data["excluded"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
    let mut list: Vec<Value> = lib.data["games"].as_array().cloned().unwrap_or_default();
    for g in list.iter_mut().filter_map(|g| g.as_object_mut()) {
        for k in ["update", "updateRequested", "manifest", "steamRoot"] {
            g.remove(k);
        }
    }
    let steam_ids: HashSet<String> = found.iter().filter(|r| s(r, "source") == "steam").map(|r| crate::util::js_str(&r["steamAppId"])).collect();
    // Emulated games, by ROM: a shortcut that starts the emulator with one of
    // them gives way to the emulator's own entry (and hands over its history).
    let roms: HashMap<String, usize> = found.iter().enumerate().filter(|(_, r)| s(r, "source") == "emulator").map(|(i, r)| (crate::util::normalize(s(r, "path")).to_lowercase(), i)).collect();
    let rom_shortcut = |g: &Value| -> Option<usize> {
        if s(g, "source") == "emulator" {
            return None;
        }
        emulators::rom_of_launch(&g["launch"]).and_then(|r| roms.get(&r).copied())
    };
    let mut index: HashMap<String, usize> = list.iter().enumerate().map(|(i, g)| (s(g, "id").to_string(), i)).collect();
    let mut seen = HashSet::new();
    let mut added = Vec::new();

    // A standalone game moved outside the original scan folder retains its ID,
    // artwork and play history even if its new parent is also being scanned.
    let moved: HashSet<_> = list.iter().filter(|g| g["relocated"] == true).map(|g| s(g, "exe").to_lowercase()).collect();
    for (fi, r) in found.iter().enumerate() {
        if s(r, "source") == "folder" && !moved.is_empty() && moved.contains(&s(r, "exe").to_lowercase()) {
            continue;
        }
        let id = s(r, "id").to_string();
        if excluded.contains(&id) || seen.contains(&id) {
            continue;
        }
        if s(r, "source") == "folder" && t(r.get("steamAppId")) && steam_ids.contains(&crate::util::js_str(&r["steamAppId"])) {
            continue;
        }
        if rom_shortcut(r).is_some() {
            continue;
        }
        seen.insert(id.clone());
        if let Some(&i) = index.get(&id) {
            let Some(g) = list[i].as_object_mut() else { continue };
            let was_uninstalled = g.get("installed") == Some(&Value::Bool(false));
            let own_args = (t(g.get("argsEdited")) && g.get("launch").is_some_and(|l| l["type"] == "exe")).then(|| g["launch"]["args"].clone());
            for k in ["launch", "direct", "directSafe", "storeId", "altDirs", "path", "folder", "installDir", "exe", "sizeOnDisk", "steamPlaytime", "steamLastPlayed", "installed", "epicInstall", "epicSlug", "epicMeta", "epicNamespace", "epicAppName", "gogId", "legendaryApp", "xboxInstall", "emu", "emulator", "steamLastOwner", "platform", "titleId", "localArt", "emuMeta", "psContent", "eboot"] {
                if let Some(v) = r.get(k) {
                    g.insert(k.into(), v.clone());
                }
            }
            if was_uninstalled && r["installed"] == true {
                g.insert("addedAt".into(), json!(now_ms()));
            }
            // Arguments the user set for a shortcut/.exe game win over the shortcut's own.
            if let Some(args) = own_args {
                if let Some(Value::Object(launch)) = g.get_mut("launch") {
                    if launch.get("type").is_some_and(|t| t == "exe") {
                        launch.insert("args".into(), args);
                    }
                }
            }
            let has_title = g.get("meta").and_then(|m| m.get("title")).is_some_and(truthy);
            if !t(g.get("nameLocked")) && !has_title {
                g.insert("name".into(), r["name"].clone());
            }
            if !t(g.get("steamAppId")) && t(r.get("steamAppId")) && !t(g.get("noSteamMatch")) {
                g.insert("steamAppId".into(), r["steamAppId"].clone());
                g.insert("metaStatus".into(), json!("pending"));
            }
        } else {
            let mut ng = new_game(r);
            // Already in the library as a shortcut to the emulator: keep its history.
            let old = if s(r, "source") == "emulator" { list.iter().find(|o| rom_shortcut(o) == Some(fi)).cloned() } else { None };
            if let (Some(old), Some(m)) = (&old, ng.as_object_mut()) {
                for k in ["addedAt", "lastPlayed", "playtime", "launchCount", "favorite", "hidden", "pinnedHome", "pauseMode", "controllerMode", "padEmulation", "heroFraming"] {
                    if let Some(v) = old.get(k) {
                        m.insert(k.into(), v.clone());
                    }
                }
                if t(old.get("nameLocked")) {
                    m.insert("name".into(), old["name"].clone());
                    m.insert("nameLocked".into(), json!(true));
                }
            }
            index.insert(id, list.len());
            list.push(ng.clone());
            // Not announced as new when it only replaced its shortcut.
            if old.is_none() {
                added.push(ng);
            }
        }
    }

    let folders: HashSet<&str> = settings["folders"].as_array().map(|a| a.iter().filter_map(|f| f.as_str()).collect()).unwrap_or_default();
    #[cfg(windows)]
    let epic_signed_in = crate::legendary::account(app).is_some();
    #[cfg(target_os = "linux")]
    let epic_signed_in = false;
    let mut removed = Vec::new();
    list.retain(|g| {
        let id = s(g, "id");
        if rom_shortcut(g).is_some() {
            removed.push(id.to_string());
            return false;
        }
        let keep = match s(g, "source") {
            "steam" => truthy(&settings["scanSteam"]) && seen.contains(id),
            "epic" => (truthy(&settings["scanEpic"]) || epic_signed_in) && seen.contains(id),
            "xbox" => settings["scanXbox"] != false && seen.contains(id),
            "ubisoft" => settings["scanUbisoft"] != false && seen.contains(id),
            "gog" => settings["scanGog"] != false && seen.contains(id),
            "folder" => folders.contains(s(g, "folder")) && seen.contains(id),
            "emulator" => seen.contains(id),
            #[cfg(target_os = "linux")]
            "lutris" => seen.contains(id),
            _ => true,
        };
        if !keep {
            removed.push(id.to_string());
        }
        keep
    });
    // Apply Steam non-Steam shortcut playtime (shortcuts.vdf + localconfig.vdf) to matching games.
    if !steam_shortcuts.is_empty() {
        for g in &mut list {
            let via_steam = s(g, "source") == "steam" || g["launch"]["target"].as_str().unwrap_or("").starts_with("steam://");
            if via_steam {
                continue;
            }
            if let Some((minutes, last)) = scanner::match_shortcut_playtime(g, steam_shortcuts) {
                let next_min = g["steamPlaytime"].as_i64().unwrap_or(0).max(minutes);
                let next_last = g["steamLastPlayed"].as_i64().unwrap_or(0).max(last);
                g["steamPlaytime"] = json!(next_min);
                g["steamLastPlayed"] = json!(next_last);
            }
        }
    }
    lib.data["games"] = Value::Array(list);
    drop(lib);
    bump_version(app);
    delete_art_batch(app, removed);
    added
}

/// Add dropped / picked files and folders. Returns how many entries came in.
pub async fn import_paths(app: &AppHandle, paths: Vec<String>) -> usize {
    let mut found = Vec::new();
    let mut add_folders = Vec::new();
    for p in paths {
        let p_check = p.clone();
        let is_dir = tauri::async_runtime::spawn_blocking(move || std::fs::metadata(&p_check).map(|m| m.is_dir()).ok()).await.ok().flatten();
        match is_dir {
            Some(true) => add_folders.push(crate::util::resolve(&p)),
            Some(false) => {
                let mut extra = Map::new();
                extra.insert("source".into(), json!("manual"));
                let file = p.clone();
                if let Ok(Some(g)) = tauri::async_runtime::spawn_blocking(move || scanner::describe_file(&file, &extra)).await {
                    found.push(g);
                }
            }
            None => {}
        }
    }
    let mut added = Vec::new();
    {
        let l = launcher(app);
        let mut lib = l.library.lock().unwrap();
        let mut existing_ids: HashSet<String> = lib.data["games"].as_array().map(|a| a.iter().map(|g| s(g, "id").to_string()).collect()).unwrap_or_default();
        let mut existing_steam: HashSet<String> = lib.data["games"]
            .as_array()
            .map(|a| a.iter().filter(|g| t(g.get("steamAppId"))).map(|g| crate::util::js_str(&g["steamAppId"])).collect())
            .unwrap_or_default();
        for r in found {
            let id = s(&r, "id").to_string();
            if existing_ids.contains(&id) {
                continue;
            }
            let sa = t(r.get("steamAppId")).then(|| crate::util::js_str(&r["steamAppId"]));
            if sa.as_ref().is_some_and(|a| existing_steam.contains(a)) {
                continue;
            }
            if let Some(ex) = lib.data["excluded"].as_array_mut() {
                ex.retain(|x| x.as_str() != Some(&id));
            }
            let ng = new_game(&r);
            if let Some(games) = lib.data["games"].as_array_mut() {
                games.push(ng.clone());
            }
            existing_ids.insert(id);
            if let Some(a) = sa {
                existing_steam.insert(a);
            }
            added.push(ng);
        }
    }
    if !added.is_empty() {
        bump_version(app);
    }
    if !add_folders.is_empty() {
        let saved = {
            let l = launcher(app);
            let mut st = l.settings.lock().unwrap();
            let mut folders: Vec<Value> = st.data["folders"].as_array().cloned().unwrap_or_default();
            for f in &add_folders {
                if !folders.iter().any(|x| x.as_str() == Some(f)) {
                    folders.push(json!(f));
                }
            }
            st.data["folders"] = Value::Array(folders);
            let _ = st.save();
            st.data.clone()
        };
        send(app, "settings:changed", saved);
    }
    save_now(app);
    publish(app, true);
    if !add_folders.is_empty() {
        let r = scan(app, false).await;
        return added.len() + r["added"].as_u64().unwrap_or(0) as usize + add_folders.len();
    }
    if !added.is_empty() {
        let ids = added.iter().map(|g| s(g, "id").to_string()).collect();
        fetch_metadata(app, ids, ArtRefresh::Pending).await;
        let names: Vec<String> = added.iter().map(|g| find(app, s(g, "id")).map(|g| s(&g, "name").to_string()).unwrap_or_else(|| s(g, "name").to_string())).collect();
        let title = if added.len() == 1 { "Game added".to_string() } else { format!("{} games added", added.len()) };
        notify(app, &title, &names.join(", "), "library");
    }
    added.len()
}

/* ---------------------------------------------------------------- */
/* Artwork and metadata                                              */
/* ---------------------------------------------------------------- */

fn has_description(meta: &Value) -> bool {
    meta["description"].as_str().is_some_and(|s| !s.trim().is_empty())
}

fn needs_epic_desc(g: &Value) -> bool {
    s(g, "source") == "epic" && !has_description(&g["meta"])
        && (has_description(&g["epicMeta"]) || now_ms() - g["epicCheckedAt"].as_i64().unwrap_or(0) > 24 * 3600 * 1000)
}

// Backfilling an imported game must not repeat artwork downloads or clear its existing metadata.
fn merge_epic_meta(existing: &Value, local: &Value, remote: Option<&Value>) -> Value {
    let mut result = existing.as_object().cloned().unwrap_or_default();
    if !has_description(existing) {
        result.remove("description");
    }
    for src in [Some(local), remote].into_iter().flatten() {
        for key in ["title", "description", "developer", "publisher", "franchise", "released"] {
            if !result.get(key).is_some_and(truthy) && truthy(&src[key]) {
                result.insert(key.into(), src[key].clone());
            }
        }
    }
    Value::Object(result)
}

async fn epic_details(g: &Value, base: &Value) -> Option<(Value, Value)> {
    if has_description(base) || has_description(&g["epicMeta"]) { return None; }
    metadata::fetch_epic_meta(g["epicSlug"].as_str(), s(g, "name")).await
}

#[test]
fn epic_metadata_fills_missing_fields_without_overwriting_existing_data() {
    let existing = json!({"title":"My Game","description":"","developer":"First"});
    let local = json!({"title":"Other","developer":"Second"});
    let remote = json!({"description":"Store description","developer":"Third"});
    let result = merge_epic_meta(&existing, &local, Some(&remote));
    assert_eq!(result, json!({"title":"My Game","developer":"First","description":"Store description"}));
    assert!(!needs_epic_desc(&json!({"source":"epic","meta":result})));
    assert!(needs_epic_desc(&json!({"source":"epic","epicMetaChecked":true})));
    assert!(!needs_epic_desc(&json!({"source":"epic","epicCheckedAt":now_ms()})));
}

/// At startup without a rescan: games still waiting for their artwork, plus
/// Epic games that don't have a description yet.
pub async fn fetch_pending(app: &AppHandle) {
    let pending: Vec<String> = with_games(app, |list| {
        list.iter()
            .filter(|g| s(g, "metaStatus") == "pending" || needs_epic_desc(g))
            .map(|g| s(g, "id").to_string())
            .collect()
    });
    fetch_metadata(app, pending, ArtRefresh::Pending).await;
}

#[derive(Clone, Copy, PartialEq)]
pub enum ArtRefresh {
    Pending,
    All,
    One,
}

pub async fn fetch_metadata(app: &AppHandle, ids: Vec<String>, refresh: ArtRefresh) {
    // Deduplicate against any in-flight metadata fetch for the same game IDs.
    let ids: Vec<String> = {
        let l = launcher(app);
        let mut active = l.lib.fetching.lock().unwrap();
        let mut kept = Vec::new();
        for id in ids {
            if active.insert(id.clone()) {
                kept.push(id);
            }
        }
        kept
    };
    if ids.is_empty() {
        return;
    }
    struct FetchGuard {
        app: AppHandle,
        ids: Vec<String>,
    }
    impl Drop for FetchGuard {
        fn drop(&mut self) {
            let l = launcher(&self.app);
            let mut active = l.lib.fetching.lock().unwrap();
            for id in &self.ids {
                active.remove(id);
            }
        }
    }
    let _guard = FetchGuard { app: app.clone(), ids: ids.clone() };
    let settings = launcher(app).settings.lock().unwrap().data.clone();
    let total = ids.len();
    let done = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    progress(app, json!({ "active": true, "label": "Finding artwork…", "current": 0, "total": total }));

    // Description-only updates share the four download slots below. Skip matching and
    // art requests so existing imports keep their artwork, even after a failed lookup.
    let mut descriptions = HashSet::new();
    // 1. Resolve Steam app ids by name for non-Steam entries (emulated games
    // aren't on Steam: they get Nintendo's art in fetch_art_for).
    for id in &ids {
        let Some(g) = find(app, id) else { continue };
        if refresh == ArtRefresh::Pending && s(&g, "source") == "epic"
            && !matches!(s(&g, "metaStatus"), "pending" | "error")
        {
            descriptions.insert(id.clone());
            continue;
        }
        if t(g.get("steamAppId")) || t(g.get("noSteamMatch")) || t(g.get("platform")) {
            continue;
        }
        progress(app, json!({ "active": true, "label": format!("Matching {}…", s(&g, "name")), "current": done.load(Ordering::SeqCst), "total": total }));
        match metadata::resolve_steam_app_id(s(&g, "name")).await {
            Ok(Some(m)) => {
                with_game(app, id, |g| {
                    g.insert("steamAppId".into(), json!(m.appid));
                    g.insert("matchedName".into(), json!(m.name));
                });
            }
            Ok(None) => {}
            Err(_) => {
                with_game(app, id, |g| {
                    g.insert("metaStatus".into(), json!("error"));
                });
            }
        }
        metadata::sleep(150).await;
    }

    // 2. Batch store lookups.
    let appids: Vec<String> = ids.iter().filter(|id| !descriptions.contains(*id)).filter_map(|id| find(app, id)).map(|g| crate::util::js_str(&g["steamAppId"])).filter(|a| a != "null" && !a.is_empty()).collect();
    let items = Arc::new(metadata::fetch_store_items(&appids).await);

    // 3. Artwork downloads, four at a time.
    let sem = Arc::new(Semaphore::new(4));
    let settings = Arc::new(settings);
    let mut tasks = tokio::task::JoinSet::new();
    for id in ids {
        let (app, items, done, sem, settings) = (app.clone(), items.clone(), done.clone(), sem.clone(), settings.clone());
        let description_only = descriptions.contains(&id);
        tasks.spawn(async move {
            let _permit = sem.acquire().await;
            let Some(g) = find(&app, &id) else { return };
            let action = if description_only { "Getting description" } else { "Downloading artwork" };
            let label = format!("{action} · {}", s(&g, "name"));
            progress(&app, json!({ "active": true, "label": label, "current": done.load(Ordering::SeqCst), "total": total }));
            let item = items.get(&crate::util::js_str(&g["steamAppId"]));
            if description_only {
                let remote = epic_details(&g, &g["meta"]).await;
                with_game(&app, &id, |current| {
                    let meta = merge_epic_meta(current.get("meta").unwrap_or(&Value::Null), &g["epicMeta"], remote.as_ref().map(|r| &r.0));
                    current.insert("meta".into(), meta);
                    current.insert("epicCheckedAt".into(), json!(now_ms()));
                });
            } else if !fetch_art_for(&app, &g, item, refresh, &settings).await {
                with_game(&app, &id, |g| {
                    g.insert("metaStatus".into(), json!("error"));
                });
            }
            let n = done.fetch_add(1, Ordering::SeqCst) + 1;
            progress(&app, json!({ "active": true, "label": label, "current": n, "total": total }));
            save(&app);
        });
    }
    while tasks.join_next().await.is_some() {}
    save_now(app);
    publish(app, true);
    progress(app, json!({ "active": false }));
}

async fn fetch_art_for(app: &AppHandle, g: &Value, item: Option<&Value>, refresh: ArtRefresh, settings: &Value) -> bool {
    let id = s(g, "id").to_string();
    let dir = art_path(app, &id);
    if tokio::fs::create_dir_all(&dir).await.is_err() {
        return false;
    }
    if refresh != ArtRefresh::Pending {
        if let Ok(mut rd) = tokio::fs::read_dir(&dir).await {
            while let Ok(Some(e)) = rd.next_entry().await {
                if !e.file_name().to_string_lossy().starts_with("custom-") {
                    let _ = tokio::fs::remove_file(e.path()).await;
                }
            }
        }
    }

    // Custom artwork the user picked stays.
    let mut art: Map<String, Value> = Map::new();
    for k in ART_KEYS {
        if t(g.get("customArt").and_then(|c| c.get(k))) {
            if let Some(v) = g.get("art").and_then(|a| a.get(k)).filter(|v| truthy(v)) {
                art.insert(k.into(), v.clone());
            }
        }
    }

    let appid = if t(g.get("steamAppId")) { crate::util::js_str(&g["steamAppId"]) } else { String::new() };
    let steam = (!appid.is_empty()).then(|| metadata::steam_candidates(&appid, item));
    // A Switch (or Switch 2) game: Nintendo's own name, box art, square and wide images.
    let nin = if matches!(s(g, "platform"), "switch" | "switch2") { emulators::nintendo_lookup(g).await } else { None };
    let nin_art = nin.as_ref().map(emulators::nintendo_candidates);
    let sg_access = sgdb::access(settings["sgdbKey"].as_str().unwrap_or(""));
    let sg = match &sg_access {
        Some(access) => metadata::sgdb_candidates(access, (!appid.is_empty()).then_some(appid.as_str()), s(g, "name"), &launcher(app).dirs.data, refresh == ArtRefresh::One).await,
        None => None,
    };
    let prefer_sg = settings["artSource"] == "sgdb";
    let order = |k: &str| -> Vec<String> {
        let mut a = steam.as_ref().map(|c| c.get(k).to_vec()).unwrap_or_default();
        a.extend(nin_art.as_ref().map(|c| c.get(k).to_vec()).unwrap_or_default());
        let b = sg.as_ref().map(|c| c.get(k).to_vec()).unwrap_or_default();
        if prefer_sg {
            [b, a].concat()
        } else {
            [a, b].concat()
        }
    };

    let want = |art: &Map<String, Value>, k: &str| !art.contains_key(k);
    // The game's own pictures (a PS4 game's icon0.png and pic1.png, a PS3 game's ICON0 and PIC1).
    if let Some(local) = g.get("localArt").and_then(|a| a.as_object()) {
        for (k, file) in local {
            let Some(file) = file.as_str().filter(|f| exists(f)) else { continue };
            if !ART_KEYS.contains(&k.as_str()) || !want(&art, k) {
                continue;
            }
            let name = format!("{k}{}", crate::util::extname(file));
            if tokio::fs::copy(file, dir.join(&name)).await.is_ok() {
                art.insert(k.clone(), json!(name));
            }
        }
    }
    let (hero, logo, capsule, banner) = (order("hero"), order("logo"), order("capsule"), order("banner"));
    let get = |k: &'static str, list: Vec<String>, skip: bool| {
        let dest = dir.join(k);
        async move {
            if skip || list.is_empty() {
                return (k, None);
            }
            (k, metadata::download(&list, &dest).await)
        }
    };
    let results = tokio::join!(
        get("hero", hero, !want(&art, "hero")),
        get("logo", logo, !want(&art, "logo")),
        get("capsule", capsule, !want(&art, "capsule")),
        get("banner", banner, !want(&art, "banner")),
    );
    for (k, file) in [results.0, results.1, results.2, results.3] {
        if let Some(f) = file {
            art.insert(k.into(), json!(f));
        }
    }
    if let Some(grid) = sg.as_ref().map(|c| c.grid.clone()).filter(|g| !g.is_empty()) {
        if want(&art, "grid") {
            if let Some(f) = metadata::download(&grid[..grid.len().min(3)], &dir.join("grid")).await {
                art.insert("grid".into(), json!(f));
            }
        }
    }
    if let Some(grid) = nin_art.as_ref().map(|c| c.grid.clone()).filter(|g| !g.is_empty()) {
        if want(&art, "grid") {
            if let Some(f) = metadata::download(&grid, &dir.join("grid")).await {
                art.insert("grid".into(), json!(f));
            }
        }
    }

    // Steam's own library cache (newer games keep logos under hashed paths
    // that the public store API does not expose).
    if !appid.is_empty() && ["logo", "hero", "capsule", "banner"].iter().any(|k| want(&art, k)) {
        for (k, file) in steam_local_assets(&appid).await {
            if !want(&art, k) {
                continue;
            }
            let name = format!("{k}{}", crate::util::extname(&file));
            if tokio::fs::copy(&file, dir.join(&name)).await.is_ok() {
                art.insert(k.into(), json!(name));
            }
        }
    }
    if want(&art, "hero") {
        if let Some(backdrop) = steam.as_ref().map(|c| c.backdrop.clone()).filter(|b| !b.is_empty()) {
            if let Some(f) = metadata::download(&backdrop, &dir.join("hero")).await {
                art.insert("hero".into(), json!(f));
            }
        }
    }

    // Executable icon as a last-resort tile (an emulator's icon says nothing about the game).
    #[cfg(windows)]
    let launch = g.get("launch").cloned().unwrap_or(Value::Null);
    #[cfg(windows)]
    let exe = if t(g.get("platform")) {
        None
    } else {
        Some(s(g, "exe")).filter(|e| !e.is_empty()).map(str::to_string).or_else(|| (launch["type"] == "exe").then(|| launch["target"].as_str().unwrap_or("").to_string()))
    };
    #[cfg(windows)]
    if want(&art, "icon") {
        if let Some(exe) = exe.filter(|e| exists(e)) {
            let out = dir.join("icon.png");
            let made = tauri::async_runtime::spawn_blocking(move || winapi::exe_icon_png(Path::new(&exe)).and_then(|png| std::fs::write(&out, png).ok())).await.ok().flatten();
            if made.is_some() {
                art.insert("icon".into(), json!("icon.png"));
            }
        }
    }

    let found_sg = sg.is_some();
    let is_epic = s(g, "source") == "epic";
    let base = match item {
        Some(item) if is_epic => merge_epic_meta(&g["meta"], &g["epicMeta"], Some(&metadata::steam_meta(item))),
        Some(item) => metadata::steam_meta(item),
        None => g["meta"].clone(),
    };
    let epic_remote = if is_epic { epic_details(g, &base).await } else { None };
    with_game(app, &id, |g| {
        // Re-check customArt so a user's concurrent artwork choice is never clobbered.
        for k in ART_KEYS {
            if t(g.get("customArt").and_then(|c| c.get(k))) {
                if let Some(v) = g.get("art").and_then(|a| a.get(k)).filter(|v| truthy(v)) {
                    art.insert(k.into(), v.clone());
                }
            }
        }
        g.insert("art".into(), Value::Object(art));
        g.insert("artVersion".into(), json!(now_ms()));
        if is_epic {
            let local = g.get("epicMeta").unwrap_or(&Value::Null);
            let merged = merge_epic_meta(&base, local, epic_remote.as_ref().map(|r| &r.0));
            g.insert("meta".into(), merged);
            g.insert("epicCheckedAt".into(), json!(now_ms()));
            let shots = item.map(metadata::steam_screenshots).or_else(|| epic_remote.as_ref().map(|r| r.1.clone()));
            if let Some(shots) = shots.filter(|v| v.as_array().is_some_and(|a| !a.is_empty())) {
                g.insert("screenshots".into(), shots);
            }
        } else if let Some(item) = item {
            g.insert("meta".into(), base);
            g.insert("screenshots".into(), metadata::steam_screenshots(item));
        } else if let Some(n) = &nin {
            let m = emulators::nintendo_meta(n);
            if !t(g.get("nameLocked")) && t(m.get("title")) {
                g.insert("name".into(), m["title"].clone());
            }
            g.insert("meta".into(), m);
            g.insert("screenshots".into(), json!([]));
        } else if let Some(m) = g.get("emuMeta").filter(|m| m.is_object()).cloned() {
            // From the emulator's own game database (DuckStation's: publisher, genre, release date).
            g.insert("meta".into(), m);
            g.insert("screenshots".into(), json!([]));
        } else if !t(g.get("steamAppId")) {
            g.insert("meta".into(), json!({}));
            g.insert("screenshots".into(), json!([]));
        }
        let ok = t(g.get("steamAppId")) || found_sg || nin.is_some() || epic_remote.is_some() || (is_epic && g.get("meta").is_some_and(has_description));
        g.insert("metaStatus".into(), json!(if ok { "ok" } else { "notfound" }));
    });
    true
}

async fn steam_local_assets(appid: &str) -> Vec<(&'static str, String)> {
    let Some(steam) = scanner::find_steam_path_cached().await else { return Vec::new() };
    let appid = appid.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let base = Path::new(&steam).join("appcache").join("librarycache");
        let app_dir = base.join(&appid);
        let subdirs: Vec<PathBuf> = std::fs::read_dir(&app_dir).map(|rd| rd.flatten().filter(|e| e.path().is_dir()).map(|e| e.path()).collect()).unwrap_or_default();
        let wanted: [(&str, &[&str]); 4] = [
            ("logo", &["logo.png"]),
            ("hero", &["library_hero.jpg"]),
            ("capsule", &["library_600x900.jpg", "library_capsule.jpg"]),
            ("banner", &["header.jpg", "library_header.jpg"]),
        ];
        let mut out = Vec::new();
        for (k, names) in wanted {
            for n in names {
                let mut candidates = vec![base.join(format!("{appid}_{n}")), app_dir.join(n)];
                candidates.extend(subdirs.iter().map(|d| d.join(n)));
                if let Some(hit) = candidates.into_iter().find(|f| f.exists()) {
                    out.push((k, hit.to_string_lossy().into_owned()));
                    break;
                }
            }
        }
        out
    })
    .await
    .unwrap_or_default()
}

/* ---------------------------------------------------------------- */
/* Per-game actions                                                  */
/* ---------------------------------------------------------------- */

pub async fn set_match(app: &AppHandle, id: &str, appid: Option<String>) -> Value {
    let found = with_game(app, id, |g| {
        match &appid {
            Some(a) => {
                g.insert("steamAppId".into(), json!(a));
                g.insert("noSteamMatch".into(), json!(false));
            }
            None => {
                if g.get("source").and_then(|v| v.as_str()) != Some("steam") {
                    g.insert("steamAppId".into(), Value::Null);
                }
                g.insert("noSteamMatch".into(), json!(true));
            }
        }
        g.insert("customArt".into(), json!({}));
    });
    if found.is_none() {
        return Value::Null;
    }
    fetch_metadata(app, vec![id.to_string()], ArtRefresh::One).await;
    find(app, id).unwrap_or(Value::Null)
}

pub async fn set_steamgriddb_art(app: &AppHandle, id: &str, kind: &str, artwork_id: &Value) -> Result<Value, String> {
    if find(app, id).is_none() {
        return Err("This game is no longer in your library.".into());
    }
    let key = launcher(app).settings.lock().unwrap().data["sgdbKey"].as_str().unwrap_or("").to_string();
    let url = sgdb::artwork(app, &key, kind, artwork_id).await?;
    let dir = art_path(app, id);
    let _ = tokio::fs::create_dir_all(&dir).await;
    let Some(name) = metadata::download(&[url], &dir.join(format!("custom-{kind}-{}", now_ms()))).await else {
        return Err("The artwork could not be downloaded. Please try again.".into());
    };
    let previous = with_game(app, id, |g| {
        let prev = (t(g.get("customArt").and_then(|c| c.get(kind)))).then(|| g.get("art").and_then(|a| a.get(kind)).and_then(|v| v.as_str()).map(str::to_string)).flatten();
        let mut art = g.get("art").and_then(|a| a.as_object()).cloned().unwrap_or_default();
        art.insert(kind.into(), json!(name));
        g.insert("art".into(), Value::Object(art));
        let mut custom = g.get("customArt").and_then(|a| a.as_object()).cloned().unwrap_or_default();
        custom.insert(kind.into(), json!(true));
        g.insert("customArt".into(), Value::Object(custom));
        g.insert("artVersion".into(), json!(now_ms()));
        prev
    });
    let Some(previous) = previous else {
        let _ = tokio::fs::remove_file(dir.join(&name)).await;
        return Err("This game is no longer in your library.".into());
    };
    save(app);
    if let Some(p) = previous.filter(|p| *p != name && basename(p) == *p) {
        let _ = tokio::fs::remove_file(dir.join(p)).await;
    }
    Ok(find(app, id).unwrap_or(Value::Null))
}

pub async fn set_custom_art(app: &AppHandle, id: &str, kind: &str, file: &Path) -> Value {
    if find(app, id).is_none() || !ART_KEYS.contains(&kind) {
        return Value::Null;
    }
    let dir = art_path(app, id);
    let _ = tokio::fs::create_dir_all(&dir).await;
    if let Ok(mut rd) = tokio::fs::read_dir(&dir).await {
        let dot_prefix = format!("custom-{kind}.");
        let dash_prefix = format!("custom-{kind}-");
        while let Ok(Some(e)) = rd.next_entry().await {
            let fname = e.file_name();
            let s = fname.to_string_lossy();
            if s.starts_with(&dot_prefix) || s.starts_with(&dash_prefix) {
                let _ = tokio::fs::remove_file(e.path()).await;
            }
        }
    }
    let ext = crate::util::extname(&file.to_string_lossy());
    let name = format!("custom-{kind}{}", if ext.is_empty() { ".png".to_string() } else { ext });
    if tokio::fs::copy(file, dir.join(&name)).await.is_err() {
        return Value::Null;
    }
    with_game(app, id, |g| {
        let mut art = g.get("art").and_then(|a| a.as_object()).cloned().unwrap_or_default();
        art.insert(kind.into(), json!(name));
        g.insert("art".into(), Value::Object(art));
        let mut custom = g.get("customArt").and_then(|a| a.as_object()).cloned().unwrap_or_default();
        custom.insert(kind.into(), json!(true));
        g.insert("customArt".into(), Value::Object(custom));
        g.insert("artVersion".into(), json!(now_ms()));
    });
    save(app);
    find(app, id).unwrap_or(Value::Null)
}

pub fn update(app: &AppHandle, id: &str, patch: &Value) -> Value {
    let Some(p) = patch.as_object() else { return Value::Null };
    let done = with_game(app, id, |g| {
        for k in ["name", "favorite", "hidden", "category", "lastPlayed", "launchCount", "playtime", "pauseMode", "launchMode", "controllerMode", "padEmulation", "heroFraming"] {
            if let Some(v) = p.get(k) {
                g.insert(k.into(), v.clone());
            }
        }
        if let Some(pin) = p.get("pinnedHome").and_then(Value::as_bool) {
            g.insert("pinnedHome".into(), json!(pin));
        }
        // padEmulation: anything else follows the setting.
        if p.contains_key("padEmulation") && !g.get("padEmulation").and_then(|v| v.as_str()).is_some_and(|m| ["dualsense", "dualshock4", "xbox360"].contains(&m)) {
            g.remove("padEmulation");
        }
        if let Some(tm) = p.get("themeMusic") {
            // Options › Theme Music: off, a chosen track or file; nothing = found automatically.
            match thememusic::sanitize_choice(tm) {
                Some(c) => {
                    g.insert("themeMusic".into(), c);
                }
                None => {
                    g.remove("themeMusic");
                }
            }
        }
        if p.contains_key("name") {
            g.insert("nameLocked".into(), json!(true));
        }
        if let Some(args) = p.get("launchArgs") {
            let exe_launch = g.get("launch").and_then(|l| l.get("type")).and_then(|t| t.as_str()) == Some("exe");
            if exe_launch {
                if let Some(l) = g.get_mut("launch").and_then(|l| l.as_object_mut()) {
                    l.insert("args".into(), args.clone());
                }
                g.insert("argsEdited".into(), json!(true)); // kept when a rescan reads the shortcut again
            } else {
                g.insert("launchArgs".into(), args.clone()); // added to store and direct starts
            }
        }
        Value::Object(g.clone())
    });
    if done.is_some() {
        save(app);
    }
    done.unwrap_or(Value::Null)
}

/// Remember something about a game (e.g. the executable found for a direct start).
pub fn set_field(app: &AppHandle, id: &str, key: &str, value: Value) {
    with_game(app, id, |g| {
        g.insert(key.into(), value);
    });
}

/// The launcher is starting this game.
pub fn note_launch(app: &AppHandle, id: &str) {
    with_game(app, id, |g| {
        let n = g.get("launchCount").map(crate::util::num).unwrap_or(0.0) as i64 + 1;
        g.insert("lastPlayed".into(), json!(now_ms()));
        g.insert("launchCount".into(), json!(n));
    });
    save(app);
}

/// A session ended (the game monitor counts it, however the game was started).
pub fn add_playtime(app: &AppHandle, id: &str, minutes: i64) {
    let found = with_game(app, id, |g| {
        let total = g.get("playtime").map(crate::util::num).unwrap_or(0.0) as i64 + minutes;
        g.insert("playtime".into(), json!(total));
    });
    if found.is_some() {
        save(app);
    }
}

pub fn remove(app: &AppHandle, id: &str) {
    {
        let l = launcher(app);
        let mut lib = l.library.lock().unwrap();
        let Some(list) = lib.data["games"].as_array_mut() else { return };
        let Some(pos) = list.iter().position(|g| s(g, "id") == id) else { return };
        let manual = s(&list[pos], "source") == "manual";
        list.remove(pos);
        // Manually added entries are removed outright; only scanned games need
        // an exclusion to prevent them from returning on the next scan.
        if let Some(ex) = lib.data["excluded"].as_array_mut() {
            if manual {
                ex.retain(|x| x.as_str() != Some(id));
            } else if !ex.iter().any(|x| x.as_str() == Some(id)) {
                ex.push(json!(id));
            }
        }
    }
    bump_version(app);
    delete_art(app, id);
    save(app);
}

/// Drop a game that is gone from the PC (deleted), without ignoring it in future scans.
pub fn forget(app: &AppHandle, id: &str) {
    {
        let l = launcher(app);
        let mut lib = l.library.lock().unwrap();
        let Some(list) = lib.data["games"].as_array_mut() else { return };
        let before = list.len();
        list.retain(|g| s(g, "id") != id);
        if list.len() == before {
            return;
        }
    }
    bump_version(app);
    delete_art(app, id);
    save(app);
}

pub fn restore_excluded(app: &AppHandle) -> usize {
    let l = launcher(app);
    let mut lib = l.library.lock().unwrap();
    let n = lib.data["excluded"].as_array().map_or(0, |a| a.len());
    lib.data["excluded"] = json!([]);
    let _ = lib.save();
    n
}

pub async fn reset(app: &AppHandle) {
    {
        let l = launcher(app);
        let mut lib = l.library.lock().unwrap();
        lib.data["games"] = json!([]);
        lib.data["excluded"] = json!([]);
    }
    bump_version(app);
    let _ = tokio::fs::remove_dir_all(&launcher(app).dirs.art).await;
    save_now(app);
    publish(app, true);
}

pub async fn cache_size(app: &AppHandle) -> u64 {
    let dir = launcher(app).dirs.art.clone();
    tauri::async_runtime::spawn_blocking(move || crate::files::dir_size(&dir)).await.unwrap_or(0)
}

/// Pick up play time and last played from Steam (it counts games started anywhere).
pub async fn refresh_steam_playtime(app: &AppHandle) {
    if !truthy(&launcher(app).settings.lock().unwrap().data["scanSteam"]) {
        return;
    }
    let Some(steam) = tauri::async_runtime::spawn_blocking(scanner::find_steam_path).await.ok().flatten() else { return };
    let user = scanner::read_steam_user(&steam).await;
    let changed = {
        let l = launcher(app);
        let mut lib = l.library.lock().unwrap();
        let mut changed = false;
        for g in lib.data["games"].as_array_mut().into_iter().flatten() {
            let via_steam = s(g, "source") == "steam" || g["launch"]["target"].as_str().unwrap_or("").starts_with("steam://");
            if via_steam && truthy(&g["steamAppId"]) {
                let appid = crate::util::js_str(&g["steamAppId"]);
                if let Some(&(minutes, last)) = user.playtime.get(&appid) {
                    if g["steamPlaytime"].as_i64() != Some(minutes) || g["steamLastPlayed"].as_i64() != Some(last) {
                        g["steamPlaytime"] = json!(minutes);
                        g["steamLastPlayed"] = json!(last);
                        changed = true;
                    }
                }
            } else if !via_steam {
                if let Some((minutes, last)) = scanner::match_shortcut_playtime(g, &user.shortcuts) {
                    let next_min = g["steamPlaytime"].as_i64().unwrap_or(0).max(minutes);
                    let next_last = g["steamLastPlayed"].as_i64().unwrap_or(0).max(last);
                    if g["steamPlaytime"].as_i64() != Some(next_min) || g["steamLastPlayed"].as_i64() != Some(next_last) {
                        g["steamPlaytime"] = json!(next_min);
                        g["steamLastPlayed"] = json!(next_last);
                        changed = true;
                    }
                }
            }
        }
        changed
    };
    if changed {
        save(app);
    }
}

pub fn info(app: &AppHandle) -> Info {
    launcher(app).lib.info.lock().unwrap().clone()
}
