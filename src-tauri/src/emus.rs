//! The emulators beside the Switch ones (emulators.rs): DuckStation (PS1),
//! PCSX2 (PS2), RPCS3 (PS3), shadPS4 (PS4), Kyty (PS5), Dolphin (GameCube and
//! Wii), Cemu (Wii U), Vita3K (PS Vita) and Azahar (3DS). The user picks each one's program (or the launcher
//! finds it on the PC); its games come from the game folders set in the
//! emulator itself plus folders added in the launcher, and join the library.
//!
//! Each emulator keeps its settings in its own files: the launcher reads and
//! changes a few of them (render scale, renderer, aspect ratio and so on) in
//! place, and sets up the players' controllers right before a game starts.
//!
//! Names: the emulators' own game databases where there is one (PCSX2's
//! GameIndex.yaml, DuckStation's gamedb.yaml, Dolphin's wiitdb), else the
//! game's own data (PARAM.SFO, meta.xml, the disc header), else the file name.

use crate::util::{basename, dirname, hash_id, join, normalize, tidy_name};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Seek, SeekFrom},
    path::Path,
    sync::LazyLock,
};
#[cfg(windows)]
use std::time::{Duration, Instant};

/// The emulators, in the order their games are scanned.
pub const IDS: [&str; 9] = ["duckstation", "pcsx2", "rpcs3", "shadps4", "kyty", "dolphin", "cemu", "vita3k", "azahar"];

pub fn name_of(id: &str) -> &'static str {
    match id {
        "duckstation" => "DuckStation",
        "pcsx2" => "PCSX2",
        "rpcs3" => "RPCS3",
        "shadps4" => "shadPS4",
        "kyty" => "Kyty",
        "dolphin" => "Dolphin",
        "cemu" => "Cemu",
        "vita3k" => "Vita3K",
        "azahar" => "Azahar",
        _ => "Emulator",
    }
}

/// The console an emulator's games are for (Dolphin's can also be "wii").
pub fn platform_of(id: &str) -> &'static str {
    match id {
        "duckstation" => "ps1",
        "pcsx2" => "ps2",
        "rpcs3" => "ps3",
        "shadps4" => "ps4",
        "kyty" => "ps5",
        "dolphin" => "gc",
        "cemu" => "wiiu",
        "vita3k" => "vita",
        "azahar" => "3ds",
        _ => "",
    }
}

/// The players the launcher can set up controllers for.
pub fn max_players(id: &str) -> usize {
    match id {
        "duckstation" | "pcsx2" => 2,
        "rpcs3" | "dolphin" => 4,
        _ => 0,
    }
}

/// Which emulator a program is, by its file name (None: not one of these).
#[cfg(windows)]
pub fn which(exe: &str) -> Option<&'static str> {
    let f = basename(exe).to_lowercase();
    let stem = f.strip_suffix(".exe")?;
    if stem.starts_with("duckstation") && !stem.contains("updater") && !stem.contains("uninstall") {
        return Some("duckstation");
    }
    if stem.starts_with("pcsx2") && !stem.contains("updater") {
        return Some("pcsx2");
    }
    Some(match stem {
        "rpcs3" => "rpcs3",
        "shadps4" => "shadps4",
        "fc_script" => "kyty",
        "dolphin" => "dolphin",
        "cemu" => "cemu",
        "vita3k" => "vita3k",
        "azahar" | "azahar-qt" => "azahar",
        _ => return None,
    })
}

/// The program to run: Kyty's own launcher hands its games to fc_script.exe.
pub fn resolve_exe(id: &str, exe: &str) -> String {
    if id == "kyty" && basename(exe).eq_ignore_ascii_case("launcher.exe") {
        let script = join(&[&dirname(exe), "fc_script.exe"]);
        return script;
    }
    exe.to_string()
}

/* ------------------------------------------------------------------ */
/* Where each one keeps its settings                                   */
/* ------------------------------------------------------------------ */

fn env(k: &str) -> String {
    std::env::var(k).unwrap_or_default()
}

#[cfg(windows)]
fn documents() -> String {
    crate::winapi::known_folder(&windows::Win32::UI::Shell::FOLDERID_Documents).unwrap_or_else(|| join(&[&env("USERPROFILE"), "Documents"]))
}

/// The PC's own drives (not removable or network ones), as "D:\\".
#[cfg(windows)]
fn fixed_drives() -> Vec<String> {
    use windows::{core::PCWSTR, Win32::Storage::FileSystem::GetDriveTypeW};
    ('C'..='Z')
        .map(|l| format!("{l}:\\"))
        .filter(|root| {
            let w: Vec<u16> = root.encode_utf16().chain([0]).collect();
            // DRIVE_FIXED
            unsafe { GetDriveTypeW(PCWSTR(w.as_ptr())) == 3 }
        })
        .collect()
}

#[cfg(target_os = "linux")]
pub(crate) use crate::linux::emulators::{find_builds_sync, user_dir, which_any, is_program};
#[cfg(windows)]
pub fn is_program(exe: &str) -> bool { is_file(exe) }

fn is_file(p: &str) -> bool {
    Path::new(p).is_file()
}

fn is_dir(p: &str) -> bool {
    Path::new(p).is_dir()
}

/// The emulator's own folder for settings and saves, and whether it is the
/// portable one next to the program.
#[cfg(windows)]
pub(crate) fn user_dir(id: &str, exe: &str) -> Option<(String, bool)> {
    let dir = dirname(exe);
    let here = |f: &str| is_file(&config_path(&dir, f)) || is_dir(&config_path(&dir, f));
    let first = |list: Vec<String>| list.into_iter().find(|d| is_dir(d)).map(|d| (d, false));
    match id {
        "duckstation" => {
            if here("portable.txt") || here("settings.ini") {
                return Some((dir, true));
            }
            first(vec![join(&[&env("LOCALAPPDATA"), "DuckStation"]), join(&[&documents(), "DuckStation"])])
        }
        "pcsx2" => {
            if here("portable.txt") || here("portable.ini") || here("inis") {
                return Some((dir, true));
            }
            first(vec![join(&[&documents(), "PCSX2"])])
        }
        "rpcs3" | "kyty" => Some((dir, true)),
        "vita3k" => {
            if here("config.yml") || here("ux0") || here("portable") {
                return Some((dir, true));
            }
            first(vec![join(&[&env("APPDATA"), "Vita3K", "Vita3K"]), join(&[&env("APPDATA"), "Vita3K"])]).or(Some((dir, true)))
        }
        "azahar" => {
            if here("user") {
                return Some((join(&[&dir, "user"]), true));
            }
            Some((join(&[&env("APPDATA"), "Azahar"]), false))
        }
        "shadps4" => {
            if here("user") {
                return Some((join(&[&dir, "user"]), true));
            }
            first(vec![join(&[&env("APPDATA"), "shadPS4"])])
        }
        "dolphin" => {
            if here("portable.txt") {
                return Some((join(&[&dir, "User"]), true));
            }
            first(vec![join(&[&documents(), "Dolphin Emulator"]), join(&[&env("APPDATA"), "Dolphin Emulator"])])
        }
        "cemu" => {
            if is_dir(&join(&[&dir, "portable"])) {
                return Some((join(&[&dir, "portable"]), true));
            }
            if here("settings.xml") {
                return Some((dir, true));
            }
            first(vec![join(&[&env("APPDATA"), "Cemu"])])
        }
        _ => None,
    }
}

/// The settings files the launcher may read and change, under the user folder.
pub fn config_files(id: &str) -> &'static [&'static str] {
    match id {
        "vita3k" => &["config.yml"],
        "azahar" => &["config/qt-config.ini"],
        "duckstation" => &["settings.ini"],
        "pcsx2" => &["inis/PCSX2.ini"],
        "rpcs3" => &["config/config.yml"],
        "shadps4" => &["config.json"],
        "dolphin" => &["Config/Dolphin.ini", "Config/GFX.ini"],
        "cemu" => &["settings.xml"],
        "switch" | "switch2" => &["config/qt-config.ini"],
        _ => &[],
    }
}

fn read(p: &str) -> String {
    fs::read(p).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default()
}

/* ------------------------------------------------------------------ */
/* Settings files: .ini, two-level YAML, JSON, Cemu's XML               */
/* ------------------------------------------------------------------ */

fn lines_of(text: &str) -> Vec<String> {
    text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l).to_string()).collect()
}

fn nl_of(text: &str) -> &'static str {
    if text.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    }
}

/// The lines of an .ini section: (header line, end) — end is the next section's line.
fn ini_range(lines: &[String], section: &str) -> Option<(usize, usize)> {
    let want = format!("[{section}]");
    let start = lines.iter().position(|l| l.trim() == want)?;
    let end = lines.iter().enumerate().skip(start + 1).find(|(_, l)| l.trim_start().starts_with('[')).map(|(i, _)| i).unwrap_or(lines.len());
    Some((start, end))
}

fn ini_key(line: &str) -> Option<(&str, &str)> {
    let (k, v) = line.split_once('=')?;
    let k = k.trim();
    (!k.is_empty() && !k.starts_with(';') && !k.starts_with('#')).then(|| (k, v.trim()))
}

fn ini_unquote(v: &str) -> String {
    let v = v.trim();
    if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
        return v[1..v.len() - 1].to_string();
    }
    v.to_string()
}

pub fn ini_get(text: &str, section: &str, key: &str) -> Option<String> {
    ini_all(text, section, key).into_iter().next()
}

/// Every value a key has in a section (DuckStation and PCSX2 repeat theirs for game folders).
pub fn ini_all(text: &str, section: &str, key: &str) -> Vec<String> {
    let lines = lines_of(text);
    let Some((s, e)) = ini_range(&lines, section) else { return Vec::new() };
    lines[s + 1..e].iter().filter_map(|l| ini_key(l)).filter(|(k, _)| *k == key).map(|(_, v)| ini_unquote(v)).collect()
}

/// Set a key (spaced: "Key = Value", else "key=value"), adding the section or key if needed.
pub fn ini_set(text: &str, section: &str, key: &str, value: &str, spaced: bool) -> String {
    let nl = nl_of(text);
    let mut lines = lines_of(text);
    if lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    let line = if spaced { format!("{key} = {value}") } else { format!("{key}={value}") };
    match ini_range(&lines, section) {
        Some((s, e)) => {
            if let Some(i) = (s + 1..e).find(|&i| ini_key(&lines[i]).is_some_and(|(k, _)| k == key)) {
                lines[i] = line;
            } else {
                let mut at = e;
                while at > s + 1 && lines[at - 1].trim().is_empty() {
                    at -= 1;
                }
                lines.insert(at, line);
            }
        }
        None => {
            if lines.last().is_some_and(|l| !l.trim().is_empty()) {
                lines.push(String::new());
            }
            lines.push(format!("[{section}]"));
            lines.push(line);
        }
    }
    let mut out = lines.join(nl);
    out.push_str(nl);
    out
}

/// "Top:" then "  Key: value" (RPCS3's config.yml).
fn yaml_block(lines: &[String], top: &str) -> Option<(usize, usize)> {
    let want = format!("{top}:");
    let start = lines.iter().position(|l| l.trim_end() == want)?;
    let end = lines.iter().enumerate().skip(start + 1).find(|(_, l)| !l.is_empty() && !l.starts_with(' ')).map(|(i, _)| i).unwrap_or(lines.len());
    Some((start, end))
}

fn yaml_key(line: &str) -> Option<(&str, &str)> {
    let rest = line.strip_prefix("  ")?;
    if rest.starts_with(' ') {
        return None;
    }
    let (k, v) = rest.split_once(':')?;
    Some((k.trim(), v.trim()))
}

pub fn yaml_get(text: &str, top: &str, key: &str) -> Option<String> {
    let lines = lines_of(text);
    let (s, e) = yaml_block(&lines, top)?;
    lines[s + 1..e].iter().filter_map(|l| yaml_key(l)).find(|(k, _)| *k == key).map(|(_, v)| ini_unquote(v))
}

pub fn yaml_set(text: &str, top: &str, key: &str, value: &str) -> String {
    let nl = nl_of(text);
    let mut lines = lines_of(text);
    let v = if value.is_empty() || value.contains(": ") || value.starts_with(['[', '{', '"', '\'', '#']) { format!("\"{}\"", value.replace('"', "\\\"")) } else { value.to_string() };
    let line = format!("  {key}: {v}");
    match yaml_block(&lines, top) {
        Some((s, e)) => {
            if let Some(i) = (s + 1..e).find(|&i| yaml_key(&lines[i]).is_some_and(|(k, _)| k == key)) {
                lines[i] = line;
            } else {
                lines.insert(e, line);
            }
        }
        None => {
            let at = lines.iter().rposition(|l| !l.trim().is_empty()).map(|i| i + 1).unwrap_or(0);
            lines.insert(at, format!("{top}:"));
            lines.insert(at + 1, line);
        }
    }
    lines.join(nl)
}

/// The inside of <name>…</name> within a range of the text.
fn xml_inner(text: &str, from: usize, to: usize, name: &str) -> Option<(usize, usize)> {
    let hay = &text[from..to];
    let open = format!("<{name}>");
    let close = format!("</{name}>");
    let a = hay.find(&open)? + open.len();
    let b = hay[a..].find(&close)? + a;
    Some((from + a, from + b))
}

pub fn xml_get(text: &str, path: &[&str]) -> Option<String> {
    let (mut a, mut b) = (0, text.len());
    for name in path {
        (a, b) = xml_inner(text, a, b, name)?;
    }
    Some(xml_unescape(text[a..b].trim()))
}

pub fn xml_set(text: &str, path: &[&str], value: &str) -> Option<String> {
    let (mut a, mut b) = (0, text.len());
    for (i, name) in path.iter().enumerate() {
        match xml_inner(text, a, b, name) {
            Some(r) => (a, b) = r,
            None if i == path.len() - 1 => {
                // A missing leaf goes at the end of its parent.
                let indent = "    ".repeat(path.len());
                let insert = format!("    {indent}<{name}>{}</{name}>\n{}", xml_escape(value), "    ".repeat(path.len() - 1));
                let at = text[..b].rfind('\n').map(|n| n + 1).filter(|&n| n >= a).unwrap_or(b);
                let mut out = text.to_string();
                out.insert_str(at, &insert[4..]);
                return Some(out);
            }
            None => return None,
        }
    }
    let mut out = String::with_capacity(text.len() + value.len());
    out.push_str(&text[..a]);
    out.push_str(&xml_escape(value));
    out.push_str(&text[b..]);
    Some(out)
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn xml_unescape(s: &str) -> String {
    s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")
}

/// Read (ops without "value") or change settings: each op is { file, fmt, path: [..], value }.
/// Only the emulator's own settings files (config_files) are touched.
pub(crate) fn config_path(dir:&str, relative:&str)->String {
    let full = join(&[dir,relative]);
    #[cfg(target_os = "linux")]
    if !Path::new(&full).exists() {
        // RPCS3, Dolphin and Qt-based emulators often use the XDG folder directly.
        if let Some(name)=relative.strip_prefix("config/").or_else(||relative.strip_prefix("Config/")) {
            let native=join(&[dir,name]);
            if is_file(&native) { return native; }
        }
    }
    full
}

pub fn config_sync(id: &str, user_dir: &str, ops: &Value, write: bool) -> Result<Value, String> {
    let allowed = config_files(id);
    let list = ops.as_array().cloned().unwrap_or_default();
    let mut texts: HashMap<String, String> = HashMap::new();
    let mut changed: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for op in &list {
        let file = op["file"].as_str().unwrap_or("");
        if !allowed.contains(&file) {
            return Err(format!("Not one of the emulator’s settings files: {file}"));
        }
        let full = config_path(user_dir, file);
        let text = texts.entry(full.clone()).or_insert_with(|| read(&full)).clone();
        let path: Vec<String> = op["path"].as_array().map(|a| a.iter().map(|p| p.as_str().unwrap_or("").to_string()).collect()).unwrap_or_default();
        let p: Vec<&str> = path.iter().map(String::as_str).collect();
        let fmt = op["fmt"].as_str().unwrap_or("ini");
        if !write || op.get("value").is_none() {
            out.push(match (fmt, p.as_slice()) {
                ("ini", [s, k]) => ini_get(&text, s, k).map(Value::from).unwrap_or(Value::Null),
                ("qini", [s, k]) => crate::emulators::qt_ini_get(&text, s, k).map(Value::from).unwrap_or(Value::Null),
                ("yaml", [t, k]) => yaml_get(&text, t, k).map(Value::from).unwrap_or(Value::Null),
                ("xml", p) => xml_get(&text, p).map(Value::from).unwrap_or(Value::Null),
                ("json", p) => {
                    let j: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                    p.iter().fold(&j, |v, k| &v[*k]).clone()
                }
                _ => Value::Null,
            });
            continue;
        }
        let value = &op["value"];
        let vs = match value {
            Value::String(s) => s.clone(),
            Value::Null => String::new(),
            other => other.to_string(),
        };
        let next = match (fmt, p.as_slice()) {
            ("ini", [s, k]) => ini_set(&text, s, k, &vs, true),
            ("qini", [s, k]) => {
                let t = ini_set(&text, s, &format!("{k}\\default"), "false", false);
                ini_set(&t, s, k, &vs, false)
            }
            ("yaml", [t, k]) => yaml_set(&text, t, k, &vs),
            ("xml", p) => xml_set(&text, p, &vs).ok_or("That setting isn’t in the emulator’s settings file.")?,
            ("json", p) if !p.is_empty() => {
                let mut j: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));
                if !j.is_object() {
                    j = json!({});
                }
                let mut cur = &mut j;
                for k in &p[..p.len() - 1] {
                    if !cur[*k].is_object() {
                        cur[*k] = json!({});
                    }
                    cur = &mut cur[*k];
                }
                cur[p[p.len() - 1]] = value.clone();
                serde_json::to_string_pretty(&j).map_err(|e| e.to_string())?
            }
            _ => return Err("Unknown setting".into()),
        };
        texts.insert(full.clone(), next);
        changed.insert(full);
        out.push(value.clone());
    }
    for f in changed {
        if let Some(parent) = Path::new(&f).parent() {
            let _ = fs::create_dir_all(parent);
        }
        crate::util::atomic_write(Path::new(&f), &texts[&f])?;
    }
    Ok(Value::Array(out))
}

/* ------------------------------------------------------------------ */
/* What a picked program is                                            */
/* ------------------------------------------------------------------ */

pub async fn detect(id: &str, exe: &str) -> Value {
    let (id, exe) = (id.to_string(), exe.to_string());
    tauri::async_runtime::spawn_blocking(move || detect_sync(&id, &exe)).await.unwrap_or(Value::Null)
}

/// The emulator's game folders, as set in the emulator itself: (path, deep).
fn own_game_dirs(id: &str, user_dir: &str) -> Vec<(String, bool)> {
    let mut out = Vec::new();
    match id {
        "vita3k" => {
            let config = read(&join(&[user_dir, "config.yml"]));
            let pref = config.lines().find_map(|s| s.trim().strip_prefix("pref-path:"))
                .map(|s| serde_json::from_str::<String>(s.trim()).unwrap_or_else(|_| s.trim().trim_matches(['\'', '"']).to_string()))
                .filter(|s| !s.is_empty() && s != "~" && s != "null");
            let roots = match pref {
                Some(p) if Path::new(&p).is_absolute() => vec![p],
                Some(p) => vec![join(&[user_dir, &p])],
                None => vec![user_dir.to_string(), join(&[user_dir, "portable"]), join(&[&env("APPDATA"), "Vita3K", "Vita3K"])],
            };
            for root in roots {
                let p = join(&[&root, "ux0", "app"]);
                if is_dir(&p) {
                    out.push((p, false));
                    break;
                }
            }
        }
        "azahar" => {
            let text = read(&config_path(user_dir,"config/qt-config.ini"));
            let paths = crate::emulators::ini_section(&text, "UI");
            let count = paths.get(r"Paths\gamedirs\size").and_then(|v| v.parse::<usize>().ok()).unwrap_or(0).min(512);
            for i in 1..=count {
                let Some(p) = paths.get(&format!(r"Paths\gamedirs\{i}\path")) else { continue };
                let p = p.replace("%CITRA_USER_DIR%", user_dir);
                if Path::new(&p).is_absolute() {
                    let deep = paths.get(&format!(r"Paths\gamedirs\{i}\deep_scan")).is_some_and(|v| v == "true");
                    out.push((p, deep));
                }
            }
        }
        "duckstation" | "pcsx2" => {
            let file = if id == "pcsx2" { join(&[user_dir, "inis", "PCSX2.ini"]) } else { join(&[user_dir, "settings.ini"]) };
            let text = read(&file);
            out.extend(ini_all(&text, "GameList", "RecursivePaths").into_iter().map(|p| (p, true)));
            out.extend(ini_all(&text, "GameList", "Paths").into_iter().map(|p| (p, false)));
        }
        "dolphin" => {
            let text = read(&config_path(user_dir,"Config/Dolphin.ini"));
            let n: usize = ini_get(&text, "General", "ISOPaths").and_then(|v| v.parse().ok()).unwrap_or(0).min(256);
            let deep = ini_get(&text, "General", "RecursiveISOPaths").is_some_and(|v| v.eq_ignore_ascii_case("true"));
            out.extend((0..n).filter_map(|i| ini_get(&text, "General", &format!("ISOPath{i}"))).map(|p| (p, deep)));
        }
        "cemu" => {
            let text = read(&join(&[user_dir, "settings.xml"]));
            if let Some(gp) = xml_get_raw(&text, "GamePaths") {
                static ENTRY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<Entry>([^<]*)</Entry>").unwrap());
                out.extend(ENTRY.captures_iter(&gp).map(|c| (xml_unescape(c[1].trim()), true)));
            }
        }
        "shadps4" => {
            let j: Value = serde_json::from_str(&read(&join(&[user_dir, "config.json"]))).unwrap_or(Value::Null);
            for d in j["General"]["install_dirs"].as_array().cloned().unwrap_or_default() {
                let (p, on) = match &d {
                    Value::String(s) => (s.clone(), true),
                    o => (o["path"].as_str().unwrap_or("").to_string(), o["enabled"] != false),
                };
                if on && !p.is_empty() {
                    out.push((p, true));
                }
            }
        }
        "rpcs3" => {
            let games = join(&[user_dir, "games"]);
            if is_dir(&games) {
                out.push((games, true));
            }
        }
        _ => {}
    }
    out.into_iter().filter(|(p, _)| !p.trim().is_empty()).map(|(p, d)| (normalize(p.trim()), d)).collect()
}

fn xml_get_raw(text: &str, name: &str) -> Option<String> {
    let (a, b) = xml_inner(text, 0, text.len(), name)?;
    Some(text[a..b].to_string())
}

/// What the emulator needs from a real console, and whether it is there:
/// (code, folder). Codes: bios-ok / bios-missing / fw-ok / fw-missing / keys-ok / keys-missing.
fn system_files(id: &str, user_dir: &str) -> (Option<&'static str>, Option<String>) {
    let any_file = |dir: &str, min: u64, max: u64| -> bool {
        fs::read_dir(dir).map(|rd| rd.flatten().any(|e| e.metadata().is_ok_and(|m| m.is_file() && m.len() >= min && m.len() <= max))).unwrap_or(false)
    };
    match id {
        "duckstation" => {
            let text = read(&join(&[user_dir, "settings.ini"]));
            let d = ini_get(&text, "BIOS", "SearchDirectory").unwrap_or_else(|| "bios".into());
            let dir = if Path::new(&d).is_absolute() { d } else { join(&[user_dir, &d]) };
            // PS1 BIOS images are 512 KB (some 1 MB+ combined dumps too).
            (Some(if any_file(&dir, 512 * 1024, 4 * 1024 * 1024) { "bios-ok" } else { "bios-missing" }), Some(dir))
        }
        "pcsx2" => {
            let text = read(&join(&[user_dir, "inis", "PCSX2.ini"]));
            let d = ini_get(&text, "Folders", "Bios").unwrap_or_else(|| "bios".into());
            let dir = if Path::new(&d).is_absolute() { d } else { join(&[user_dir, &d]) };
            (Some(if any_file(&dir, 4 * 1024 * 1024, 16 * 1024 * 1024) { "bios-ok" } else { "bios-missing" }), Some(dir))
        }
        "rpcs3" => {
            let ok = is_file(&join(&[user_dir, "dev_flash", "vsh", "module", "vsh.self"]));
            (Some(if ok { "fw-ok" } else { "fw-missing" }), Some(join(&[user_dir, "dev_flash"])))
        }
        "cemu" => {
            let ok = is_file(&join(&[user_dir, "keys.txt"]));
            (Some(if ok { "keys-ok" } else { "keys-missing" }), Some(user_dir.to_string()))
        }
        _ => (None, None),
    }
}

pub fn detect_sync(id: &str, exe: &str) -> Value {
    let mut out = json!({ "exe": exe, "name": name_of(id), "userDir": null, "portable": false, "gameDirs": [], "system": null, "systemDir": null, "error": null, "started": false });
    if exe.is_empty() || (cfg!(windows) && !exe.to_lowercase().ends_with(".exe")) || !is_program(exe) {
        out["error"] = json!("The program isn’t there any more.");
        return out;
    }
    if let Some(other) = which_any(exe).filter(|w| *w != id) {
        out["error"] = json!(format!("This is {}, not {}.", name_of(other), name_of(id)));
        return out;
    }
    let Some((dir, portable)) = user_dir(id, exe) else {
        // Never started yet: it makes its folder the first time it runs.
        out["error"] = json!("Start it once so it makes its settings, then scan again.");
        return out;
    };
    out["userDir"] = json!(dir);
    out["portable"] = json!(portable);
    out["started"] = json!(config_files(id).iter().any(|f| is_file(&config_path(&dir, f))) || id == "kyty");
    out["gameDirs"] = Value::Array(own_game_dirs(id, &dir).into_iter().map(|(p, d)| json!({ "path": p, "deep": d, "own": true })).collect());
    let (sys, sys_dir) = system_files(id, &dir);
    out["system"] = json!(sys);
    out["systemDir"] = json!(sys_dir);
    out
}

/* ------------------------------------------------------------------ */
/* Reading games                                                       */
/* ------------------------------------------------------------------ */

fn u16le(b: &[u8], at: usize) -> u32 {
    b.get(at..at + 2).map(|s| u16::from_le_bytes([s[0], s[1]]) as u32).unwrap_or(0)
}

fn u32le(b: &[u8], at: usize) -> u32 {
    b.get(at..at + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]])).unwrap_or(0)
}

fn u32be(b: &[u8], at: usize) -> u32 {
    b.get(at..at + 4).map(|s| u32::from_be_bytes([s[0], s[1], s[2], s[3]])).unwrap_or(0)
}

fn read_at(f: &mut fs::File, at: u64, len: usize) -> Option<Vec<u8>> {
    f.seek(SeekFrom::Start(at)).ok()?;
    let mut buf = vec![0u8; len];
    let mut got = 0;
    while got < len {
        match f.read(&mut buf[got..]) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(_) => return None,
        }
    }
    buf.truncate(got);
    Some(buf)
}

/// A PARAM.SFO (PS3, PS4, PSP): its keys as text.
pub fn read_sfo(b: &[u8]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if b.len() < 20 || &b[0..4] != b"\0PSF" {
        return out;
    }
    let (keys, data, count) = (u32le(b, 8) as usize, u32le(b, 12) as usize, u32le(b, 16).min(512) as usize);
    if keys < 20 + count * 16 || keys > data || data > b.len() || u32le(b, 16) > 512 {
        return out;
    }
    for i in 0..count {
        let e = 20 + i * 16;
        let (koff, fmt, len, doff) = (u16le(b, e) as usize, u16le(b, e + 2), u32le(b, e + 4) as usize, u32le(b, e + 12) as usize);
        let Some(kb) = b.get(keys + koff..data) else { continue };
        let Some(end) = kb.iter().position(|&c| c == 0).filter(|n| (1..=128).contains(n)) else { continue };
        if (fmt == 0x0404 && len != 4) || len > 65536 { continue; }
        let key = String::from_utf8_lossy(&kb[..end]).into_owned();
        let Some(v) = b.get(data + doff..data + doff + len) else { continue };
        let val = if fmt == 0x0404 { u32le(v, 0).to_string() } else { String::from_utf8_lossy(v).trim_end_matches('\0').trim().to_string() };
        out.insert(key, val);
    }
    out
}

fn sfo_file(p: &str) -> HashMap<String, String> {
    fs::File::open(p).ok().and_then(|mut f| read_at(&mut f, 0, 64 * 1024)).map(|b| read_sfo(&b)).unwrap_or_default()
}

/// "SLUS_203.12" / "SCUS94426" -> "SLUS-20312".
fn tidy_serial(s: &str) -> Option<String> {
    static SER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^([A-Z]{4})[_\-]?(\d{3})\.?(\d{2})$").unwrap());
    let c = SER.captures(s.trim())?;
    Some(format!("{}-{}{}", c[1].to_uppercase(), &c[2], &c[3]))
}

/// The serial from a PS1/PS2 disc image's SYSTEM.CNF (plain .iso, or raw
/// 2352-byte .bin): (serial, is PS2).
fn disc_serial(path: &str) -> Option<(String, bool)> {
    let mut f = fs::File::open(path).ok()?;
    let head = read_at(&mut f, 0, 16)?;
    let raw = head.len() == 16 && head[0] == 0 && head[1..11].iter().all(|&b| b == 0xff) && head[11] == 0;
    let (size, off) = if raw { (2352u64, if head[15] == 1 { 16 } else { 24 }) } else { (2048u64, 0) };
    let sector = |f: &mut fs::File, lba: u64| read_at(f, lba * size + off, 2048);
    let pvd = sector(&mut f, 16)?;
    if pvd.get(1..6) != Some(b"CD001") {
        return None;
    }
    let (root, root_len) = (u32le(&pvd, 156 + 2) as u64, (u32le(&pvd, 156 + 10) as u64).min(64 * 2048));
    let mut found = None;
    'outer: for s in 0..root_len.div_ceil(2048) {
        let Some(dir) = sector(&mut f, root + s) else { break };
        let mut i = 0;
        while i < dir.len() {
            let len = dir[i] as usize;
            if len == 0 {
                break;
            }
            let nlen = dir.get(i + 32).copied().unwrap_or(0) as usize;
            let name = dir.get(i + 33..i + 33 + nlen).map(|n| String::from_utf8_lossy(n).to_uppercase()).unwrap_or_default();
            if name == "SYSTEM.CNF;1" || name == "SYSTEM.CNF" {
                found = Some((u32le(&dir, i + 2) as u64, (u32le(&dir, i + 10) as usize).min(4096)));
                break 'outer;
            }
            i += len;
        }
    }
    let (lba, len) = found?;
    let cnf = sector(&mut f, lba)?;
    let text = String::from_utf8_lossy(&cnf[..len.min(cnf.len())]).into_owned();
    static BOOT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?im)^\s*BOOT(2?)\s*=\s*cdrom0?:\\?([A-Z]{4}[_\-]\d{3}\.\d{2})").unwrap());
    let c = BOOT.captures(&text)?;
    Some((tidy_serial(&c[2])?, &c[1] == "2"))
}

/// The files a .cue or .m3u refers to (by name, lower-case) — not games of their own.
fn referenced(path: &str) -> Vec<String> {
    let text = read(path);
    let ext = crate::util::extname(path);
    static FILE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?im)^\s*FILE\s+"?([^"\r\n]+?)"?\s+\w+\s*$"#).unwrap());
    let dir = dirname(path);
    let names: Vec<String> = if ext == ".cue" {
        FILE.captures_iter(&text).map(|c| c[1].trim().to_string()).collect()
    } else {
        text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')).map(str::to_string).collect()
    };
    names.into_iter().map(|n| normalize(&join(&[&dir, &n])).to_lowercase()).collect()
}

/// Serial for a PS1/PS2 game file, if it can be read.
fn ps_serial(path: &str) -> Option<(String, bool)> {
    match crate::util::extname(path).as_str() {
        ".iso" | ".bin" | ".img" => disc_serial(path),
        ".cue" | ".m3u" => {
            let first = referenced(path).into_iter().next()?;
            let ext = crate::util::extname(&first);
            if ext == ".cue" || ext == ".m3u" {
                return None;
            }
            ps_serial(&first)
        }
        ".pbp" => {
            let mut f = fs::File::open(path).ok()?;
            let head = read_at(&mut f, 0, 40)?;
            if head.get(0..4) != Some(b"\0PBP") {
                return None;
            }
            let (a, b) = (u32le(&head, 8) as u64, u32le(&head, 12) as u64);
            let sfo = read_at(&mut f, a, (b.saturating_sub(a)).min(64 * 1024) as usize)?;
            let keys = read_sfo(&sfo);
            Some((tidy_serial(keys.get("DISC_ID")?)?, false))
        }
        _ => None,
    }
}

/// A GameCube / Wii disc's ID and internal name: (id6, name, "gc" | "wii").
fn disc_header(path: &str) -> Option<(String, String, &'static str)> {
    let mut f = fs::File::open(path).ok()?;
    let head = read_at(&mut f, 0, 0x200 + 0x80)?;
    let at = match head.get(0..4)? {
        b"RVZ\x01" | b"WIA\x01" => 0x58,
        b"WBFS" => 0x200,
        b"CISO" => {
            let d = read_at(&mut f, 0x8000, 0x80)?;
            return header_fields(&d, 0);
        }
        _ => 0,
    };
    header_fields(&head, at)
}

fn header_fields(b: &[u8], at: usize) -> Option<(String, String, &'static str)> {
    let h = b.get(at..at + 0x80)?;
    let id: String = h[0..6].iter().map(|&c| c as char).collect();
    if !id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let kind = if u32be(h, 0x18) == 0x5D1C_9EA3 {
        "wii"
    } else if u32be(h, 0x1C) == 0xC233_9F3D {
        "gc"
    } else {
        return None;
    };
    let raw = &h[0x20..0x60];
    let name = String::from_utf8_lossy(&raw[..raw.iter().position(|&c| c == 0).unwrap_or(raw.len())]).trim().to_string();
    Some((id, name, kind))
}

/// A Wii U game folder's meta.xml: (title ID, English name).
fn wiiu_meta(dir: &str) -> (Option<String>, Option<String>) {
    let text = read(&join(&[dir, "meta", "meta.xml"]));
    static TID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<title_id[^>]*>([0-9A-Fa-f]{16})</title_id>").unwrap());
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<longname_en[^>]*>(.*?)</longname_en>").unwrap());
    let tid = TID.captures(&text).map(|c| c[1].to_uppercase());
    let name = NAME.captures(&text).map(|c| tidy_name(&xml_unescape(&c[1].replace(['\n', '\r'], " ")))).filter(|n| !n.is_empty());
    (tid, name)
}

/// The game names an emulator ships with: serial -> (name, details).
struct NameDb {
    text: String,
    kind: &'static str,
}

impl NameDb {
    fn load(id: &str, exe: &str) -> Option<NameDb> {
        let dir = dirname(exe);
        let (file, kind) = match id {
            "pcsx2" => (join(&[&dir, "resources", "GameIndex.yaml"]), "yaml"),
            "duckstation" => (join(&[&dir, "resources", "gamedb.yaml"]), "yaml"),
            "dolphin" => (join(&[&dir, "Sys", "wiitdb-en.txt"]), "tdb"),
            _ => return None,
        };
        let text = read(&file);
        (!text.is_empty()).then_some(NameDb { text, kind })
    }

    /// (name, publisher, developer, release date, genre).
    fn lookup(&self, key: &str) -> Option<(String, Value)> {
        if self.kind == "tdb" {
            let needle = format!("\n{key} = ");
            let at = self.text.find(&needle)? + needle.len();
            let end = self.text[at..].find(['\r', '\n']).map(|e| at + e).unwrap_or(self.text.len());
            return Some((self.text[at..end].trim().to_string(), Value::Null));
        }
        let needle = format!("\n{key}:");
        let at = self.text.find(&needle)? + needle.len();
        let mut fields: HashMap<String, String> = HashMap::new();
        for line in self.text[at..].lines().skip(1) {
            if !line.starts_with(' ') && !line.trim().is_empty() {
                break;
            }
            let t = line.trim();
            if let Some((k, v)) = t.split_once(':') {
                let v = v.trim();
                if !v.is_empty() {
                    fields.entry(k.trim().to_string()).or_insert_with(|| ini_unquote(v).replace("\\\"", "\""));
                }
            }
        }
        let name = fields.get("name-en").or_else(|| fields.get("name")).cloned()?;
        // DuckStation's names keep the other title in brackets: "'98 Koshien (aka '98 Koushien)".
        static AKA: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*\(aka [^)]*\)").unwrap());
        let name = AKA.replace_all(&name, "").to_string();
        let meta = json!({
            "title": name,
            "description": "",
            "developer": fields.get("developer").cloned().unwrap_or_default(),
            "publisher": fields.get("publisher").cloned().unwrap_or_default(),
            "franchise": "",
            "genres": fields.get("genre").map(|g| json!(g.split(" / ").map(str::trim).collect::<Vec<_>>())).unwrap_or(json!([])),
            "released": fields.get("releaseDate").and_then(|d| crate::metadata::parse_date_ms(d)),
        });
        Some((name, meta))
    }
}

const PS1_EXT: [&str; 9] = [".cue", ".chd", ".pbp", ".m3u", ".ecm", ".iso", ".bin", ".img", ".mds"];
const PS2_EXT: [&str; 12] = [".iso", ".chd", ".cso", ".zso", ".gz", ".bin", ".img", ".mdf", ".nrg", ".cue", ".elf", ".m3u"];
const NINTENDO_EXT: [&str; 11] = [".iso", ".gcm", ".rvz", ".wia", ".wbfs", ".ciso", ".gcz", ".tgc", ".dol", ".elf", ".wad"];
const WIIU_EXT: [&str; 4] = [".wua", ".wud", ".wux", ".rpx"];

/// What's in a folder for this emulator: ROM files, or game folders (PS3,
/// PS4, Wii U), which aren't looked into further.
enum Found {
    File(String),
    Folder(String),
}

fn is_game_folder(id: &str, dir: &str) -> bool {
    match id {
        "rpcs3" => is_file(&join(&[dir, "PS3_GAME", "PARAM.SFO"])) || (is_file(&join(&[dir, "PARAM.SFO"])) && is_dir(&join(&[dir, "USRDIR"]))),
        // Add-ons can have only metadata. Classify them without descending
        // through thousands of content files and exhausting the scan budget.
        "shadps4" | "kyty" => is_file(&join(&[dir, "sce_sys", "param.sfo"])),
        "vita3k" => is_file(&join(&[dir, "eboot.bin"])) && is_file(&join(&[dir, "sce_sys", "param.sfo"])),
        "cemu" => is_dir(&join(&[dir, "code"])) && is_file(&join(&[dir, "meta", "meta.xml"])),
        _ => false,
    }
}

fn walk(id: &str, dir: &str, deep: bool, depth: u32, budget: &mut u32, out: &mut Vec<Found>) {
    if *budget > 40000 { return; }
    if is_game_folder(id, dir) {
        out.push(Found::Folder(dir.to_string()));
        return;
    }
    let exts: &[&str] = match id {
        "duckstation" => &PS1_EXT,
        "pcsx2" => &PS2_EXT,
        "dolphin" => &NINTENDO_EXT,
        "azahar" => &[".3ds", ".cci", ".cxi", ".3dsx", ".zcci", ".bcci", ".z3dsx"],
        "cemu" => &WIIU_EXT,
        _ => &[],
    };
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut subdirs = Vec::new();
    for e in rd.flatten() {
        *budget += 1;
        if *budget > 40000 {
            return;
        }
        let Ok(name) = e.file_name().into_string() else { continue };
        let full = join(&[dir, &name]);
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_file() && exts.contains(&crate::util::extname(&name).as_str()) {
            out.push(Found::File(full));
        } else if ft.is_dir() && !name.starts_with('.') && !name.starts_with('$') {
            subdirs.push(full);
        }
    }
    // Game folders are looked for a level or two down even without a deep scan (PS3/PS4/Wii U).
    let folder_based = matches!(id, "rpcs3" | "shadps4" | "kyty" | "cemu" | "vita3k");
    for sub in subdirs {
        if *budget > 40000 { break; }
        if (deep && depth < 6) || (folder_based && depth < 2) {
            walk(id, &sub, deep, depth + 1, budget, out);
        }
    }
}

fn quote(p: &str) -> String {
    #[cfg(target_os = "linux")]
    return glib::shell_quote(p).to_string_lossy().into_owned();
    #[cfg(windows)]
    format!("\"{p}\"")
}

/// How the launcher starts a game (exe, its arguments).
fn launch_args(id: &str, exe: &str, rom: &str, fullscreen: bool) -> String {
    match id {
        "duckstation" | "pcsx2" => format!("-batch{} -- {}", if fullscreen { " -fullscreen" } else { "" }, quote(rom)),
        "rpcs3" => format!("--no-gui{} {}", if fullscreen { " --fullscreen" } else { "" }, quote(rom)),
        "shadps4" => format!("-g {} -f {}", quote(rom), fullscreen),
        "vita3k" => format!("{}-r {}", if fullscreen { "-F " } else { "" }, quote(rom)),
        "azahar" => format!("{} {}", if fullscreen { "--fullscreen" } else { "--windowed" }, quote(rom)),
        "kyty" => quote(&join(&[&dirname(exe), KYTY_SCRIPT])),
        "dolphin" => format!("-b -C Dolphin.Display.Fullscreen={} -e {}", if fullscreen { "True" } else { "False" }, quote(rom)),
        "cemu" => format!("-g {}{}", quote(rom), if fullscreen { " -f" } else { "" }),
        _ => quote(rom),
    }
}

const KYTY_SCRIPT: &str = "kyty_run.lua";

fn first_rpx(dir: &str) -> Option<String> {
    let code = join(&[dir, "code"]);
    fs::read_dir(&code).ok()?.flatten().filter_map(|e| e.file_name().into_string().ok()).find(|n| n.to_lowercase().ends_with(".rpx")).map(|n| join(&[&code, &n]))
}

/// RPCS3's dev_hdd0 (config/vfs.yml, "$(EmulatorDir)" being its own folder).
pub(crate) fn rpcs3_hdd0(user_dir: &str) -> String {
    let text = read(&config_path(user_dir,"config/vfs.yml"));
    let line = text.lines().find(|l| l.trim_start().starts_with("/dev_hdd0/:")).map(|l| l.split_once(':').map(|x| x.1).unwrap_or("").trim().trim_matches('"').to_string());
    match line.filter(|l| !l.is_empty()) {
        Some(p) => normalize(&p.replace("$(EmulatorDir)", &format!("{user_dir}{}", std::path::MAIN_SEPARATOR))),
        None => join(&[user_dir, "dev_hdd0"]),
    }
}

/// The emulator's games for the library -> (info, games).
pub async fn scan(id: &str, conf: &Value) -> Result<(Option<Value>, Vec<Value>), String> {
    let (id, conf) = (id.to_string(), conf.clone());
    tauri::async_runtime::spawn_blocking(move || scan_sync(&id, &conf)).await.map_err(|e| e.to_string())
}

pub fn scan_sync(id: &str, conf: &Value) -> (Option<Value>, Vec<Value>) {
    let exe = resolve_exe(id, conf["exe"].as_str().unwrap_or(""));
    if exe.is_empty() {
        return (None, Vec::new());
    }
    let info = detect_sync(id, &exe);
    let Some(user_dir) = info["userDir"].as_str().map(str::to_string) else { return (Some(info), Vec::new()) };
    let fullscreen = conf["fullscreen"] != false;
    let mut dirs: Vec<(String, bool)> = info["gameDirs"].as_array().cloned().unwrap_or_default().iter().map(|d| (d["path"].as_str().unwrap_or("").to_string(), d["deep"] == true)).collect();
    for d in conf["dirs"].as_array().cloned().unwrap_or_default() {
        if let Some(p) = d.as_str().filter(|p| !p.is_empty()) {
            dirs.push((normalize(p), true));
        }
    }
    let mut found: Vec<Found> = Vec::new();
    #[cfg(windows)]
    let mut limited = 0;
    let mut seen_dirs = HashSet::new();
    // An explicitly added folder may also be a non-recursive emulator entry.
    dirs.sort_by_key(|(_, deep)| !*deep);
    for (d, deep) in &dirs {
        if seen_dirs.insert(d.to_lowercase()) {
            let mut budget = 0;
            walk(id, d, *deep, 0, &mut budget, &mut found);
            #[cfg(windows)]
            if budget > 40000 { limited += 1; }
        }
    }
    // Games the emulator installed itself: RPCS3's dev_hdd0 and its list of disc games, Cemu's MLC.
    if id == "rpcs3" {
        let hdd = join(&[&rpcs3_hdd0(&user_dir), "game"]);
        if let Ok(rd) = fs::read_dir(&hdd) {
            found.extend(rd.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).filter_map(|e| e.file_name().into_string().ok()).map(|n| Found::Folder(join(&[&hdd, &n]))));
        }
        for line in read(&config_path(&user_dir,"config/games.yml")).lines() {
            if let Some((_, p)) = line.split_once(": ") {
                let p = p.trim().trim_matches('"');
                if !p.is_empty() && is_dir(p) {
                    found.push(Found::Folder(normalize(p)));
                }
            }
        }
    }
    if id == "cemu" {
        let text = read(&join(&[&user_dir, "settings.xml"]));
        let mlc = xml_get(&text, &["mlc_path"]).filter(|m| !m.is_empty()).unwrap_or_else(|| join(&[&user_dir, "mlc01"]));
        let titles = join(&[&mlc, "usr", "title", "00050000"]);
        if let Ok(rd) = fs::read_dir(&titles) {
            found.extend(rd.flatten().filter_map(|e| e.file_name().into_string().ok()).map(|n| Found::Folder(join(&[&titles, &n]))));
        }
    }

    // Files that other files bring in (a .cue's tracks, an .m3u's discs) aren't games of their own.
    let mut skip: HashSet<String> = HashSet::new();
    for f in &found {
        if let Found::File(p) = f {
            if matches!(crate::util::extname(p).as_str(), ".cue" | ".m3u") {
                skip.extend(referenced(p));
            }
        }
    }
    let db = NameDb::load(id, &exe);
    let platform = platform_of(id);
    let name = name_of(id);
    let mut games = Vec::new();
    let mut seen = HashSet::new();
    let mut extras: HashMap<String, Vec<Value>> = HashMap::new();
    let mut reasons = HashMap::<&str, usize>::new();
    let mut ps_dirs = HashSet::new();
    let mut reject = |reason| *reasons.entry(reason).or_default() += 1;
    for f in found {
        let mut g = Map::new();
        let (path, launch_path, game_name, key, plat): (String, String, String, Option<String>, String);
        let mut local_art = Map::new();
        let mut meta = Value::Null;
        match f {
            Found::File(p) => {
                if skip.contains(&normalize(&p).to_lowercase()) {
                    continue;
                }
                let mut nm = crate::emulators::name_from_rom(&p);
                let mut k = None;
                let mut pl = platform.to_string();
                match id {
                    "duckstation" | "pcsx2" => {
                        if let Some((serial, ps2)) = ps_serial(&p) {
                            // The other console's disc in the same folder.
                            if ps2 != (id == "pcsx2") {
                                continue;
                            }
                            if let Some((n, m)) = db.as_ref().and_then(|d| d.lookup(&serial)) {
                                nm = n;
                                meta = m;
                            }
                            k = Some(serial);
                        }
                    }
                    "dolphin" => {
                        if let Some((gid, inner, kind)) = disc_header(&p) {
                            pl = kind.to_string();
                            if let Some((n, _)) = db.as_ref().and_then(|d| d.lookup(&gid)) {
                                nm = n;
                            } else if !inner.is_empty() && nm.is_empty() {
                                nm = tidy_name(&inner);
                            }
                            k = Some(gid);
                        } else if crate::util::extname(&p) == ".wad" {
                            pl = "wii".into();
                        }
                    }
                    _ => {}
                }
                path = p.clone();
                launch_path = p;
                game_name = nm;
                key = k;
                plat = pl;
            }
            Found::Folder(dir) => match id {
                "rpcs3" => {
                    let (sfo, eboot) = if is_file(&join(&[&dir, "PS3_GAME", "PARAM.SFO"])) {
                        (join(&[&dir, "PS3_GAME", "PARAM.SFO"]), join(&[&dir, "PS3_GAME", "USRDIR", "EBOOT.BIN"]))
                    } else {
                        (join(&[&dir, "PARAM.SFO"]), join(&[&dir, "USRDIR", "EBOOT.BIN"]))
                    };
                    let keys = sfo_file(&sfo);
                    // Games only: not game data, patches or add-ons.
                    let cat = keys.get("CATEGORY").map(String::as_str).unwrap_or("");
                    if !matches!(cat, "HG" | "DG" | "") || !is_file(&eboot) {
                        continue;
                    }
                    let base = dirname(&sfo);
                    for (k, f) in [("capsule", "ICON0.PNG"), ("hero", "PIC1.PNG")] {
                        let p = join(&[&base, f]);
                        if is_file(&p) {
                            local_art.insert(k.into(), json!(p));
                        }
                    }
                    path = dir.clone();
                    launch_path = eboot;
                    game_name = keys.get("TITLE").map(|t| tidy_name(&t.replace(['\n', '\r'], " "))).filter(|t| !t.is_empty()).unwrap_or_else(|| basename(&dir));
                    key = keys.get("TITLE_ID").cloned().filter(|t| !t.is_empty());
                    plat = platform.into();
                }
                "vita3k" => {
                    let keys = sfo_file(&join(&[&dir, "sce_sys", "param.sfo"]));
                    let Some(tid) = keys.get("TITLE_ID") else { continue };
                    // Vita3K -r resolves an installed app by ID under ux0/app.
                    if !tid.eq_ignore_ascii_case(&basename(&dir)) || tid.len() != 9 || !tid.bytes().all(|c| c.is_ascii_alphanumeric())
                        || tid.starts_with("CUSA") || tid.starts_with("PPSA") || keys.get("CATEGORY").is_some_and(|c| c != "gd" && c != "gda") {
                        continue;
                    }
                    if Path::new(&dir).parent().is_some_and(|p| p.ends_with("patch") || p.ends_with("addcont")) { continue; }
                    for (k, f) in [("grid", "icon0.png"), ("hero", "pic0.png")] {
                        let p = join(&[&dir, "sce_sys", f]);
                        if is_file(&p) { local_art.insert(k.into(), json!(p)); }
                    }
                    path = dir;
                    game_name = keys.get("TITLE").map(|t| tidy_name(&t.replace(['\n', '\r'], " "))).filter(|t| !t.is_empty()).unwrap_or_else(|| tid.clone());
                    key = Some(tid.clone());
                    launch_path = tid.clone();
                    plat = platform.into();
                }
                "shadps4" | "kyty" => {
                    if !ps_dirs.insert(dir.to_lowercase()) { continue; }
                    let keys = sfo_file(&join(&[&dir, "sce_sys", "param.sfo"]));
                    let cat = keys.get("CATEGORY").map(|c| c.to_lowercase()).unwrap_or_default();
                    let tid = keys.get("TITLE_ID").map(|v| v.to_ascii_uppercase()).filter(|v| !v.is_empty());
                    if keys.is_empty() || (tid.is_none() && cat.is_empty()) {
                        reject("invalidMetadata");
                        continue;
                    }
                    if tid.as_deref().is_some_and(|s| s.starts_with("PPSA") && id == "shadps4" || s.starts_with("PCS") || s.starts_with("VIT")) {
                        reject("wrongPlatform");
                        continue;
                    }
                    let folder = basename(&dir).to_lowercase();
                    let update = cat.starts_with("gp") || (cat.is_empty() && (folder.ends_with("-update") || folder.ends_with("-patch")));
                    if update || cat == "ac" {
                        reject(if update { "updates" } else { "addOns" });
                        if let Some(tid) = tid {
                            extras.entry(tid).or_default().push(json!({
                                "category": cat, "version": keys.get("APP_VER"), "contentId": keys.get("CONTENT_ID")
                            }));
                        }
                        continue;
                    }
                    if !is_file(&join(&[&dir, "eboot.bin"])) {
                        reject("missingExecutable");
                        continue;
                    }
                    // Kyty can also run PS4 software. The selected emulator
                    // alone must not relabel an identified PS4 title as PS5.
                    let ps4 = tid.as_deref().is_some_and(|s| s.starts_with("CUSA"));
                    g.insert("psContent".into(), json!({
                        "category": cat, "version": keys.get("APP_VER"), "systemVersion": keys.get("SYSTEM_VER"),
                        "contentId": keys.get("CONTENT_ID"), "related": []
                    }));
                    for (k, f) in [("grid", "icon0.png"), ("hero", "pic1.png"), ("banner", "pic0.png")] {
                        let p = join(&[&dir, "sce_sys", f]);
                        if is_file(&p) {
                            local_art.insert(k.into(), json!(p));
                        }
                    }
                    path = dir.clone();
                    launch_path = join(&[&dir, "eboot.bin"]);
                    game_name = keys.get("TITLE").map(|t| tidy_name(&t.replace(['\n', '\r'], " "))).filter(|t| !t.is_empty()).unwrap_or_else(|| basename(&dir));
                    key = tid;
                    plat = if ps4 { "ps4" } else { platform }.into();
                }
                "cemu" => {
                    let Some(rpx) = first_rpx(&dir) else { continue };
                    let (tid, nm) = wiiu_meta(&dir);
                    // Base games only (updates and add-ons are 0005000E / 0005000C).
                    if tid.as_deref().is_some_and(|t| !t.starts_with("00050000")) {
                        continue;
                    }
                    path = dir.clone();
                    launch_path = rpx;
                    game_name = nm.unwrap_or_else(|| crate::emulators::name_from_rom(&dir));
                    key = tid;
                    plat = platform.into();
                }
                _ => continue,
            },
        }
        // Keep existing Kyty IDs stable so local artwork, play time and
        // custom arguments survive a corrected platform label.
        let id_prefix = if id == "kyty" { platform } else { &plat };
        let gid = match &key {
            Some(k) => format!("{id_prefix}-{}", k.to_lowercase().replace(['_', ' '], "-")),
            None => hash_id(&plat, &path),
        };
        if !seen.insert(gid.clone()) {
            reject("duplicate");
            continue;
        }
        g.insert("id".into(), json!(gid));
        g.insert("name".into(), json!(if game_name.is_empty() { basename(&path) } else { game_name }));
        g.insert("source".into(), json!("emulator"));
        g.insert("platform".into(), json!(plat));
        g.insert("emu".into(), json!(id));
        g.insert("emulator".into(), json!(name));
        g.insert("titleId".into(), json!(key));
        g.insert("path".into(), json!(path));
        g.insert("exe".into(), json!(exe));
        g.insert("launch".into(), json!({ "type": "exe", "target": exe, "args": launch_args(id, &exe, &launch_path, fullscreen), "cwd": dirname(&exe) }));
        if id == "kyty" {
            g.insert("eboot".into(), json!(launch_path));
        }
        g.insert("localArt".into(), Value::Object(local_art));
        if !meta.is_null() {
            g.insert("emuMeta".into(), meta);
        }
        games.push(Value::Object(g));
    }
    if matches!(id, "shadps4" | "kyty") {
        for game in &mut games {
            if let Some(related) = game["titleId"].as_str().and_then(|tid| extras.remove(tid)) {
                game["psContent"]["related"] = Value::Array(related);
            }
        }
        #[cfg(windows)]
        if crate::debug::on() {
            crate::debug::note("emulatorScan", json!({
                "emulator": id, "metadataFolders": ps_dirs.len(), "games": games.len(),
                "skipped": reasons, "unmatchedContent": extras.values().map(Vec::len).sum::<usize>(),
                "scanLimitedFolders": limited
            }));
        }
    }
    (Some(info), games)
}

/* ------------------------------------------------------------------ */
/* Right before a game starts                                          */
/* ------------------------------------------------------------------ */

/// Kyty starts a game from a Lua script, as its own launcher writes it.
pub fn write_kyty_script(exe: &str, conf: &Value, game_dir: &str) -> Result<(), String> {
    let opts = &conf["opts"];
    let (w, h) = match opts["resolution"].as_str().unwrap_or("1920x1080") {
        "1280x720" => (1280, 720),
        _ => (1920, 1080),
    };
    let neo = opts["neo"] == true;
    let slash = |p: &str| p.replace('\\', "/").replace('\'', "\\'");
    let mut s = String::new();
    s.push_str("local cfg = {\n");
    s.push_str(&format!("\t ScreenWidth = {w};\n\t ScreenHeight = {h};\n\t Neo = {neo};\n"));
    s.push_str("\t VulkanValidationEnabled = false;\n\t ShaderValidationEnabled = false;\n\t ShaderOptimizationType = 'Performance';\n");
    s.push_str("\t ShaderLogDirection = 'Silent';\n\t ShaderLogFolder = '_Shaders';\n\t CommandBufferDumpEnabled = false;\n\t CommandBufferDumpFolder = '_Buffers';\n");
    s.push_str("\t PrintfDirection = 'Silent';\n\t PrintfOutputFile = '_kyty.txt';\n\t ProfilerDirection = 'None';\n\t ProfilerOutputFile = '_profile.prof';\n\t SpirvDebugPrintfEnabled = false;\n}\n");
    s.push_str("kyty_init(cfg);\n");
    s.push_str(&format!("kyty_mount('{}', '/app0');\n", slash(game_dir)));
    s.push_str(&format!("kyty_load_param_sfo('{}');\n", slash(&join(&[game_dir, "sce_sys", "param.sfo"]))));
    s.push_str("kyty_load_elf('/app0/eboot.bin');\n");
    // The game's own modules, as Kyty's launcher picks them (sce_module\*.prx).
    if let Ok(rd) = fs::read_dir(join(&[game_dir, "sce_module"])) {
        let mut mods: Vec<String> = rd.flatten().filter_map(|e| e.file_name().into_string().ok()).filter(|n| n.to_lowercase().ends_with(".prx") || n.to_lowercase().ends_with(".sprx")).collect();
        mods.sort();
        for m in mods {
            s.push_str(&format!("kyty_load_elf('/app0/sce_module/{}');\n", slash(&m)));
        }
    }
    s.push_str("kyty_load_symbols_all();\nkyty_execute();\n");
    crate::util::atomic_write(Path::new(&join(&[&dirname(exe), KYTY_SCRIPT])), s)
}

/// A player's controller as the emulator will see it.
pub struct Seat {
    /// XInput-style (an Xbox pad, or the launcher's virtual Xbox 360 pad).
    pub xinput: bool,
    /// "dualsense" / "dualshock4" for PlayStation pads.
    pub ps: &'static str,
    /// Its number among the pads of its kind (XInput slot, n-th DualSense…).
    pub index: usize,
    /// Its number among all pads (SDL's player index).
    pub sdl: usize,
}

/// Point the players at their controllers in the emulator's settings: Some(seat),
/// or None for "not connected". Players not in the map stay as they are.
pub fn write_players(id: &str, user_dir: &str, players: &[(usize, Option<Seat>)]) -> Result<(), String> {
    if players.is_empty() {
        return Ok(());
    }
    match id {
        "duckstation" | "pcsx2" => {
            let file = if id == "pcsx2" { join(&[user_dir, "inis", "PCSX2.ini"]) } else { join(&[user_dir, "settings.ini"]) };
            let mut text = read(&file);
            backup(&file, &text);
            for (n, seat) in players {
                let sec = format!("Pad{}", n + 1);
                match seat {
                    None => text = ini_set(&text, &sec, "Type", "None", true),
                    Some(s) => {
                        text = ini_set(&text, &sec, "Type", if id == "pcsx2" { "DualShock2" } else { "AnalogController" }, true);
                        let dev = format!("SDL-{}", s.sdl);
                        for (k, b) in PS_SDL {
                            text = ini_set(&text, &sec, k, &format!("{dev}/{b}"), true);
                        }
                    }
                }
            }
            if id == "duckstation" {
                text = ini_set(&text, "InputSources", "SDL", "true", true);
            }
            crate::util::atomic_write(Path::new(&file), text)
        }
        "dolphin" => {
            let pads = join(&[user_dir, "Config", "GCPadNew.ini"]);
            let core = config_path(user_dir,"Config/Dolphin.ini");
            let (mut text, mut ctext) = (read(&pads), read(&core));
            backup(&pads, &text);
            for (n, seat) in players {
                let sec = format!("GCPad{}", n + 1);
                ctext = ini_set(&ctext, "Core", &format!("SIDevice{n}"), if seat.is_some() { "6" } else { "0" }, true);
                let Some(s) = seat else { continue };
                let (dev, map): (String, &[(&str, &str)]) = if s.xinput {
                    (format!("XInput/{}/Gamepad", s.index), &DOLPHIN_XINPUT)
                } else {
                    let nm = if s.ps == "dualsense" { "DualSense Wireless Controller" } else { "PS4 Controller" };
                    (format!("SDL/{}/{nm}", s.index), &DOLPHIN_SDL)
                };
                text = ini_set(&text, &sec, "Device", &dev, true);
                for (k, b) in map {
                    text = ini_set(&text, &sec, k, &format!("`{b}`"), true);
                }
            }
            crate::util::atomic_write(Path::new(&pads), text)?;
            crate::util::atomic_write(Path::new(&core), ctext)
        }
        "rpcs3" => {
            let file = join(&[user_dir, "config", "input_configs", "global", "Default.yml"]);
            let text = read(&file);
            backup(&file, &text);
            // The file's top-level blocks ("Player 1 Input:" …), the chosen players' replaced.
            let mut blocks: Vec<(String, Vec<String>)> = Vec::new();
            for line in lines_of(&text) {
                if !line.is_empty() && !line.starts_with(' ') {
                    blocks.push((line.trim_end().to_string(), Vec::new()));
                } else if let Some(b) = blocks.last_mut() {
                    if !line.trim().is_empty() {
                        b.1.push(line);
                    }
                }
            }
            for (n, seat) in players {
                let head = format!("Player {} Input:", n + 1);
                let body = rpcs3_player(seat.as_ref());
                match blocks.iter_mut().find(|b| b.0 == head) {
                    Some(b) => b.1 = body,
                    None => blocks.push((head, body)),
                }
            }
            blocks.sort_by_key(|b| b.0.strip_prefix("Player ").and_then(|r| r.split(' ').next()).and_then(|n| n.parse::<u32>().ok()).unwrap_or(99));
            let mut out = String::new();
            for (head, body) in blocks {
                out.push_str(&head);
                out.push('\n');
                for l in body {
                    out.push_str(&l);
                    out.push('\n');
                }
            }
            if let Some(parent) = Path::new(&file).parent() {
                let _ = fs::create_dir_all(parent);
            }
            crate::util::atomic_write(Path::new(&file), out)
        }
        _ => Ok(()),
    }
}

/// One copy of the file as it was before the launcher first changed it.
fn backup(file: &str, text: &str) {
    let b = format!("{file}.launcher-backup");
    if !text.is_empty() && !Path::new(&b).exists() {
        let _ = fs::write(&b, text);
    }
}

/// PS1/PS2 pad: binding names in PCSX2 and DuckStation (SDL game controller layout).
const PS_SDL: [(&str, &str); 26] = [
    ("Up", "DPadUp"),
    ("Right", "DPadRight"),
    ("Down", "DPadDown"),
    ("Left", "DPadLeft"),
    ("Triangle", "FaceNorth"),
    ("Circle", "FaceEast"),
    ("Cross", "FaceSouth"),
    ("Square", "FaceWest"),
    ("Select", "Back"),
    ("Start", "Start"),
    ("L1", "LeftShoulder"),
    ("L2", "+LeftTrigger"),
    ("R1", "RightShoulder"),
    ("R2", "+RightTrigger"),
    ("L3", "LeftStick"),
    ("R3", "RightStick"),
    ("Analog", "Guide"),
    ("LUp", "-LeftY"),
    ("LRight", "+LeftX"),
    ("LDown", "+LeftY"),
    ("LLeft", "-LeftX"),
    ("RUp", "-RightY"),
    ("RRight", "+RightX"),
    ("RDown", "+RightY"),
    ("RLeft", "-RightX"),
    ("LargeMotor", "LargeMotor"),
];

/// GameCube pad on Dolphin's XInput device.
const DOLPHIN_XINPUT: [(&str, &str); 23] = [
    ("Buttons/A", "Button A"),
    ("Buttons/B", "Button B"),
    ("Buttons/X", "Button X"),
    ("Buttons/Y", "Button Y"),
    ("Buttons/Z", "Shoulder R"),
    ("Buttons/Start", "Start"),
    ("Main Stick/Up", "Left Y+"),
    ("Main Stick/Down", "Left Y-"),
    ("Main Stick/Left", "Left X-"),
    ("Main Stick/Right", "Left X+"),
    ("C-Stick/Up", "Right Y+"),
    ("C-Stick/Down", "Right Y-"),
    ("C-Stick/Left", "Right X-"),
    ("C-Stick/Right", "Right X+"),
    ("Triggers/L", "Trigger L"),
    ("Triggers/R", "Trigger R"),
    ("Triggers/L-Analog", "Trigger L"),
    ("Triggers/R-Analog", "Trigger R"),
    ("D-Pad/Up", "Pad N"),
    ("D-Pad/Down", "Pad S"),
    ("D-Pad/Left", "Pad W"),
    ("D-Pad/Right", "Pad E"),
    ("Rumble/Motor", "Motor L"),
];

/// GameCube pad on Dolphin's SDL device (PlayStation pads).
const DOLPHIN_SDL: [(&str, &str); 22] = [
    ("Buttons/A", "Button S"),
    ("Buttons/B", "Button E"),
    ("Buttons/X", "Button W"),
    ("Buttons/Y", "Button N"),
    ("Buttons/Z", "Shoulder R"),
    ("Buttons/Start", "Start"),
    ("Main Stick/Up", "Left Y+"),
    ("Main Stick/Down", "Left Y-"),
    ("Main Stick/Left", "Left X-"),
    ("Main Stick/Right", "Left X+"),
    ("C-Stick/Up", "Right Y+"),
    ("C-Stick/Down", "Right Y-"),
    ("C-Stick/Left", "Right X-"),
    ("C-Stick/Right", "Right X+"),
    ("Triggers/L", "Trigger L"),
    ("Triggers/R", "Trigger R"),
    ("Triggers/L-Analog", "Trigger L"),
    ("Triggers/R-Analog", "Trigger R"),
    ("D-Pad/Up", "Pad N"),
    ("D-Pad/Down", "Pad S"),
    ("D-Pad/Left", "Pad W"),
    ("D-Pad/Right", "Pad E"),
];

/// A player block of RPCS3's input config, with the handler's own default buttons.
fn rpcs3_player(seat: Option<&Seat>) -> Vec<String> {
    let Some(s) = seat else {
        return vec!["  Handler: \"Null\"".into(), "  Device: \"Null\"".into(), "  Buddy Device: \"Null\"".into()];
    };
    let (handler, device, keys, dead, thresh, anti): (&str, String, [&str; 25], u32, u32, u32) = if s.xinput {
        (
            "XInput",
            format!("XInput Pad #{}", s.index + 1),
            ["LS X-", "LS Y-", "LS X+", "LS Y+", "RS X-", "RS Y-", "RS X+", "RS Y+", "Start", "Back", "Guide", "X", "A", "B", "Y", "Left", "Down", "Right", "Up", "RB", "RT", "RS", "LB", "LT", "LS"],
            7849,
            30,
            4259,
        )
    } else {
        let (h, d) = if s.ps == "dualsense" { ("DualSense", "DualSense Pad #") } else { ("DualShock 4", "DS4 Pad #") };
        (
            h,
            format!("{d}{}", s.index + 1),
            ["LS X-", "LS Y-", "LS X+", "LS Y+", "RS X-", "RS Y-", "RS X+", "RS Y+", "Options", "Share", "PS Button", "Square", "Cross", "Circle", "Triangle", "Left", "Down", "Right", "Up", "R1", "R2", "R3", "L1", "L2", "L3"],
            40,
            0,
            33,
        )
    };
    let names = [
        "Left Stick Left", "Left Stick Down", "Left Stick Right", "Left Stick Up", "Right Stick Left", "Right Stick Down", "Right Stick Right", "Right Stick Up", "Start", "Select", "PS Button", "Square", "Cross",
        "Circle", "Triangle", "Left", "Down", "Right", "Up", "R1", "R2", "R3", "L1", "L2", "L3",
    ];
    let mut out = vec![format!("  Handler: {handler}"), format!("  Device: {device}"), "  Config:".to_string()];
    for (n, k) in names.iter().zip(keys.iter()) {
        out.push(format!("    {n}: {k}"));
    }
    for (k, v) in [
        ("Left Stick Multiplier", 100),
        ("Right Stick Multiplier", 100),
        ("Left Stick Deadzone", dead),
        ("Right Stick Deadzone", dead),
        ("Left Stick Anti-Deadzone", anti),
        ("Right Stick Anti-Deadzone", anti),
        ("Left Trigger Threshold", thresh),
        ("Right Trigger Threshold", thresh),
        ("Large Vibration Motor Multiplier", 100),
        ("Small Vibration Motor Multiplier", 100),
    ] {
        out.push(format!("    {k}: {v}"));
    }
    out.push("  Buddy Device: \"Null\"".into());
    out
}

/* ------------------------------------------------------------------ */
/* Finding emulators on the PC                                         */
/* ------------------------------------------------------------------ */

/// What a found program is: one of these emulators, or a yuzu-family one
/// for the Switch ("switch") or the Switch 2 ("switch2", Lichii).
#[cfg(windows)]
pub fn which_any(exe: &str) -> Option<&'static str> {
    if let Some(id) = which(exe) {
        return Some(id);
    }
    let f = basename(exe).to_lowercase();
    match f.strip_suffix(".exe")? {
        "lichii" => Some("switch2"),
        "eden" | "citron" | "sudachi" | "torzu" | "suyu" | "yuzu" => Some("switch"),
        _ => None,
    }
}

const SKIP_DIRS: [&str; 34] = [
    "windows", "$recycle.bin", "system volume information", "programdata", "recovery", "perflogs", "msocache", "$windows.~bt", "$windows.~ws", "windowsapps", "node_modules", ".git", "steamapps", "xboxgames", "epic games",
    "packages", "winsxs", "temp", "tmp", "cache", "shadercache", "shader", "__pycache__", "site-packages", ".cargo", ".rustup", ".nuget", ".gradle", ".npm", "obj", "mlc01", "dev_hdd0", "dev_flash", ".update-backup",
];

#[cfg(windows)]
fn find_in(dir: &str, depth: u32, max: u32, deadline: Instant, seen: &mut HashSet<String>, out: &mut Vec<String>) {
    if depth > max || Instant::now() > deadline || !seen.insert(dir.to_lowercase()) {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut subs = Vec::new();
    for e in rd.flatten() {
        let Ok(name) = e.file_name().into_string() else { continue };
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_file() {
            if name.to_lowercase().ends_with(".exe") && which_any(&name).is_some() {
                out.push(join(&[dir, &name]));
            }
        } else if ft.is_dir() && !ft.is_symlink() {
            let low = name.to_lowercase();
            if !SKIP_DIRS.contains(&low.as_str()) && !low.starts_with('.') {
                subs.push(join(&[dir, &name]));
            }
        }
    }
    for s in subs {
        find_in(&s, depth + 1, max, deadline, seen, out);
    }
}

/// Emulator programs on the PC: the usual install places, the user's own
/// folders and the other drives, a few folders deep (at most ~25 s).
#[cfg(windows)]
pub fn find_builds_sync() -> Vec<String> {
    let deadline = Instant::now() + Duration::from_secs(25);
    let home = env("USERPROFILE");
    let mut roots: Vec<(String, u32)> = vec![
        (join(&[&home, "Downloads"]), 4),
        (join(&[&home, "Desktop"]), 4),
        (documents(), 4),
        (join(&[&home, "scoop", "apps"]), 4),
        (join(&[&env("LOCALAPPDATA"), "Programs"]), 3),
        (env("ProgramFiles"), 3),
        (env("ProgramFiles(x86)"), 3),
        (home.clone(), 3),
        ("C:\\".into(), 3),
    ];
    for d in fixed_drives() {
        if !d.to_uppercase().starts_with('C') {
            roots.push((d, 4));
        }
    }
    let mut seen: HashSet<String> = ["c:\\users".into(), join(&[&env("SystemRoot")]).to_lowercase()].into_iter().collect();
    let mut out = Vec::new();
    for (r, depth) in roots {
        if r.is_empty() || !is_dir(&r) {
            continue;
        }
        // C:\Users is only searched through the user's own folders above.
        seen.remove(&r.to_lowercase());
        find_in(&r, 0, depth, deadline, &mut seen, &mut out);
    }
    let mut uniq = HashSet::new();
    out.retain(|p| uniq.insert(p.to_lowercase()));
    out
}

/// How likely a found program is the one in use: set up with games, not a backup, newest.
pub fn build_score(id: &str, exe: &str) -> (i64, u64) {
    let low = exe.to_lowercase();
    let mut score = 0i64;
    if low.contains("backup") || low.contains("\\old") || low.contains("recycle") {
        score -= 4;
    }
    let info = if id == "switch" || id == "switch2" { crate::emulators::detect_switch_sync(exe) } else { detect_sync(id, exe) };
    if info["userDir"].is_string() {
        score += 2;
    }
    if info["gameDirs"].as_array().is_some_and(|a| !a.is_empty()) {
        score += 4;
    }
    // Ties: the copy whose settings were saved last (the one in use), else the newest program.
    let secs = |p: &Path| fs::metadata(p).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
    let used = info["userDir"].as_str().map(|dir| config_files(id).iter().map(|f| secs(&Path::new(dir).join(f))).max().unwrap_or(0)).unwrap_or(0);
    (score, used.max(secs(Path::new(exe))))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> String {
        let d = std::env::temp_dir().join(format!("ps5l-emus-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d.to_string_lossy().into_owned()
    }

    fn seat(xinput: bool, ps: &'static str, index: usize, sdl: usize) -> Option<Seat> {
        Some(Seat { xinput, ps, index, sdl })
    }

    #[test]
    fn ini_set_keeps_the_rest() {
        let t = "[A]\r\nx = 1\r\n\r\n[B]\r\ny = 2\r\n";
        let o = ini_set(t, "A", "x", "5", true);
        assert_eq!(o, "[A]\r\nx = 5\r\n\r\n[B]\r\ny = 2\r\n");
        let o = ini_set(t, "C", "z", "3", true);
        assert!(o.starts_with(t.trim_end_matches("\r\n")) && o.contains("[C]\r\nz = 3"), "{o:?}");
        let o = ini_set("[A]\nx=1\n", "A", "y", "2", false);
        assert_eq!(ini_get(&o, "A", "y").as_deref(), Some("2"));
        assert_eq!(ini_get(&o, "A", "x").as_deref(), Some("1"));
    }

    #[test]
    fn duckstation_and_pcsx2_pads() {
        let d = tmp("ds");
        fs::write(join(&[&d, "settings.ini"]), "[Main]\nSettingsVersion = 3\n\n[Pad1]\nType = AnalogController\nCross = Keyboard/K\n").unwrap();
        write_players("duckstation", &d, &[(0, seat(true, "", 0, 0)), (1, None)]).unwrap();
        let t = read(&join(&[&d, "settings.ini"]));
        assert_eq!(ini_get(&t, "Pad1", "Cross").as_deref(), Some("SDL-0/FaceSouth"));
        assert_eq!(ini_get(&t, "Pad1", "R2").as_deref(), Some("SDL-0/+RightTrigger"));
        assert_eq!(ini_get(&t, "Pad2", "Type").as_deref(), Some("None"));
        assert_eq!(ini_get(&t, "InputSources", "SDL").as_deref(), Some("true"));
        assert_eq!(ini_get(&t, "Main", "SettingsVersion").as_deref(), Some("3"));
        assert!(Path::new(&join(&[&d, "settings.ini.launcher-backup"])).exists());

        let p = tmp("p2");
        fs::create_dir_all(join(&[&p, "inis"])).unwrap();
        fs::write(join(&[&p, "inis/PCSX2.ini"]), "[UI]\nStartFullscreen = false\n").unwrap();
        write_players("pcsx2", &p, &[(1, seat(false, "dualsense", 0, 1))]).unwrap();
        let t = read(&join(&[&p, "inis/PCSX2.ini"]));
        assert_eq!(ini_get(&t, "Pad2", "Type").as_deref(), Some("DualShock2"));
        assert_eq!(ini_get(&t, "Pad2", "Triangle").as_deref(), Some("SDL-1/FaceNorth"));
        assert_eq!(ini_get(&t, "UI", "StartFullscreen").as_deref(), Some("false"));
        let _ = fs::remove_dir_all(&d);
        let _ = fs::remove_dir_all(&p);
    }

    #[test]
    fn dolphin_gc_pads() {
        let d = tmp("dol");
        fs::create_dir_all(join(&[&d, "Config"])).unwrap();
        fs::write(join(&[&d, "Config/Dolphin.ini"]), "[Core]\nSIDevice0 = 6\nSIDevice1 = 0\n[General]\nISOPaths = 0\n").unwrap();
        write_players("dolphin", &d, &[(0, seat(true, "", 1, 0)), (1, seat(false, "dualshock4", 0, 1)), (2, None)]).unwrap();
        let pads = read(&join(&[&d, "Config/GCPadNew.ini"]));
        let core = read(&join(&[&d, "Config/Dolphin.ini"]));
        assert_eq!(ini_get(&pads, "GCPad1", "Device").as_deref(), Some("XInput/1/Gamepad"));
        assert_eq!(ini_get(&pads, "GCPad2", "Device").as_deref(), Some("SDL/0/PS4 Controller"));
        assert!(ini_get(&pads, "GCPad1", "Buttons/A").is_some_and(|v| v.starts_with('`')), "{pads}");
        assert_eq!(ini_get(&core, "Core", "SIDevice1").as_deref(), Some("6"));
        assert_eq!(ini_get(&core, "Core", "SIDevice2").as_deref(), Some("0"));
        assert_eq!(ini_get(&core, "General", "ISOPaths").as_deref(), Some("0"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn rpcs3_players() {
        let d = tmp("r3");
        let f = join(&[&d, "config/input_configs/global"]);
        fs::create_dir_all(&f).unwrap();
        fs::write(join(&[&f, "Default.yml"]), "Player 1 Input:\n  Handler: Keyboard\n  Device: Keyboard\n  Config:\n    Start: Return\nPlayer 2 Input:\n  Handler: \"Null\"\n  Device: \"\"\n").unwrap();
        write_players("rpcs3", &d, &[(1, seat(false, "dualsense", 0, 1)), (2, seat(true, "", 0, 0))]).unwrap();
        let t = read(&join(&[&f, "Default.yml"]));
        let p1 = t.find("Player 1 Input:").unwrap();
        let p2 = t.find("Player 2 Input:").unwrap();
        let p3 = t.find("Player 3 Input:").unwrap();
        assert!(p1 < p2 && p2 < p3, "{t}");
        assert!(t[p1..p2].contains("Handler: Keyboard"), "player 1 kept: {t}");
        assert!(t[p2..p3].contains("DualSense"), "{t}");
        assert!(t[p3..].contains("XInput"), "{t}");
        let _ = fs::remove_dir_all(&d);
    }
}

#[cfg(test)]
mod scan_tests {
    use super::*;
    use std::path::PathBuf;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!("psgl-{tag}-{}-{}", std::process::id(), crate::util::now_ms()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn program(&self, stem: &str) -> String {
            #[cfg(windows)]
            return self.file(&format!("{stem}.exe"), &[]);
            #[cfg(target_os = "linux")]
            {
                use std::os::unix::fs::PermissionsExt;
                let path = self.file(stem, b"#!/bin/sh\n");
                fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
                path
            }
        }

        fn file(&self, name: &str, data: &[u8]) -> String {
            let p = self.0.join(name);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, data).unwrap();
            p.to_string_lossy().to_string()
        }

        fn title(&self, dir: &str, tid: &str, category: &str, boot: bool) {
            let fields = [("TITLE_ID", tid), ("TITLE", "Test Game"), ("CATEGORY", category), ("APP_VER", "01.03"), ("CONTENT_ID", "CONTENT")];
            let mut sfo = vec![0u8; 20 + 16 * fields.len()];
            let start = sfo.len();
            sfo[..4].copy_from_slice(b"\0PSF");
            sfo[8..12].copy_from_slice(&(start as u32).to_le_bytes());
            sfo[16..20].copy_from_slice(&(fields.len() as u32).to_le_bytes());
            let mut data = Vec::new();
            for (i, (k, v)) in fields.iter().enumerate() {
                let pos = 20 + i * 16;
                let offset = (sfo.len() - start) as u16;
                sfo[pos..pos + 2].copy_from_slice(&offset.to_le_bytes());
                sfo[pos + 2..pos + 4].copy_from_slice(&0x0204u16.to_le_bytes());
                sfo[pos + 4..pos + 8].copy_from_slice(&((v.len() + 1) as u32).to_le_bytes());
                sfo[pos + 12..pos + 16].copy_from_slice(&(data.len() as u32).to_le_bytes());
                sfo.extend_from_slice(k.as_bytes());
                sfo.push(0);
                data.extend_from_slice(v.as_bytes());
                data.push(0);
            }
            let offset = sfo.len() as u32;
            sfo[12..16].copy_from_slice(&offset.to_le_bytes());
            sfo.extend(data);
            self.file(&format!("{dir}/sce_sys/param.sfo"), &sfo);
            if boot { self.file(&format!("{dir}/eboot.bin"), &[]); }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    #[test]
    fn vita_uses_installed_id_and_custom_storage() {
        let f = Fixture::new("vita");
        let exe = f.program("Vita3K");
        f.file("config.yml", b"pref-path: \"My Storage\"\n");
        f.title("My Storage/ux0/app/PCSA00001", "PCSA00001", "gd", true);
        f.title("My Storage/ux0/app/PCSA00002", "PCSA00002", "gp", true);
        f.title("My Storage/ux0/app/PCSA00003", "PCSA00003", "gd", false);
        assert_eq!(which_any(&exe), Some("vita3k"));
        let (_, games) = scan_sync("vita3k", &json!({"exe":exe}));
        assert_eq!(games.len(), 1);
        assert_eq!(games[0]["id"], "vita-pcsa00001");
        #[cfg(windows)]
        assert_eq!(games[0]["launch"]["args"], "-F -r \"PCSA00001\"");
        #[cfg(target_os = "linux")]
        assert_eq!(crate::linux::discovery::argv(games[0]["launch"]["args"].as_str().unwrap()).unwrap(), ["-F", "-r", "PCSA00001"]);
    }

    #[test]
    fn azahar_scans_qt_paths_only_for_launchable_files() {
        let f = Fixture::new("azahar");
        let exe = f.program("azahar");
        let rom = normalize(&f.file("3DS Games/Sub/Test.cci", &[]));
        f.file("3DS Games/installer.cia", &[]);
        f.file("user/config/qt-config.ini", format!("[UI]\nPaths\\gamedirs\\size=2\nPaths\\gamedirs\\1\\path=INSTALLED\nPaths\\gamedirs\\2\\path={}/3DS Games\nPaths\\gamedirs\\2\\deep_scan=true\n", f.0.to_string_lossy().replace('\\', "/")).as_bytes());
        assert_eq!(which_any(&exe), Some("azahar"));
        let (_, games) = scan_sync("azahar", &json!({"exe":exe, "fullscreen":false}));
        assert_eq!(games.len(), 1);
        assert_eq!(games[0]["platform"], "3ds");
        #[cfg(windows)]
        assert_eq!(games[0]["launch"]["args"], format!("--windowed \"{rom}\""));
        #[cfg(target_os = "linux")]
        assert_eq!(crate::linux::discovery::argv(games[0]["launch"]["args"].as_str().unwrap()).unwrap(), ["--windowed", &rom]);
    }

    #[test]
    fn ps4_groups_content_by_id_and_preserves_kyty_identity() {
        let f = Fixture::new("ps4");
        let exe = f.program("shadPS4");
        f.file("user/config.json", b"{}");
        f.title("games/sub/game-update", "CUSA00001", "gd", true);
        f.title("games/other", "CUSA00001", "gp", true);
        f.title("games/addon", "CUSA00001", "ac", false);
        f.title("games/another", "CUSA00002", "ac", false);
        f.title("games/incomplete", "CUSA00003", "gd", false);
        f.file("games/bad/sce_sys/param.sfo", b"\0PSF");
        f.file("games/bad/eboot.bin", &[]);
        let dirs = json!([f.0.join("games"), f.0.join("games/sub")]);
        let (_, games) = scan_sync("shadps4", &json!({"exe":exe, "dirs":dirs}));
        assert_eq!(games.len(), 1);
        assert_eq!(games[0]["id"], "ps4-cusa00001");
        assert_eq!(games[0]["psContent"]["related"].as_array().unwrap().len(), 2);
        #[cfg(windows)]
        {
            let kyty = f.program("fc_script");
            assert!(detect_sync("shadps4", &kyty)["error"].is_string());
            let (_, other) = scan_sync("kyty", &json!({"exe":kyty, "dirs":dirs}));
            assert_eq!(other[0]["id"], "ps5-cusa00001");
            assert_eq!(other[0]["platform"], "ps4");
        }
    }
}
