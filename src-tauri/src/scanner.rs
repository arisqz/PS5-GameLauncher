//! Finding installed games (port of main/scanner.js): shortcut folders,
//! Steam, Epic Games, Ubisoft Connect, GOG Galaxy and Xbox / Microsoft Store games.
//! Everything here is blocking (file system, registry, COM, PowerShell), so
//! it runs on a blocking thread.
//!
//! Records are JSON objects with the same keys the Electron scanner produced,
//! so library.json stays interchangeable between the two versions.

#[cfg(windows)]
use crate::util::NoWindow;
use crate::util::{dirname, exists, join, normalize, tidy_name};
#[cfg(windows)]
use crate::util::{basename, encode_uri_component, extname, hash_id, resolve, stem};
use crate::vdf;
#[cfg(windows)]
use crate::winapi;
#[cfg(target_os = "linux")]
pub use crate::linux::discovery::{describe_file, scan_folder, find_steam_path};
use regex::Regex;
use serde_json::{json, Value};
#[cfg(windows)]
use serde_json::Map;
use std::{collections::HashMap, fs, sync::LazyLock};
#[cfg(windows)]
use std::{path::Path,process::Command};
#[cfg(windows)]
use winreg::{enums::*, RegKey};


#[cfg(windows)]
pub static EXE_SKIP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(unins|uninstall|setup|install|crash|report|redist|vcredist|vc_redist|dxsetup|dotnet|directx|helper|updater|update|patcher|prereq|easyanticheat|eac_|be_service|battleye|cefprocess|webhelper|notification|overlay|benchmark|config|settings|server|editor|console|dump|7z|python|java|unity ?crash)").unwrap()
});
#[cfg(windows)]
static SKIP_DIRS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(redist|_commonredist|directx|support|tools|docs?|engine|__installer|crashreport)").unwrap());
#[cfg(windows)]
static SHORTCUT_SUFFIX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\s*-\s*(shortcut|verknüpfung|raccourci|acceso directo|collegamento|atalho)$").unwrap());
pub static STEAM_EXCLUDED_NAMES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(steamworks common redistributables|steam linux runtime.*|proton.*|steamvr.*|steam audio.*|spacewar|.*dedicated server.*|.*\bsdk\b.*|.*soundtrack.*)$").unwrap()
});
pub const STEAM_EXCLUDED_IDS: [&str; 21] = [
    "228980", "1070560", "1391110", "1628350", "1493710", "2180100", "961940", "1161040", "1826330", "2348590", "2805730", "858280", "250820", "1054830",
    "1113280", "1245040", "1420170", "1580130", "1887720", "2230260", "3658110",
];

#[cfg(windows)]
fn name_from_file(file: &str) -> String {
    let n = stem(file);
    let n = SHORTCUT_SUFFIX.replace(&n, "");
    tidy_name(&n.replace('_', " "))
}

#[cfg(windows)]
fn steam_id_from_string(s: &str) -> Option<String> {
    static URI: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)steam://(?:rungameid|run|launch)/(\d+)").unwrap());
    static APPLAUNCH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)-applaunch\s+(\d+)").unwrap());
    URI.captures(s).or_else(|| APPLAUNCH.captures(s)).map(|c| c[1].to_string())
}

fn read_text(file: &str) -> Option<String> {
    fs::read(file).ok().map(|b| String::from_utf8_lossy(&b).into_owned())
}

#[cfg(windows)]
fn reg_value(hive: winreg::HKEY, key: &str, value: &str) -> Option<String> {
    RegKey::predef(hive).open_subkey(key).ok()?.get_value::<String, _>(value).ok().filter(|s| !s.is_empty())
}

#[cfg(windows)]
fn launch_exe(target: &str, args: &str, cwd: &str) -> Value {
    json!({ "type": "exe", "target": target, "args": args, "cwd": cwd })
}

/* ------------------------------------------------------------------ */
/* Shortcut folders                                                    */
/* ------------------------------------------------------------------ */

/// describeFile: a .lnk / .url / .exe / .bat / .cmd file as a library record.
/// `extra` is merged in like `{ ...base, ...extra }` (folder or source).
#[cfg(windows)]
pub fn describe_file(file: &str, extra: &Map<String, Value>) -> Option<Value> {
    let ext = extname(file);
    let mut g = Map::new();
    g.insert("name".into(), json!(name_from_file(file)));
    g.insert("path".into(), json!(file));
    g.insert("source".into(), json!("folder"));
    for (k, v) in extra {
        g.insert(k.clone(), v.clone());
    }
    match ext.as_str() {
        ".url" => {
            static URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?im)^\s*URL\s*=\s*(.+)$").unwrap());
            let text = read_text(file).unwrap_or_default();
            let url = URL.captures(&text)?[1].trim().to_string();
            let steam = steam_id_from_string(&url);
            g.insert("id".into(), json!(hash_id("lnk", file)));
            g.insert("steamAppId".into(), json!(steam));
            let target = steam.as_ref().map(|id| format!("steam://rungameid/{id}")).unwrap_or(url);
            g.insert("launch".into(), json!({ "type": "uri", "target": target }));
        }
        ".lnk" => {
            let link = winapi::read_shortcut(Path::new(file));
            let target = link.as_ref().map(|l| l.target.clone()).unwrap_or_default();
            let args = link.as_ref().map(|l| l.args.clone()).unwrap_or_default();
            g.insert("id".into(), json!(hash_id("lnk", file)));
            if let Some(steam) = steam_id_from_string(&args).or_else(|| steam_id_from_string(&target)) {
                g.insert("steamAppId".into(), json!(steam));
                g.insert("launch".into(), json!({ "type": "uri", "target": format!("steam://rungameid/{steam}") }));
            } else if !target.is_empty() && target.to_lowercase().ends_with(".exe") && exists(&target) {
                let cwd = link.as_ref().map(|l| l.cwd.clone()).filter(|c| !c.is_empty()).unwrap_or_else(|| dirname(&target));
                g.insert("exe".into(), json!(target));
                g.insert("launch".into(), launch_exe(&target, &args, &cwd));
            } else {
                // Store apps, advertised shortcuts etc. - let the shell handle it.
                g.insert("exe".into(), if target.is_empty() { Value::Null } else { json!(target) });
                g.insert("launch".into(), json!({ "type": "shell", "target": file }));
            }
        }
        ".exe" => {
            g.insert("id".into(), json!(hash_id("exe", file)));
            g.insert("exe".into(), json!(file));
            g.insert("launch".into(), launch_exe(file, "", &dirname(file)));
        }
        ".bat" | ".cmd" => {
            g.insert("id".into(), json!(hash_id("lnk", file)));
            g.insert("launch".into(), json!({ "type": "shell", "target": file }));
        }
        _ => return None,
    }
    Some(Value::Object(g))
}

/// scanner.js similarity: 1 for equal, 0.8 for containment, else bigram Dice.
#[cfg(windows)]
pub fn similarity(a: &str, b: &str) -> f64 {
    let norm = |s: &str| s.to_lowercase().chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>();
    let (x, y) = (norm(a), norm(b));
    if x.is_empty() || y.is_empty() {
        return 0.0;
    }
    if x == y {
        return 1.0;
    }
    if x.contains(&y) || y.contains(&x) {
        return 0.8;
    }
    fn grams(s: &str) -> HashMap<&str, usize> {
        let mut m: HashMap<&str, usize> = HashMap::new();
        for i in 0..s.len().saturating_sub(1) {
            *m.entry(&s[i..i + 2]).or_default() += 1;
        }
        m
    }
    let (gx, gy) = (grams(&x), grams(&y));
    let hit: usize = gx.iter().map(|(g, n)| (*n).min(*gy.get(g).unwrap_or(&0))).sum();
    let denom = (x.len() + y.len()) as f64 - 2.0;
    2.0 * hit as f64 / if denom == 0.0 { 1.0 } else { denom }
}

#[cfg(windows)]
pub struct BestExe {
    pub file: String,
    score: f64,
}

/// Find the most plausible game executable inside an install directory.
#[cfg(windows)]
pub fn find_best_exe(dir: &str, folder_name: &str) -> Option<BestExe> {
    let mut budget = 0usize;
    best_exe_in(dir, folder_name, 0, &mut budget)
}

#[cfg(windows)]
fn best_exe_in(dir: &str, folder_name: &str, depth: u32, budget: &mut usize) -> Option<BestExe> {
    let entries = fs::read_dir(dir).ok()?;
    let mut best: Option<BestExe> = None;
    for e in entries.flatten() {
        *budget += 1;
        if *budget > 4000 {
            break;
        }
        let Ok(name) = e.file_name().into_string() else { continue };
        let Ok(ft) = e.file_type() else { continue };
        let full = join(&[dir, &name]);
        if ft.is_file() && name.to_lowercase().ends_with(".exe") && !EXE_SKIP.is_match(&name) {
            let size = e.metadata().map(|m| m.len()).unwrap_or(0) as f64;
            let score = similarity(&stem(&name), folder_name) * 3.0 + (size / 50e6).min(1.0) - depth as f64 * 0.5;
            if best.as_ref().is_none_or(|b| score > b.score) {
                best = Some(BestExe { file: full, score });
            }
        } else if ft.is_dir() && depth < 2 && !SKIP_DIRS.is_match(&name) {
            if let Some(sub) = best_exe_in(&full, folder_name, depth + 1, budget) {
                if best.as_ref().is_none_or(|b| sub.score > b.score) {
                    best = Some(sub);
                }
            }
        }
    }
    best
}

/// Scan a folder for game shortcuts (.lnk/.url/.exe/.bat). Sub-folders that
/// contain shortcuts are scanned too; sub-folders without shortcuts are treated
/// as game install folders and the best executable inside is picked.
#[cfg(windows)]
pub fn scan_folder(folder: &str) -> Vec<Value> {
    let mut games = Vec::new();
    let Ok(read) = fs::read_dir(folder) else { return games };
    let entries: Vec<(String, fs::FileType)> = read.flatten().filter_map(|e| Some((e.file_name().into_string().ok()?, e.file_type().ok()?))).collect();
    let mut extra = Map::new();
    extra.insert("folder".into(), json!(folder));

    for (name, ft) in &entries {
        let ext = extname(name);
        if !ft.is_file() || ![".lnk", ".url", ".exe", ".bat", ".cmd"].contains(&ext.as_str()) {
            continue;
        }
        if ext == ".exe" && EXE_SKIP.is_match(name) {
            continue;
        }
        if let Some(g) = describe_file(&join(&[folder, name]), &extra) {
            games.push(g);
        }
    }

    for (name, ft) in &entries {
        if !ft.is_dir() || name.starts_with('.') || name.starts_with('$') {
            continue;
        }
        let full = join(&[folder, name]);
        let Ok(sub) = fs::read_dir(&full) else { continue };
        let shortcuts: Vec<String> = sub
            .flatten()
            .filter(|s| s.file_type().is_ok_and(|t| t.is_file()))
            .filter_map(|s| s.file_name().into_string().ok())
            .filter(|n| matches!(extname(n).as_str(), ".lnk" | ".url"))
            .collect();
        if !shortcuts.is_empty() {
            for s in shortcuts {
                if let Some(g) = describe_file(&join(&[&full, &s]), &extra) {
                    games.push(g);
                }
            }
            continue;
        }
        if let Some(best) = find_best_exe(&full, name) {
            games.push(json!({
                "id": hash_id("dir", &full),
                "name": tidy_name(name),
                "path": full,
                "folder": folder,
                "source": "folder",
                "exe": best.file,
                "installDir": full,
                "launch": launch_exe(&best.file, "", &dirname(&best.file)),
            }));
        }
    }
    games
}

/* ------------------------------------------------------------------ */
/* Steam                                                               */
/* ------------------------------------------------------------------ */

/// The Steam folder, looked up once (library.js keeps it too).
pub async fn find_steam_path_cached() -> Option<String> {
    static CACHE: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    if let Some(c) = CACHE.get() {
        return c.clone();
    }
    let p = tauri::async_runtime::spawn_blocking(find_steam_path).await.ok().flatten();
    CACHE.get_or_init(|| p).clone()
}

#[cfg(windows)]
pub fn find_steam_path() -> Option<String> {
    let reg = reg_value(HKEY_CURRENT_USER, r"Software\Valve\Steam", "SteamPath");
    let candidates = [reg, Some(r"C:\Program Files (x86)\Steam".into()), Some(r"C:\Program Files\Steam".into())];
    candidates.into_iter().flatten().map(|c| normalize(&c)).find(|p| Path::new(&join(&[p, "steamapps"])).exists())
}

#[derive(Clone, Debug, Default)]
pub struct SteamShortcut {
    pub name: String,
    pub exe: String,
    pub start_dir: String,
    pub minutes: i64,
    pub last_played: i64,
}

#[derive(Default)]
pub struct SteamUser {
    pub account_id: Option<String>,
    pub persona: Option<String>,
    /// appid -> (minutes, lastPlayed ms)
    pub playtime: HashMap<String, (i64, i64)>,
    /// Non-Steam games added via Steam's userdata/<id>/config/shortcuts.vdf.
    pub shortcuts: Vec<SteamShortcut>,
}

fn crc32_ieee(bytes: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in bytes {
        crc ^= u32::from(b);
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
        }
    }
    !crc
}

fn kv_ci<'a>(obj: &'a serde_json::Map<String, Value>, key: &str) -> Option<&'a Value> {
    obj.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v)
}

fn strip_quotes(s: &str) -> String {
    let t = s.trim();
    t.strip_prefix('"').and_then(|x| x.strip_suffix('"')).unwrap_or(t).trim().to_string()
}

pub fn parse_steam_shortcuts(bytes: &[u8], playtime: &HashMap<String, (i64, i64)>) -> Vec<SteamShortcut> {
    let Some(root) = crate::achievements::read_kv(bytes) else { return Vec::new() };
    let Some(map) = root.as_object() else { return Vec::new() };
    let Some(shortcuts) = kv_ci(map, "shortcuts").and_then(|v| v.as_object()) else { return Vec::new() };
    let mut out = Vec::new();
    for entry in shortcuts.values() {
        let Some(m) = entry.as_object() else { continue };
        let name = kv_ci(m, "AppName").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let raw_exe = kv_ci(m, "Exe").and_then(Value::as_str).unwrap_or("").trim();
        let exe = normalize(&strip_quotes(raw_exe));
        let start_dir = strip_quotes(kv_ci(m, "StartDir").and_then(Value::as_str).unwrap_or(""));
        let start_dir = if start_dir.is_empty() { start_dir } else { normalize(&start_dir) };
        if name.is_empty() && exe.is_empty() {
            continue;
        }
        let vdf_last = kv_ci(m, "LastPlayTime").and_then(|v| v.as_i64()).unwrap_or(0).max(0) * 1000;
        let mut candidate_u32 = Vec::new();
        if let Some(raw_id) = kv_ci(m, "appid").and_then(|v| v.as_i64()) {
            candidate_u32.push(raw_id as i32 as u32);
        }
        let crc_input = format!("{raw_exe}{name}");
        candidate_u32.push(crc32_ieee(crc_input.as_bytes()) | 0x8000_0000);
        let crc_unquoted = format!("{}{name}", strip_quotes(raw_exe));
        candidate_u32.push(crc32_ieee(crc_unquoted.as_bytes()) | 0x8000_0000);

        let mut minutes = 0i64;
        let mut last = vdf_last;
        for id32 in candidate_u32 {
            let id64 = ((u64::from(id32)) << 32) | 0x0200_0000;
            for key in [id32.to_string(), (id32 as i32).to_string(), id64.to_string()] {
                if let Some(&(m_val, l_val)) = playtime.get(&key) {
                    minutes = minutes.max(m_val);
                    last = last.max(l_val);
                }
            }
        }
        if minutes > 0 || last > 0 {
            out.push(SteamShortcut { name, exe, start_dir, minutes, last_played: last });
        }
    }
    out
}

pub fn match_shortcut_playtime(game: &Value, shortcuts: &[SteamShortcut]) -> Option<(i64, i64)> {
    if shortcuts.is_empty() {
        return None;
    }
    let path_key = |path: &str| {
        let path = normalize(path);
        if cfg!(windows) { path.to_lowercase() } else { path }
    };
    let game_exes: Vec<String> = [
        game["exe"].as_str(),
        game["direct"]["target"].as_str(),
        if game["launch"]["type"].as_str() == Some("exe") { game["launch"]["target"].as_str() } else { None },
    ]
    .into_iter()
    .flatten()
    .filter(|p| !p.is_empty())
    .map(path_key)
    .collect();
    let game_dir = game["installDir"].as_str().filter(|d| !d.is_empty()).map(path_key).unwrap_or_default();
    let game_name = tidy_name(game["name"].as_str().unwrap_or("")).to_lowercase();

    for sc in shortcuts {
        if sc.exe.is_empty() { continue; }
        let sc_exe = path_key(&sc.exe);
        if !sc_exe.is_empty() && game_exes.iter().any(|e| *e == sc_exe) {
            return Some((sc.minutes, sc.last_played));
        }
    }
    if !game_dir.is_empty() {
        for sc in shortcuts {
            if sc.start_dir.is_empty() { continue; }
            let sc_dir = path_key(&sc.start_dir);
            if !sc_dir.is_empty() && sc_dir == game_dir {
                return Some((sc.minutes, sc.last_played));
            }
        }
    }
    if !game_name.is_empty() {
        for sc in shortcuts {
            if tidy_name(&sc.name).to_lowercase() == game_name {
                return Some((sc.minutes, sc.last_played));
            }
        }
    }
    None
}

fn num(v: Option<&str>) -> i64 {
    v.and_then(|s| s.trim().parse::<f64>().ok()).filter(|n| n.is_finite()).map(|n| n as i64).unwrap_or(0)
}

pub fn read_steam_user_sync(steam_path: &str) -> SteamUser {
    let mut out = SteamUser::default();
    let mut account_id: Option<String> = None;
    if let Some(lu) = read_text(&join(&[steam_path, "config", "loginusers.vdf"])) {
        let root = vdf::parse(&lu);
        if let Some(users) = vdf::get_ci(&root, &["users"]).and_then(|u| u.as_object()) {
            let mut pick: Option<(&String, &Value)> = None;
            for (id64, u) in users {
                if pick.is_none() || vdf::str_ci(u, &["MostRecent"]) == Some("1") {
                    pick = Some((id64, u));
                }
            }
            // The account Steam is (or was last) signed in with, when there are several.
            let (active, _) = crate::steamowned::steam_accounts(steam_path);
            if let Some(active) = active {
                if let Some(signed_in) = users.iter().find(|(id64, _)| id64.parse::<u64>().ok().and_then(|n| n.checked_sub(76561197960265728)).map(|a| a.to_string()).as_deref() == Some(active.as_str())) {
                    pick = Some(signed_in);
                }
            }
            if let Some((id64, u)) = pick {
                if let Ok(n) = id64.parse::<u64>() {
                    account_id = n.checked_sub(76561197960265728).map(|a| a.to_string());
                }
                out.persona = vdf::str_ci(u, &["PersonaName"]).filter(|p| !p.is_empty()).map(str::to_string);
            }
        }
    }
    out.account_id = account_id.clone();

    let mut file = account_id.map(|a| join(&[steam_path, "userdata", &a, "config", "localconfig.vdf"]));
    if !file.as_deref().is_some_and(exists) {
        // Fall back to the most recently written localconfig.
        let mut newest = std::time::SystemTime::UNIX_EPOCH;
        if let Ok(dirs) = fs::read_dir(join(&[steam_path, "userdata"])) {
            for d in dirs.flatten() {
                let f = join(&[steam_path, "userdata", &d.file_name().to_string_lossy(), "config", "localconfig.vdf"]);
                if let Ok(m) = fs::metadata(&f).and_then(|m| m.modified()) {
                    if m > newest {
                        newest = m;
                        file = Some(f);
                    }
                }
            }
        }
    }
    if let Some(text) = file.as_deref().and_then(read_text) {
        let root = vdf::parse(&text);
        if let Some(apps) = vdf::get_ci(&root, &["UserLocalConfigStore", "Software", "Valve", "Steam", "apps"]).and_then(|a| a.as_object()) {
            for (appid, a) in apps {
                if !a.is_object() {
                    continue;
                }
                let minutes = num(vdf::str_ci(a, &["Playtime"]));
                let last = num(vdf::str_ci(a, &["LastPlayed"])) * 1000;
                if minutes != 0 || last != 0 {
                    out.playtime.insert(appid.clone(), (minutes, last));
                }
            }
        }
    }
    if let Some(local_cfg) = file.as_deref() {
        let sc_file = join(&[&dirname(local_cfg), "shortcuts.vdf"]);
        if let Ok(bytes) = fs::read(&sc_file) {
            out.shortcuts = parse_steam_shortcuts(&bytes, &out.playtime);
        }
    }
    out
}

pub async fn read_steam_user(steam_path: &str) -> SteamUser {
    let p = steam_path.to_string();
    tauri::async_runtime::spawn_blocking(move || read_steam_user_sync(&p)).await.unwrap_or_default()
}

pub struct SteamScan {
    pub path: String,
    pub persona: Option<String>,
    pub games: Vec<Value>,
    pub shortcuts: Vec<SteamShortcut>,
    pub installed_count: usize,
    pub owned_error: Option<String>,
}

/// Installed Steam games (from the appmanifests). With owned: also the games
/// the account owns that aren't installed (steamowned.rs), marked
/// installed: false; they can be downloaded from the launcher.
pub async fn scan_steam(owned: bool, all_accounts: bool) -> Option<SteamScan> {
    tauri::async_runtime::spawn_blocking(move || scan_steam_sync(owned, all_accounts)).await.ok().flatten()
}

fn scan_steam_sync(owned: bool, all_accounts: bool) -> Option<SteamScan> {
    scan_steam_at(find_steam_path()?, owned, all_accounts)
}

pub(crate) fn scan_steam_at(steam_path: String, owned: bool, all_accounts: bool) -> Option<SteamScan> {
    let mut libs = vec![steam_path.clone()];
    if let Some(lf) = read_text(&join(&[&steam_path, "steamapps", "libraryfolders.vdf"])) {
        let root = vdf::parse(&lf);
        if let Some(folders) = vdf::get_ci(&root, &["libraryfolders"]).and_then(|v| v.as_object()) {
            for v in folders.values() {
                let p = match v {
                    Value::Object(_) => vdf::str_ci(v, &["path"]).filter(|p| !p.is_empty()).map(str::to_string),
                    Value::String(s) if s.contains(['\\', '/']) => Some(s.clone()),
                    _ => None,
                };
                if let Some(p) = p.map(|p| normalize(&p)) {
                    if !libs.contains(&p) {
                        libs.push(p);
                    }
                }
            }
        }
    }

    let user = read_steam_user_sync(&steam_path);
    #[cfg(windows)]
    let steam_exe = join(&[&steam_path, "steam.exe"]);
    #[cfg(target_os = "linux")]
    let steam_exe = "steam";
    let mut games = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for lib in &libs {
        let dir = join(&[lib, "steamapps"]);
        let Ok(files) = fs::read_dir(&dir) else { continue };
        let names: Vec<String> = files.flatten().filter_map(|f| f.file_name().into_string().ok()).collect();
        for f in names {
            let lower = f.to_lowercase();
            if !(lower.starts_with("appmanifest_") && lower.ends_with(".acf") && lower.len() > 16 && lower[12..lower.len() - 4].chars().all(|c| c.is_ascii_digit())) {
                continue;
            }
            let Some(text) = read_text(&join(&[&dir, &f])) else { continue };
            let root = vdf::parse(&text);
            let Some(st) = vdf::get_ci(&root, &["AppState"]) else { continue };
            let appid = vdf::str_ci(st, &["appid"]).unwrap_or("").to_string();
            let name = tidy_name(vdf::str_ci(st, &["name"]).unwrap_or(""));
            if appid.is_empty() || name.is_empty() || seen.contains(&appid) {
                continue;
            }
            if STEAM_EXCLUDED_IDS.contains(&appid.as_str()) || STEAM_EXCLUDED_NAMES.is_match(&name) {
                continue;
            }
            seen.insert(appid.clone());
            let (minutes, last) = user.playtime.get(&appid).copied().unwrap_or((0, 0));
            let manifest_last = num(vdf::str_ci(st, &["LastPlayed"])) * 1000;
            games.push(json!({
                "id": format!("steam-{appid}"),
                "name": name,
                "source": "steam",
                "steamLastOwner": vdf::str_ci(st, &["LastOwner"]),
                "steamAppId": appid,
                "installDir": join(&[&dir, "common", vdf::str_ci(st, &["installdir"]).unwrap_or("")]),
                "sizeOnDisk": num(vdf::str_ci(st, &["SizeOnDisk"])),
                "launch": { "type": "steam", "appid": appid, "steamExe": steam_exe, "target": format!("steam://rungameid/{appid}") },
                "steamPlaytime": minutes,
                "steamLastPlayed": if last != 0 { last } else { manifest_last },
                "installed": true,
            }));
        }
    }
    let installed_count = games.len();
    let mut owned_error = None;
    if owned {
        let exclude = |id: &str, name: &str| STEAM_EXCLUDED_IDS.contains(&id) || STEAM_EXCLUDED_NAMES.is_match(name);
        match crate::steamowned::owned_not_installed(&steam_path, all_accounts, &seen, exclude) {
            Ok(list) => {
                for a in list {
                    let (minutes, last) = user.playtime.get(&a.appid).copied().unwrap_or((0, 0));
                    games.push(json!({
                        "id": format!("steam-{}", a.appid),
                        "name": tidy_name(&a.name),
                        "source": "steam",
                        "steamAppId": a.appid,
                        "installDir": "",
                        "sizeOnDisk": 0,
                        "launch": { "type": "steam", "appid": a.appid, "steamExe": steam_exe, "target": format!("steam://rungameid/{}", a.appid) },
                        "steamPlaytime": minutes,
                        "steamLastPlayed": last,
                        "installed": false,
                    }));
                }
            }
            Err(e) => {
                eprintln!("[scan] owned Steam games {e}");
                owned_error = Some(e);
            }
        }
    }
    Some(SteamScan { path: steam_path, persona: user.persona, games, shortcuts: user.shortcuts, installed_count, owned_error })
}

/* ------------------------------------------------------------------ */
/* Epic Games                                                          */
/* ------------------------------------------------------------------ */

#[cfg(windows)]
struct EpicItem<'a> {
    app_name: &'a str,
    namespace: &'a str,
    item_id: &'a str,
    name: &'a str,
    dir: &'a str,
    launch_exe: &'a str,
    launch_command: &'a str,
    offline: bool,
}

#[cfg(windows)]
fn epic_game(e: EpicItem) -> Value {
    let uri = format!(
        "com.epicgames.launcher://apps/{}%3A{}%3A{}?action=launch&silent=true",
        encode_uri_component(e.namespace),
        encode_uri_component(e.item_id),
        encode_uri_component(e.app_name)
    );
    let exe = (!e.launch_exe.is_empty()).then(|| join(&[e.dir, e.launch_exe]));
    // Started without the Epic launcher, the game gets the arguments Epic
    // would pass, minus the sign-in. Fine for games that run offline.
    let direct = exe.as_ref().map(|x| {
        json!({
            "target": x,
            "args": format!("{} -epicapp={} -epicenv=Prod -EpicPortal", e.launch_command.trim(), e.app_name).trim().to_string(),
            "cwd": dirname(x),
        })
    });
    json!({
        "id": format!("epic-{}", e.app_name),
        "name": tidy_name(e.name),
        "source": "epic",
        "epicNamespace": e.namespace,
        "epicAppName": e.app_name,
        "installDir": e.dir,
        "exe": exe,
        "launch": { "type": "uri", "target": uri },
        "direct": direct,
        "directSafe": e.offline,
        // (Says so, so one that was listed as owned before turns installed.)
        "installed": true,
    })
}

/// Epic's own link that opens its install dialog for a game (where to, then
/// the download, in the Epic Games Launcher).
#[cfg(windows)]
pub fn epic_install_uri(namespace: &str, item_id: &str, app_name: &str) -> String {
    format!(
        "com.epicgames.launcher://apps/{}%3A{}%3A{}?action=install",
        encode_uri_component(namespace),
        encode_uri_component(item_id),
        encode_uri_component(app_name)
    )
}

/// After a game went to Epic's install dialog: watch Epic's list of installs
/// and rescan when it changes (the download is Epic's; the game joins as
/// installed once Epic has written it), for up to 12 hours. A new hand-off
/// starts the watch over.
#[cfg(windows)]
pub fn watch_epic_installs(app: tauri::AppHandle) {
    use std::sync::atomic::{AtomicU64, Ordering};
    static GEN: AtomicU64 = AtomicU64::new(0);
    let gen = GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let file = join(&[&std::env::var("LOCALAPPDATA").unwrap_or_default(), "com.epicgames.eglv2", "installations.jsonl"]);
    let classic = epic_manifests_dir();
    let stamp = move || {
        let v2 = fs::metadata(&file).and_then(|m| m.modified()).ok();
        let v1 = fs::read_dir(&classic).ok().map(|rd| rd.flatten().count());
        (v2, v1)
    };
    tauri::async_runtime::spawn(async move {
        let s1 = stamp.clone();
        let mut last = tauri::async_runtime::spawn_blocking(s1).await.unwrap_or((None, None));
        let until = std::time::Instant::now() + std::time::Duration::from_secs(12 * 3600);
        while GEN.load(Ordering::SeqCst) == gen && std::time::Instant::now() < until {
            let wait = if crate::games::asleep(&app) { 30 } else { 10 };
            tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
            if crate::games::asleep(&app) {
                continue;
            }
            let s2 = stamp.clone();
            let now = tauri::async_runtime::spawn_blocking(s2).await.unwrap_or(last);
            if now != last {
                last = now;
                crate::library::scan(&app, true).await;
            }
        }
    });
}

/// Games the Epic account owns that aren't installed, from the new launcher's
/// own caches (no sign-in; its auth folder isn't read): the library it keeps
/// per account (cache\prod\account\<account>\library-cache.json, the newest
/// one when several accounts were used here) and its catalog cache to tell
/// games from add-ons, apps and tools. installed: the installed games' app names.
#[cfg(windows)]
fn epic_owned_v2(installed: &std::collections::HashSet<String>, catalog: &Value) -> Vec<Value> {
    let base = join(&[&std::env::var("LOCALAPPDATA").unwrap_or_default(), "com.epicgames.eglv2", "cache", "prod"]);
    let newest = fs::read_dir(join(&[&base, "account"]))
        .ok()
        .into_iter()
        .flat_map(|rd| rd.flatten())
        .filter_map(|e| {
            let f = e.path().join("library-cache.json");
            let m = fs::metadata(&f).ok()?.modified().ok()?;
            Some((m, f.to_string_lossy().into_owned()))
        })
        .max_by_key(|(m, _)| *m);
    let Some(lib) = newest.and_then(|(_, f)| read_json(&f)) else { return Vec::new() };
    let slugs = read_json(&join(&[&base, "product-mapping-cache.json"])).and_then(|c| c.get("mapping").cloned()).unwrap_or(json!({}));
    let mut games = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for it in lib["items"].as_array().into_iter().flatten() {
        if it["owned"] != true || it["recordType"] != "APPLICATION" {
            continue;
        }
        let a = &it["appId"];
        let (ns, item_id, app_name) = (a["namespaceId"].as_str().unwrap_or(""), a["itemId"].as_str().unwrap_or(""), a["appName"].as_str().unwrap_or(""));
        if ns.is_empty() || item_id.is_empty() || app_name.is_empty() || installed.contains(app_name) || !seen.insert(app_name.to_string()) {
            continue;
        }
        // Only what the catalog calls a game (not an add-on, app or engine tool).
        let Some(c) = catalog.get(item_id).and_then(|c| c.get("item")) else { continue };
        if crate::util::truthy(&c["mainGameItem"]) {
            continue;
        }
        if !c["categories"].as_array().is_some_and(|cats| cats.iter().any(|x| x["path"] == "games")) {
            continue;
        }
        if let Some(rel) = c["releaseInfo"].as_array().filter(|r| !r.is_empty()) {
            if !rel.iter().any(|r| r["platform"].as_array().is_some_and(|p| p.iter().any(|x| x == "Windows"))) {
                continue;
            }
        }
        let name = it["title"].as_str().or(c["title"].as_str()).filter(|t| !t.is_empty()).unwrap_or(app_name);
        let launch = format!(
            "com.epicgames.launcher://apps/{}%3A{}%3A{}?action=launch&silent=true",
            encode_uri_component(ns),
            encode_uri_component(item_id),
            encode_uri_component(app_name)
        );
        games.push(json!({
            "id": format!("epic-{app_name}"),
            "name": tidy_name(name),
            "source": "epic",
            "installDir": "",
            "sizeOnDisk": 0,
            "launch": { "type": "uri", "target": launch },
            "epicInstall": epic_install_uri(ns, item_id, app_name),
            "epicSlug": slugs.get(ns).and_then(|s| s.as_str()),
            "installed": false,
        }));
    }
    games
}

#[cfg(windows)]
fn read_json(file: &str) -> Option<Value> {
    serde_json::from_str(read_text(file)?.trim_start_matches('\u{feff}')).ok()
}

#[cfg(windows)]
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// The rebuilt Epic Games Launcher (2026 preview, "eglv2") keeps its installs in
/// %LOCALAPPDATA%\com.epicgames.eglv2\installations.jsonl: a header line, then
/// one line per write; a later line replaces an earlier one with the same id.
/// Names come from its catalog cache (by item id), else the classic manifest it
/// imported, else the folder.
#[cfg(windows)]
fn scan_epic_v2(catalog: &Value) -> Option<Vec<Value>> {
    let base = join(&[&std::env::var("LOCALAPPDATA").unwrap_or_default(), "com.epicgames.eglv2"]);
    let text = read_text(&join(&[&base, "installations.jsonl"]))?;
    let mut latest: Vec<(String, Value)> = Vec::new();
    let mut idx: HashMap<String, usize> = HashMap::new();
    for line in text.lines().skip(1) {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(e) = serde_json::from_str::<Value>(line) else { continue };
        let Some(id) = e.get("installationId").filter(|v| crate::util::truthy(v)).map(js_string) else { continue };
        if let Some(&pos) = idx.get(&id) {
            latest[pos].1 = e;
        } else {
            idx.insert(id.clone(), latest.len());
            latest.push((id, e));
        }
    }
    let mut games = Vec::new();
    for (inst, e) in &latest {
        let t = |k: &str| crate::util::truthy(&e[k]);
        let s = |k: &str| e[k].as_str().unwrap_or("").to_string();
        if !t("complete") || t("parentInstallationId") {
            continue; // unfinished, or content of another install
        }
        if t("platform") && e["platform"] != "Windows" {
            continue;
        }
        if !t("dir") || !t("artifactId") || !exists(&s("dir")) {
            continue;
        }
        let item = catalog.get(e["itemId"].as_str().unwrap_or("")).and_then(|c| c.get("item"));
        if item.is_some_and(|i| crate::util::truthy(&i["mainGameItem"])) {
            continue; // DLC
        }
        if let Some(cats) = item.and_then(|i| i["categories"].as_array()).filter(|c| !c.is_empty()) {
            if !cats.iter().any(|c| c["path"] == "games") {
                continue;
            }
        }
        let imported = read_json(&join(&[&base, "import-scan", "v1-items", &format!("{inst}.item")]));
        if let Some(cats) = imported.as_ref().and_then(|i| i["AppCategories"].as_array()) {
            if !cats.iter().any(|c| c == "games") {
                continue;
            }
        }
        let dir = s("dir");
        let name = item
            .and_then(|i| i["title"].as_str())
            .filter(|t| !t.is_empty())
            .or_else(|| imported.as_ref().and_then(|i| i["DisplayName"].as_str()).filter(|t| !t.is_empty()))
            .map(str::to_string)
            .unwrap_or_else(|| basename(&dir));
        let offline = imported.as_ref().is_some_and(|i| crate::util::truthy(&i["bCanRunOffline"]) && js_string(&i["OwnershipToken"]) != "true");
        games.push(epic_game(EpicItem {
            app_name: &s("artifactId"),
            namespace: &s("namespace"),
            item_id: &s("itemId"),
            name: &name,
            dir: &dir,
            launch_exe: &s("launchExecutable"),
            launch_command: &s("launchCommand"),
            offline,
        }));
    }
    Some(games)
}

#[cfg(windows)]
fn epic_manifests_dir() -> String {
    let mut dir = r"C:\ProgramData\Epic\EpicGamesLauncher\Data\Manifests".to_string();
    if let Some(reg) = reg_value(HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Epic Games\EpicGamesLauncher", "AppDataPath") {
        let m = join(&[&reg, "Manifests"]);
        if exists(&m) {
            dir = m;
        }
    }
    dir
}

/// owned: also the games the account owns that aren't installed (ready to install).
#[cfg(windows)]
pub fn scan_epic(owned: bool) -> Option<Vec<Value>> {
    let v2_base = join(&[&std::env::var("LOCALAPPDATA").unwrap_or_default(), "com.epicgames.eglv2"]);
    let catalog = read_json(&join(&[&v2_base, "cache", "prod", "catalog-cache.json"])).and_then(|c| c.get("items").cloned()).unwrap_or(json!({}));
    let v2 = scan_epic_v2(&catalog);
    let dir = epic_manifests_dir();
    let files: Option<Vec<String>> = fs::read_dir(&dir).ok().map(|rd| rd.flatten().filter_map(|f| f.file_name().into_string().ok()).collect());
    if files.is_none() && v2.is_none() {
        return None;
    }
    let mut games = v2.unwrap_or_default();
    let seen: std::collections::HashSet<String> = games.iter().filter_map(|g| g["id"].as_str().map(str::to_string)).collect();
    for f in files.unwrap_or_default() {
        if !f.to_lowercase().ends_with(".item") {
            continue;
        }
        let Some(j) = read_json(&join(&[&dir, &f])) else { continue };
        let s = |k: &str| j.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let cats = j.get("AppCategories").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        if !cats.iter().any(|c| c == "games") || crate::util::truthy(&j["bIsIncompleteInstall"]) {
            continue;
        }
        let app_name = s("AppName");
        let main = s("MainGameAppName");
        if !main.is_empty() && main != app_name {
            continue; // DLC
        }
        let loc = s("InstallLocation");
        if loc.is_empty() || !exists(&loc) {
            continue;
        }
        if seen.contains(&format!("epic-{app_name}")) {
            continue; // also in the new launcher's list
        }
        games.push(epic_game(EpicItem {
            app_name: &app_name,
            namespace: &s("CatalogNamespace"),
            item_id: &s("CatalogItemId"),
            name: &s("DisplayName"),
            dir: &loc,
            launch_exe: &s("LaunchExecutable"),
            launch_command: &s("LaunchCommand"),
            offline: crate::util::truthy(&j["bCanRunOffline"]) && js_string(&j["OwnershipToken"]) != "true",
        }));
    }
    if owned {
        let installed: std::collections::HashSet<String> = games.iter().filter_map(|g| g["id"].as_str().and_then(|i| i.strip_prefix("epic-")).map(str::to_string)).collect();
        games.extend(epic_owned_v2(&installed, &catalog));
    }
    Some(games)
}

/* ------------------------------------------------------------------ */
/* Ubisoft Connect                                                     */
/* ------------------------------------------------------------------ */

/// (found, games)
#[cfg(windows)]
pub fn scan_ubisoft() -> (bool, Vec<Value>) {
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let mut installs: Vec<(String, String)> = Vec::new();
    for root in [r"SOFTWARE\WOW6432Node\Ubisoft\Launcher\Installs", r"SOFTWARE\Ubisoft\Launcher\Installs"] {
        let Ok(key) = hklm.open_subkey(root) else { continue };
        for id in key.enum_keys().flatten() {
            if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) || installs.iter().any(|(i, _)| *i == id) {
                continue;
            }
            if let Ok(dir) = key.open_subkey(&id).and_then(|k| k.get_value::<String, _>("InstallDir")) {
                if !dir.is_empty() {
                    installs.push((id, normalize(&dir)));
                }
            }
        }
    }
    if installs.is_empty() {
        let client = reg_value(HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Ubisoft\Launcher", "InstallDir");
        return (client.is_some(), Vec::new());
    }
    // Display names live in the uninstall entries ("Uplay Install <id>").
    let mut names: HashMap<String, String> = HashMap::new();
    if let Ok(un) = hklm.open_subkey(r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall") {
        for k in un.enum_keys().flatten() {
            let Some(id) = k.strip_prefix("Uplay Install ").filter(|id| id.chars().all(|c| c.is_ascii_digit())) else { continue };
            if let Ok(name) = un.open_subkey(&k).and_then(|s| s.get_value::<String, _>("DisplayName")) {
                names.insert(id.to_string(), name);
            }
        }
    }
    let mut games = Vec::new();
    for (id, dir) in installs {
        let dir = dir.trim_end_matches(['\\', '/']).to_string();
        if !exists(&dir) {
            continue;
        }
        let name = tidy_name(names.get(&id).map(String::as_str).unwrap_or(&basename(&dir)));
        static TOM_CLANCY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^tom clancy'?s\s+").unwrap());
        let best = find_best_exe(&dir, &TOM_CLANCY.replace(&name, ""));
        games.push(json!({
            "id": format!("ubisoft-{id}"),
            "name": name,
            "source": "ubisoft",
            "installDir": dir,
            "exe": best.as_ref().map(|b| b.file.clone()),
            "launch": { "type": "uri", "target": format!("uplay://launch/{id}/0") },
            "direct": best.as_ref().map(|b| json!({ "target": b.file, "args": "", "cwd": dirname(&b.file) })),
            "directSafe": false, // Ubisoft games always need Ubisoft Connect running
        }));
    }
    (true, games)
}

/* ------------------------------------------------------------------ */
/* GOG Galaxy                                                          */
/* ------------------------------------------------------------------ */

#[cfg(windows)]
fn build_gog_entry(id: &str, name_raw: &str, dir: &str, exe_raw: Option<&str>, args_raw: Option<&str>, work_dir: Option<&str>, galaxy_exe: Option<&str>) -> Value {
    let dir = dir.trim_end_matches(['\\', '/']).to_string();
    let name = tidy_name(if name_raw.trim().is_empty() { basename(&dir) } else { name_raw.to_string() }.as_str());
    let explicit_exe = exe_raw.map(normalize).filter(|p| !p.is_empty() && exists(p));
    let best_exe = explicit_exe.or_else(|| find_best_exe(&dir, &name).map(|b| b.file));
    let cwd = work_dir
        .map(normalize)
        .filter(|p| !p.is_empty() && exists(p))
        .or_else(|| best_exe.as_ref().map(|p| dirname(p)))
        .unwrap_or_else(|| dir.clone());
    let launch_args = args_raw.unwrap_or("").trim().to_string();
    let direct = best_exe.as_ref().map(|exe| json!({ "target": exe, "args": launch_args, "cwd": cwd }));
    let launch = if let Some(galaxy) = galaxy_exe.filter(|g| !g.is_empty() && exists(g)) {
        json!({
            "type": "exe",
            "target": galaxy,
            "args": format!("/command=runGame /gameId={id} /path=\"{dir}\""),
            "cwd": dirname(galaxy),
        })
    } else if let Some(exe) = &best_exe {
        json!({ "type": "exe", "target": exe, "args": launch_args, "cwd": cwd })
    } else {
        json!({ "type": "uri", "target": format!("goggalaxy://openGameView/{id}") })
    };
    json!({
        "id": format!("gog-{id}"),
        "name": name,
        "source": "gog",
        "gogId": id,
        "installDir": dir,
        "exe": best_exe,
        "launch": launch,
        "direct": direct,
        "directSafe": true,
    })
}

/// (found, games)
#[cfg(windows)]
pub fn scan_gog() -> (bool, Vec<Value>) {
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let galaxy_dir = reg_value(HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\GOG.com\GalaxyClient\paths", "client")
        .or_else(|| reg_value(HKEY_LOCAL_MACHINE, r"SOFTWARE\GOG.com\GalaxyClient\paths", "client"));
    let galaxy_exe = galaxy_dir
        .as_deref()
        .map(|d| format!("{}\\GalaxyClient.exe", normalize(d).trim_end_matches(['\\', '/'])))
        .filter(|p| exists(p));

    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut games = Vec::new();
    let mut any_root = galaxy_exe.is_some();
    for root in [r"SOFTWARE\WOW6432Node\GOG.com\Games", r"SOFTWARE\GOG.com\Games"] {
        let Ok(key) = hklm.open_subkey(root) else { continue };
        any_root = true;
        for id in key.enum_keys().flatten() {
            if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) || !seen.insert(id.clone()) {
                continue;
            }
            let Ok(sub) = key.open_subkey(&id) else { continue };
            // DLCs and add-ons reference their parent game in `dependsOn`.
            let depends: String = sub.get_value("dependsOn").unwrap_or_default();
            if !depends.trim().is_empty() {
                continue;
            }
            let dir: String = sub.get_value("path").unwrap_or_default();
            let dir = normalize(&dir);
            if dir.is_empty() || !exists(&dir) {
                continue;
            }
            let name: String = sub.get_value("gameName").unwrap_or_default();
            let exe: Option<String> = sub.get_value("exe").ok();
            let args: Option<String> = sub.get_value("launchParam").ok();
            let work_dir: Option<String> = sub.get_value("workingDir").ok();
            games.push(build_gog_entry(&id, &name, &dir, exe.as_deref(), args.as_deref(), work_dir.as_deref(), galaxy_exe.as_deref()));
        }
    }
    (any_root, games)
}

/* ------------------------------------------------------------------ */
/* Xbox / Microsoft Store (PC Game Pass)                               */
/* ------------------------------------------------------------------ */

// Installed packages that ship a MicrosoftGame.config are games. The package
// folder under WindowsApps is usually a junction into <drive>:\XboxGames.
#[cfg(windows)]
const XBOX_PS: &str = r#"
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$out = @()
foreach ($p in Get-AppxPackage) {
  $loc = $p.InstallLocation
  if (-not $loc) { continue }
  $cfg = Join-Path $loc 'MicrosoftGame.config'
  if (-not (Test-Path -LiteralPath $cfg)) { continue }
  $m = Get-AppxPackageManifest $p
  $apps = @($m.Package.Applications.Application | ForEach-Object { $_.Id })
  $real = (Get-Item -LiteralPath $loc).Target
  if ($real -is [array]) { $real = $real[0] }
  $out += [pscustomobject]@{ family = $p.PackageFamilyName; pkg = $p.Name; apps = $apps; loc = $loc; real = $real; config = [IO.File]::ReadAllText($cfg) }
}
ConvertTo-Json -InputObject @($out) -Depth 4 -Compress
"#;

#[cfg(windows)]
pub fn powershell(script: &str) -> String {
    use base64::Engine;
    let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let enc = base64::engine::general_purpose::STANDARD.encode(utf16);
    Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &enc])
        .no_window()
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default()
}

#[cfg(windows)]
fn xml_attr(xml: &str, tag: &str, attr: &str) -> Option<String> {
    if tag == "ShellVisuals" && attr == "DefaultDisplayName" {
        static SHELL_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)<ShellVisuals\b[^>]*\bDefaultDisplayName="([^"]*)""#).unwrap());
        return SHELL_NAME.captures(xml).map(|c| c[1].to_string());
    }
    let re = Regex::new(&format!(r#"(?i)<{tag}\b[^>]*\b{attr}="([^"]*)""#)).ok()?;
    re.captures(xml).map(|c| c[1].to_string())
}

/// (found, games)
#[cfg(windows)]
pub fn scan_xbox() -> (bool, Vec<Value>) {
    let raw = powershell(XBOX_PS);
    let list = match serde_json::from_str::<Value>(raw.trim().trim_start_matches('\u{feff}')) {
        Ok(Value::Array(a)) => a,
        Ok(v @ Value::Object(_)) => vec![v],
        Ok(_) => Vec::new(),
        Err(_) if raw.trim().is_empty() => Vec::new(),
        Err(_) => return (false, Vec::new()),
    };
    static EXE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<Executable\b([^>]*)/?>").unwrap());
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)\bName="([^"]+)""#).unwrap());
    static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)\bId="([^"]+)""#).unwrap());
    static STORE_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<StoreId>([^<]+)</StoreId>").unwrap());
    static CAMEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([a-z])([A-Z])").unwrap());
    let mut games = Vec::new();
    for it in &list {
        let s = |k: &str| it.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let (family, xml) = (s("family"), s("config"));
        if family.is_empty() || xml.is_empty() {
            continue;
        }
        let exes: Vec<(Option<String>, Option<String>)> = EXE
            .captures_iter(&xml)
            .map(|m| (NAME.captures(&m[1]).map(|c| c[1].to_string()), ID.captures(&m[1]).map(|c| c[1].to_string())))
            .collect();
        let apps: Vec<String> = match it.get("apps") {
            Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
            Some(Value::String(a)) if !a.is_empty() => vec![a.clone()],
            _ => Vec::new(),
        };
        let exe = exes.iter().find(|(_, id)| id.as_ref().is_some_and(|i| apps.contains(i))).or(exes.first());
        let exe_id = exe.and_then(|e| e.1.clone());
        let app_id = match exe_id {
            Some(id) if apps.contains(&id) => Some(id),
            _ => apps.first().cloned(),
        };
        let Some(app_id) = app_id else { continue };
        let mut name = xml_attr(&xml, "ShellVisuals", "DefaultDisplayName").unwrap_or_default();
        if name.is_empty() || name.to_lowercase().starts_with("ms-resource:") {
            let pkg = s("pkg");
            name = CAMEL.replace_all(pkg.rsplit('.').next().unwrap_or(""), "$1 $2").into_owned();
        }
        let (real, loc) = (s("real"), s("loc"));
        let dir = resolve(if !real.is_empty() && exists(&real) { &real } else { &loc });
        let alt: Vec<String> = if !loc.is_empty() && resolve(&loc) != dir { vec![resolve(&loc)] } else { Vec::new() };
        let pkg_or_family = if s("pkg").is_empty() { family.clone() } else { s("pkg") };
        games.push(json!({
            "id": format!("xbox-{}", pkg_or_family.to_lowercase()),
            "name": tidy_name(&name),
            "source": "xbox",
            "installDir": dir,
            // Package processes can report either path.
            "altDirs": alt,
            "exe": exe.and_then(|e| e.0.as_ref()).map(|n| join(&[&dir, n])),
            "storeId": STORE_ID.captures(&xml).map(|c| c[1].to_string()),
            // Packaged games are started by Windows itself: no Xbox app involved.
            "launch": { "type": "aumid", "target": format!("{family}!{app_id}") },
        }));
    }
    (true, games)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(windows)]
    fn builds_gog_entry_with_direct_and_galaxy_launch() {
        let dir = std::env::temp_dir().join(format!("ps5gl-gog-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("game.exe");
        let galaxy = dir.join("GalaxyClient.exe");
        std::fs::write(&exe, b"stub").unwrap();
        std::fs::write(&galaxy, b"stub").unwrap();

        let with_galaxy = build_gog_entry(
            "1207658924",
            "The Witcher 3: Wild Hunt",
            dir.to_str().unwrap(),
            exe.to_str(),
            Some("-skipintro"),
            None,
            galaxy.to_str(),
        );
        assert_eq!(with_galaxy["id"], "gog-1207658924");
        assert_eq!(with_galaxy["source"], "gog");
        assert_eq!(with_galaxy["directSafe"], true);
        assert_eq!(with_galaxy["launch"]["target"], galaxy.to_str().unwrap());
        assert!(with_galaxy["launch"]["args"].as_str().unwrap().contains("/gameId=1207658924"));
        assert_eq!(with_galaxy["direct"]["target"], exe.to_str().unwrap());
        assert_eq!(with_galaxy["direct"]["args"], "-skipintro");

        let drm_free = build_gog_entry("1207658924", "", dir.to_str().unwrap(), exe.to_str(), None, None, None);
        assert_eq!(drm_free["launch"]["target"], exe.to_str().unwrap());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_steam_shortcuts_vdf_playtime_and_matches_game() {
        // Minimal binary KeyValues shortcuts.vdf with 1 non-Steam shortcut.
        let mut b = Vec::new();
        let push_cstr = |buf: &mut Vec<u8>, s: &str| {
            buf.extend_from_slice(s.as_bytes());
            buf.push(0);
        };
        b.push(0); push_cstr(&mut b, "shortcuts");
        b.push(0); push_cstr(&mut b, "0");
        b.push(2); push_cstr(&mut b, "appid"); b.extend_from_slice(&(-123456789i32).to_le_bytes());
        b.push(1); push_cstr(&mut b, "AppName"); push_cstr(&mut b, "Hollow Knight Silksong");
        b.push(1); push_cstr(&mut b, "Exe"); push_cstr(&mut b, "\"D:\\Games\\Silksong\\silksong.exe\"");
        b.push(1); push_cstr(&mut b, "StartDir"); push_cstr(&mut b, "\"D:\\Games\\Silksong\"");
        b.push(2); push_cstr(&mut b, "LastPlayTime"); b.extend_from_slice(&(1735000000i32).to_le_bytes());
        b.push(8); // end 0
        b.push(8); // end shortcuts
        b.push(8); // end root

        let mut pt = HashMap::new();
        let u32_id = (-123456789i32 as u32).to_string();
        pt.insert(u32_id, (245, 1735000500_000));
        let scs = parse_steam_shortcuts(&b, &pt);
        assert_eq!(scs.len(), 1);
        assert_eq!(scs[0].minutes, 245);
        assert_eq!(scs[0].last_played, 1735000500_000);

        let game = json!({
            "id": "folder-1",
            "name": "Silksong",
            "source": "folder",
            "exe": "D:\\Games\\Silksong\\silksong.exe",
            "installDir": "D:\\Games\\Silksong",
        });
        assert_eq!(match_shortcut_playtime(&game, &scs), Some((245, 1735000500_000)));
    }
}
