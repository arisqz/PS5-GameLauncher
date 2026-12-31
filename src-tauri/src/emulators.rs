//! Emulators (port of main/emulators.js): their games join the library like any
//! other. For now the Nintendo Switch, through yuzu and its forks (Eden,
//! Citron, Sudachi, Torzu, suyu): the user picks the emulator's program, and
//! its games come from the game folders set in the emulator itself
//! (user\config\qt-config.ini, in the portable "user" folder next to the
//! program or in %APPDATA%\<name>).
//!
//! Names and artwork come from Nintendo's own game search (the one
//! nintendo.com uses), looked up by the title ID most ROM files carry.

use crate::metadata::{self, Candidates};
use crate::util::{basename, dirname, hash_id, join, normalize, tidy_name, truthy};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Seek, SeekFrom},
    path::Path,
    sync::LazyLock,
};

/// yuzu and the forks that keep its config layout, by program name. Lichii
/// (an Eden fork) also runs Switch 2 games.
const YUZU_FORKS: [(&str, &str); 7] = [("eden", "Eden"), ("lichii", "Lichii"), ("citron", "Citron"), ("sudachi", "Sudachi"), ("torzu", "Torzu"), ("suyu", "suyu"), ("yuzu", "yuzu")];
/// The consoles, each with an emulator of its own (settings.emulators[platform]).
pub const PLATFORMS: [&str; 2] = ["switch", "switch2"];
/// What their game list shows from a game folder: Switch games, and the Switch
/// 2 forks' own packages (.nx archives, .nup).
const ROM_EXT: [&str; 7] = [".nsp", ".xci", ".nro", ".nsz", ".xcz", ".nx", ".nup"];
/// Game folders that are the emulator's own storage, not folders on the PC.
const SPECIAL_DIRS: [&str; 3] = ["sdmc", "usernand", "sysnand"];

/* ------------------------------------------------------------------ */
/* The emulator and its configuration                                  */
/* ------------------------------------------------------------------ */

/// A QSettings .ini value: quotes and backslash escapes undone.
fn ini_value(raw: &str) -> String {
    let s: Vec<char> = raw.trim().chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        if c == '"' {
            i += 1;
            continue;
        }
        if c == '\\' && i + 1 < s.len() {
            i += 1;
            let n = s[i];
            if n == 'x' {
                let mut hex = String::new();
                while hex.len() < 4 && s.get(i + 1).is_some_and(|c| c.is_ascii_hexdigit()) {
                    i += 1;
                    hex.push(s[i]);
                }
                let code = u32::from_str_radix(if hex.is_empty() { "0" } else { &hex }, 16).unwrap_or(0);
                out.push(char::from_u32(code).unwrap_or('\u{fffd}'));
            } else {
                out.push(match n {
                    'n' => '\n',
                    't' => '\t',
                    'r' => '\r',
                    '0' => '\0',
                    other => other,
                });
            }
            i += 1;
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

/// decodeURIComponent for section names (lenient).
fn uri_decode(s: &str) -> String {
    crate::protocol::percent_decode(s)
}

/// One section of a QSettings .ini file as key -> value.
pub(crate) fn ini_section(text: &str, name: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut inside = false;
    static SEC: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*\[(.+)\]\s*$").unwrap());
    for line in text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)) {
        if let Some(c) = SEC.captures(line) {
            inside = uri_decode(&c[1]) == name;
            continue;
        }
        if !inside {
            continue;
        }
        if let Some(eq) = line.find('=').filter(|&e| e > 0) {
            out.insert(line[..eq].trim().to_string(), ini_value(&line[eq + 1..]));
        }
    }
    out
}

/// One key of a QSettings .ini section (qt-config.ini), quotes and escapes undone.
pub(crate) fn qt_ini_get(text: &str, section: &str, key: &str) -> Option<String> {
    ini_section(text, section).remove(key)
}

/// What a picked program is: a yuzu-family emulator, where it keeps its
/// settings (portable or in AppData) and the game folders set in it.
pub async fn detect_switch(exe: &str) -> Value {
    let exe = exe.to_string();
    tauri::async_runtime::spawn_blocking(move || detect_switch_sync(&exe)).await.unwrap_or(Value::Null)
}

pub fn detect_switch_sync(exe: &str) -> Value {
    let mut out = json!({ "exe": exe, "name": null, "userDir": null, "portable": false, "gameDirs": [], "error": null });
    if exe.is_empty() || (cfg!(windows) && !exe.to_lowercase().ends_with(".exe")) || !crate::emus::is_program(exe) {
        out["error"] = json!("The program isn’t there any more.");
        return out;
    }
    #[cfg(target_os = "linux")]
    if basename(exe).to_lowercase().contains("ryujinx") {
        return crate::linux::emulators::ryujinx(exe);
    }
    let file = basename(exe);
    let stem = if file.to_lowercase().ends_with(".exe") { file[..file.len() - 4].to_string() } else { file.clone() };
    let base = stem.to_lowercase();
    let fork = YUZU_FORKS.iter().find(|(k, _)| base == *k || base.starts_with(&format!("{k}-")) || base.starts_with(&format!("{k}_")) || base.starts_with(&format!("{k}.")));
    out["name"] = json!(fork.map(|f| f.1.to_string()).unwrap_or(stem));
    let portable = join(&[&dirname(exe), "user"]);
    #[cfg(windows)]
    let appdata = std::env::var("APPDATA").unwrap_or_default();
    let mut names: Vec<&str> = vec![base.as_str()];
    if let Some(f) = fork {
        names.push(f.0);
    }
    names.extend(YUZU_FORKS.iter().map(|f| f.0));
    let mut uniq: Vec<&str> = Vec::new();
    for n in names {
        if !n.is_empty() && !uniq.contains(&n) {
            uniq.push(n);
        }
    }
    let mut candidates = vec![portable.clone()];
    #[cfg(target_os = "linux")]
    candidates.extend(crate::linux::emulators::switch_dirs(exe, &uniq));
    #[cfg(windows)]
    candidates.extend(uniq.iter().map(|n| join(&[&appdata, n])));
    for dir in &candidates {
        if Path::new(&crate::emus::config_path(dir,"config/qt-config.ini")).exists() {
            out["userDir"] = json!(dir);
            out["portable"] = json!(*dir == portable);
            break;
        }
    }
    let Some(user_dir) = out["userDir"].as_str().map(str::to_string) else {
        out["error"] = json!(if fork.is_some() { "Start it once, set up its game folders, then scan again." } else { "This doesn’t look like a yuzu-based emulator." });
        return out;
    };
    let Ok(text) = fs::read_to_string(crate::emus::config_path(&user_dir,"config/qt-config.ini")) else {
        out["error"] = json!("Its settings couldn’t be read.");
        return out;
    };
    let ui = ini_section(&text, "UI");
    let n = (ui.get("Paths\\gamedirs\\size").and_then(|v| v.trim().parse::<f64>().ok()).unwrap_or(0.0) as i64).clamp(0, 512);
    let mut dirs = Vec::new();
    for i in 1..=n {
        let Some(p) = ui.get(&format!("Paths\\gamedirs\\{i}\\path")).filter(|p| !p.is_empty()) else { continue };
        if SPECIAL_DIRS.contains(&p.to_lowercase().as_str()) {
            continue;
        }
        dirs.push(json!({ "path": normalize(p), "deep": ui.get(&format!("Paths\\gamedirs\\{i}\\deep_scan")).map(String::as_str) == Some("true") }));
    }
    out["gameDirs"] = Value::Array(dirs);
    out
}

/* ------------------------------------------------------------------ */
/* ROM files                                                           */
/* ------------------------------------------------------------------ */

/// The title ID in a file name, e.g. "Mario Kart 8 Deluxe [0100152000022000][v0].nsp".
fn title_id_from_name(file: &str) -> Option<String> {
    static A: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\[(0[14][0-9a-f]{14})\]").unwrap());
    static B: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(?:^|[^0-9a-f])(0[14][0-9a-f]{14})(?:[^0-9a-f]|$)").unwrap());
    A.captures(file).or_else(|| B.captures(file)).map(|c| c[1].to_uppercase())
}

fn latin1(b: &[u8]) -> String {
    b.iter().map(|&c| c as char).collect()
}

/// The title ID inside an NSP: it is a PFS0 archive, and its ticket is named
/// after the rights ID (title ID + key generation). Encrypted parts aren't read.
fn title_id_from_nsp(file: &str) -> Option<String> {
    let mut f = fs::File::open(file).ok()?;
    let mut head = [0u8; 16];
    f.read_exact(&mut head).ok()?;
    if &head[0..4] != b"PFS0" {
        return None;
    }
    let count = u32::from_le_bytes(head[4..8].try_into().unwrap()) as usize;
    let str_size = u32::from_le_bytes(head[8..12].try_into().unwrap()) as usize;
    if count == 0 || count > 4096 || str_size > 1 << 20 {
        return None;
    }
    let size = count * 24 + str_size;
    let mut buf = vec![0u8; size];
    let n = f.read(&mut buf).ok()?;
    buf.truncate(n);
    if buf.len() < count * 24 {
        return None;
    }
    static TIK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(0[14][0-9a-f]{14})[0-9a-f]{16}\.(tik|cert)$").unwrap());
    let names = latin1(&buf[count * 24..]);
    names.split('\0').find_map(|n| TIK.captures(n).map(|c| c[1].to_uppercase()))
}

fn u32le(b: &[u8], at: usize) -> Option<u32> {
    let end = at.checked_add(4)?;
    b.get(at..end).map(|x| u32::from_le_bytes(x.try_into().unwrap()))
}
fn u64le(b: &[u8], at: usize) -> Option<u64> {
    let end = at.checked_add(8)?;
    b.get(at..end).map(|x| u64::from_le_bytes(x.try_into().unwrap()))
}

/// A Switch 2 package's game: (titleId, base) (base: it holds the game itself,
/// not only an update or add-on), or None when it can't be read.
///  - .nx (Lichii's archive): a 4 KiB header ("NXAR", two slots, the newer
///    generation wins) points at the Catalog ("NXCT"): its first application's
///    ID, and snapshots of type 0 (base), 1 (update), 2 (add-on) or 3
///    (standalone update).
///  - .nup: a superblock points at the TOC ("TOC\x01"), then 0x40-byte package
///    records: the title ID, the kind (0 base, 1 update, 2 add-on) and flags
///    (1: a standalone update).
fn read_package(file: &str) -> Option<(String, bool)> {
    let mut f = fs::File::open(file).ok()?;
    let mut read = |len: usize, at: u64| -> Option<Vec<u8>> {
        let mut b = vec![0u8; len];
        f.seek(SeekFrom::Start(at)).ok()?;
        f.read_exact(&mut b).ok()?;
        Some(b)
    };
    let head = read(8192, 0)?;
    if &head[0..4] == b"NXAR" {
        let mut slot: Option<usize> = None;
        for at in [0usize, 4096] {
            if &head[at..at + 4] == b"NXAR" && slot.is_none_or(|s| u64le(&head, at + 216) > u64le(&head, s + 216)) {
                slot = Some(at);
            }
        }
        let slot = slot?;
        let off = u64le(&head, slot + 24)?;
        let size = u64le(&head, slot + 32)? as usize;
        if !(128..=16 << 20).contains(&size) {
            return None;
        }
        let cat = read(size, off)?;
        if &cat[0..4] != b"NXCT" {
            return None;
        }
        let apps = u32le(&cat, 20)?;
        let snaps = u32le(&cat, 28)? as usize;
        let app_at = u64le(&cat, 48)? as usize;
        let snap_at = u64le(&cat, 64)? as usize;
        if apps == 0 || app_at.checked_add(80).is_none_or(|e| e > size) {
            return None;
        }
        let id = u64le(&cat, app_at)?;
        let first = u32le(&cat, app_at + 20)? as usize;
        let count = u32le(&cat, app_at + 24)? as usize;
        // 0 the game, 3 a standalone update (needs no base: it boots on its
        // own); 1 updates and 2 add-ons only go with a game.
        let mut base = false;
        let limit = first.saturating_add(count).min(snaps);
        let mut i = first;
        while i < limit {
            let Some(at) = i.checked_mul(120).and_then(|o| snap_at.checked_add(o)) else { break };
            if at.checked_add(5).is_some_and(|e| e <= size) && matches!(cat.get(at + 4), Some(0) | Some(3)) {
                base = true;
            }
            i += 1;
        }
        return Some((format!("{id:016X}"), base));
    }
    if crate::util::extname(file) == ".nup" {
        let toc_at = u64le(&head, 8)?;
        let toc_head = read(0x30, toc_at)?;
        if u32le(&toc_head, 0)? != 0x0143_4f54 {
            return None;
        }
        let n = u32le(&toc_head, 4)?.min(16) as usize;
        let entries = read(n * 0x40, toc_at.checked_add(0x30)?)?;
        let mut found: Option<(String, bool)> = None;
        for i in 0..n {
            let at = i * 0x40;
            let title = format!("{:016X}", u64le(&entries, at)?);
            // kind 0 the game; a standalone update (flag 1) boots on its own too.
            let base = (entries[at + 0x18] == 0 || entries[at + 0x19] & 1 != 0) && title.ends_with("000");
            if found.as_ref().is_none_or(|f| base && !f.1) {
                found = Some((title, base));
            }
        }
        return found;
    }
    None
}

/// A game's name from its file name, without the tags around it.
pub(crate) fn name_from_rom(file: &str) -> String {
    static TAGS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[[^\]]*\]|\([^)]*\)|\{[^}]*\}").unwrap());
    static VER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\bv\d{3,}\b").unwrap());
    static TAIL_VER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)[_ ]v\d+(\.\d+)+$").unwrap());
    static CAMEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([a-z])([A-Z])").unwrap());
    static UNDER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"_+").unwrap());
    static DASH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+[-–]\s*$").unwrap());
    let n = crate::util::stem(file);
    let n = TAGS.replace_all(&n, " ");
    let n = VER.replace_all(&n, " ");
    let n = TAIL_VER.replace(&n, " ");
    let n = CAMEL.replace_all(&n, "$1 $2");
    let n = UNDER.replace_all(&n, " ");
    let n = DASH.replace(&n, "");
    tidy_name(&n)
}

/// Base games only: updates end in 800, add-ons in anything but 000.
fn is_base_title(id: Option<&str>) -> bool {
    id.is_none_or(|i| i.ends_with("000"))
}

fn rom_files(dir: &str, deep: bool, depth: u32, budget: &mut u32, out: &mut Vec<String>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        *budget += 1;
        if *budget > 20000 {
            break;
        }
        let Ok(name) = e.file_name().into_string() else { continue };
        let full = join(&[dir, &name]);
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_file() && ROM_EXT.contains(&crate::util::extname(&name).as_str()) {
            out.push(full);
        } else if deep && ft.is_dir() && depth < 6 {
            rom_files(&full, deep, depth + 1, budget, out);
        }
    }
}

/// The emulator's games, ready for the library. Each starts the emulator with
/// the ROM (-g), in full screen (-f) unless switched off. -> (info, games)
pub async fn scan_switch(conf: &Value, platform: &str) -> Result<(Option<Value>, Vec<Value>), String> {
    let conf = conf.clone();
    let platform = platform.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let exe = conf["exe"].as_str().unwrap_or("").to_string();
        if exe.is_empty() {
            return (None, Vec::new());
        }
        let info = detect_switch_sync(&exe);
        if truthy(&info["error"]) {
            return (Some(info), Vec::new());
        }
        let mut games = Vec::new();
        let mut seen = HashSet::new();
        let name = info["name"].clone();
        for d in info["gameDirs"].as_array().cloned().unwrap_or_default() {
            let mut files = Vec::new();
            rom_files(d["path"].as_str().unwrap_or(""), d["deep"] == true, 0, &mut 0, &mut files);
            for file in files {
                let ext = crate::util::extname(&file);
                let mut title_id = title_id_from_name(&basename(&file));
                if ext == ".nx" || ext == ".nup" {
                    // Their own header says what's inside (a file named "… update.nx" has no ID in its name).
                    match read_package(&file) {
                        Some((_, false)) => continue, // only an update or add-on
                        Some((id, true)) => title_id = Some(id),
                        None => {}
                    }
                } else if title_id.is_none() && (ext == ".nsp" || ext == ".nsz") {
                    title_id = title_id_from_nsp(&file);
                }
                if !is_base_title(title_id.as_deref()) {
                    continue;
                }
                let id = match &title_id {
                    Some(t) => format!("{platform}-{}", t.to_lowercase()),
                    None => hash_id(&platform, &file),
                };
                if !seen.insert(id.clone()) {
                    continue; // the same game twice (an .nsp and an .xci, say)
                }
                let rom_name = name_from_rom(&file);
                let fs_flag = if conf["fullscreen"] == false { "" } else { "-f " };
                #[cfg(windows)]
                let args=format!("{fs_flag}-g \"{file}\"");
                #[cfg(target_os = "linux")]
                let args={
                    let option=if name=="Ryujinx"{""}else{"-g "};
                    format!("{fs_flag}{option}{}",glib::shell_quote(&file).to_string_lossy())
                };
                games.push(json!({
                    "id": id,
                    "name": if rom_name.is_empty() { basename(&file) } else { rom_name },
                    "source": "emulator",
                    "platform": platform,
                    "emulator": name,
                    "titleId": title_id,
                    "path": file,
                    "exe": exe,
                    "launch": { "type": "exe", "target": exe, "args": args, "cwd": dirname(&exe) },
                }));
            }
        }
        (Some(info), games)
    })
    .await
    .map_err(|e| e.to_string())
}

/// The ROM a shortcut to the emulator starts (its -g argument), lower-case, for matching.
pub fn rom_of_launch(launch: &Value) -> Option<String> {
    if launch["type"] != "exe" {
        return None;
    }
    let args = launch["args"].as_str().filter(|a| !a.is_empty())?;
    static G: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?:^|\s)-g\s+(?:"([^"]+)"|(\S+))"#).unwrap());
    let c = G.captures(args)?;
    let p = c.get(1).or_else(|| c.get(2))?.as_str();
    (!p.is_empty()).then(|| normalize(p).to_lowercase())
}

/* ------------------------------------------------------------------ */
/* Names and artwork (Nintendo's game search)                          */
/* ------------------------------------------------------------------ */

const NINTENDO_SEARCH: &str = "https://searching.nintendo-europe.com/en/select";
const FIELDS: &str = "title,application_id_s,image_url,image_url_sq_s,image_url_h2x1_s,excerpt,publisher,developer,date_from,pretty_game_categories_txt,system_type";

async fn nintendo_query(q: &str, fq: &str, rows: u32) -> Result<Vec<Value>, String> {
    let res = metadata::client()
        .get(NINTENDO_SEARCH)
        .query(&[("q", q), ("fq", fq), ("rows", &rows.to_string()), ("wt", "json"), ("fl", FIELDS)])
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("HTTP {}", res.status().as_u16()));
    }
    let j: Value = res.json().await.map_err(|e| e.to_string())?;
    Ok(j["response"]["docs"].as_array().cloned().unwrap_or_default())
}

/// Nintendo's entry for a Switch game: by title ID, else by name.
pub async fn nintendo_lookup(g: &Value) -> Option<Value> {
    if let Some(t) = g["titleId"].as_str().filter(|t| !t.is_empty()) {
        let docs = nintendo_query("*", &format!("type:GAME AND application_id_s:({t} OR {})", t.to_lowercase()), 1).await.ok()?;
        if let Some(d) = docs.into_iter().next() {
            return Some(d);
        }
    }
    let name = g["name"].as_str().unwrap_or("");
    let term: String = name.chars().map(|c| if c.is_alphanumeric() || c == ' ' { c } else { ' ' }).collect();
    let term = term.trim().to_string();
    if term.is_empty() {
        return None;
    }
    let docs = nintendo_query(&term, "type:GAME AND system_type:nintendoswitch*", 8).await.ok()?;
    let mut best: Option<(Value, f64)> = None;
    for (rank, d) in docs.into_iter().enumerate() {
        let s = metadata::score_match(name, d["title"].as_str().unwrap_or(""), rank);
        if best.as_ref().is_none_or(|b| s > b.1) {
            best = Some((d, s));
        }
    }
    best.filter(|b| b.1 >= 0.8).map(|b| b.0)
}

/// Bigger versions first where Nintendo has them (only the wide image has a 1600 px one).
fn sizes(url: Option<&str>) -> Vec<String> {
    let Some(url) = url.filter(|u| !u.is_empty()) else { return Vec::new() };
    static BIG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)_image500w\.(jpg|png)$").unwrap());
    let big = BIG.replace(url, "_image1600w.$1").into_owned();
    if big == url {
        vec![big]
    } else {
        vec![big, url.to_string()]
    }
}

pub fn nintendo_candidates(d: &Value) -> Candidates {
    let wide = d["image_url_h2x1_s"].as_str();
    // image_url is the box art (a packshot) for most games, the square image for some.
    static BOX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)packshot|/PS_").unwrap());
    let boxart = d["image_url"].as_str().filter(|u| BOX.is_match(u));
    Candidates {
        grid: sizes(d["image_url_sq_s"].as_str()),
        hero: sizes(wide),
        banner: sizes(wide),
        capsule: boxart.map(|b| vec![b.to_string()]).unwrap_or_default(),
        logo: Vec::new(),
        backdrop: Vec::new(),
    }
}

pub fn nintendo_meta(d: &Value) -> Value {
    let s = |k: &str| d[k].as_str().unwrap_or("").to_string();
    let released = d["date_from"].as_str().filter(|x| !x.is_empty()).and_then(metadata::parse_date_ms);
    json!({
        "title": d["title"].as_str().filter(|t| !t.is_empty()),
        "description": s("excerpt"),
        "developer": s("developer"),
        "publisher": s("publisher"),
        "franchise": "",
        "genres": if d["pretty_game_categories_txt"].is_array() { d["pretty_game_categories_txt"].clone() } else { json!([]) },
        "released": released,
    })
}

/* ------------------------------------------------------------------ */
/* Players: which controller each one uses                             */
/* ------------------------------------------------------------------ */
// The emulator reads controllers through SDL and keeps each player's buttons
// as SDL bindings with the device's GUID and a port (the n-th device with that
// GUID). SDL's GUID (CRC left out, as yuzu does): bus, vendor, product,
// version, driver ('h' HIDAPI for PlayStation pads, 'x' XInput for the rest)
// and data (the XInput subtype).

struct Guid {
    bus: u16,
    vid: u16,
    pid: u16,
    version: u16,
    driver: u8,
    data: u8,
}

fn virtual_pad(kind: &str) -> Guid {
    // What the launcher's controller passthrough gives games (measured 2026-10-19).
    match kind {
        "dualsenseedge" => Guid { bus: 3, vid: 0x054c, pid: 0x0df2, version: 0x0100, driver: b'h', data: 0 },
        "dualshock4" => Guid { bus: 3, vid: 0x054c, pid: 0x09cc, version: 0x0100, driver: b'h', data: 0 },
        "xbox360" => Guid { bus: 3, vid: 0x045e, pid: 0x028e, version: 0x0114, driver: b'x', data: 1 },
        _ => Guid { bus: 3, vid: 0x054c, pid: 0x0ce6, version: 0x0100, driver: b'h', data: 0 },
    }
}

fn sdl_guid(g: Guid) -> String {
    let mut b = [0u8; 16];
    b[0..2].copy_from_slice(&g.bus.to_le_bytes());
    b[4..6].copy_from_slice(&g.vid.to_le_bytes());
    b[8..10].copy_from_slice(&g.pid.to_le_bytes());
    b[12..14].copy_from_slice(&g.version.to_le_bytes());
    b[14] = g.driver;
    b[15] = g.data;
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn xbox_name(pid: u64) -> Option<&'static str> {
    Some(match pid {
        0x028e => "Xbox 360 Controller",
        0x02d1 | 0x02dd | 0x02ea => "Xbox One Controller",
        0x02e3 => "Xbox Elite Controller",
        0x0b00 | 0x0b05 | 0x0b22 => "Xbox Elite Series 2 Controller",
        0x0b12 | 0x0b13 | 0x0b20 => "Xbox Series X|S Controller",
        _ => return None,
    })
}

fn vendor(vid: u64) -> Option<&'static str> {
    Some(match vid {
        0x3537 => "GameSir",
        0x2dc8 => "8BitDo",
        0x0e6f => "PDP",
        0x24c6 | 0x20d6 => "PowerA",
        0x0f0d => "HORI",
        0x1532 => "Razer",
        0x046d => "Logitech",
        0x0738 => "Mad Catz",
        0x11c0 => "Betop",
        0x2563 => "ShanWan",
        _ => return None,
    })
}

fn n(v: &Value) -> u64 {
    crate::util::num(v) as u64
}

/// A name people know the controller by.
fn pad_name(p: &Value) -> String {
    if p["kind"] == "ps" {
        let name = match n(&p["pid"]) {
            0x0ce6 => "DualSense",
            0x0df2 => "DualSense Edge",
            0x05c4 | 0x09cc => "DualShock 4",
            _ => "PlayStation Controller",
        };
        return format!("{name} ({})", if p["bus"] == "bluetooth" { "Bluetooth" } else { "USB" });
    }
    if n(&p["vid"]) == 0x045e {
        return xbox_name(n(&p["pid"])).unwrap_or("Xbox Controller").to_string();
    }
    // XInput's own name, unless it is the generic one Windows gives every Xbox-style pad.
    static INNER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\(([^)]+)\)").unwrap());
    static GENERIC: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)xbox (360|one) (controller )?for windows").unwrap());
    let product = p["product"].as_str().unwrap_or("");
    if let Some(c) = INNER.captures(product) {
        if !GENERIC.is_match(&c[1]) {
            return c[1].to_string();
        }
    }
    format!("{} Controller", vendor(n(&p["vid"])).unwrap_or("Xbox-Style"))
}

/// The connected controllers (from the helper's "gamepads"), each with a lasting id and a name.
pub fn describe_pads(raw: &Value) -> Value {
    let mut seen: HashMap<String, u32> = HashMap::new();
    let list = raw.as_array().cloned().unwrap_or_default();
    Value::Array(
        list.into_iter()
            .map(|p| {
                let js = crate::util::js_str;
                let mut id = if p["kind"] == "ps" {
                    if truthy(&p["mac"]) {
                        format!("ps:{}", js(&p["mac"]))
                    } else {
                        format!("ps:{}:{}:{}", js(&p["vid"]), js(&p["pid"]), js(&p["bus"]))
                    }
                } else {
                    format!("xi:{}:{}", js(&p["vid"]), js(&p["pid"]))
                };
                let count = seen.entry(id.clone()).or_insert(0);
                *count += 1;
                if *count > 1 {
                    id = format!("{id}#{count}");
                }
                let mut m: Map<String, Value> = p.as_object().cloned().unwrap_or_default();
                m.insert("id".into(), json!(id));
                m.insert("name".into(), json!(pad_name(&p)));
                Value::Object(m)
            })
            .collect(),
    )
}

/// The GUID the emulator sees for a controller. pass: controller passthrough
/// is on for the game (its emulation), so the emulator gets the launcher's
/// virtual pad instead. XInput sources support Xbox 360 and DualShock 4 output.
pub fn eden_guid(p: &Value, pass: Option<&str>) -> String {
    let pid = n(&p["pid"]) as u16;
    let dual_sense = p["kind"] == "ps" && (pid == 0x0ce6 || pid == 0x0df2);
    if pass.is_some() && p["kind"] == "xinput" {
        return sdl_guid(virtual_pad(if pass == Some("dualshock4") { "dualshock4" } else { "xbox360" }));
    }
    if let (Some(emulation), true) = (pass, dual_sense) {
        let kind = if emulation == "dualsense" && pid == 0x0df2 { "dualsenseedge" } else { emulation };
        return sdl_guid(virtual_pad(kind));
    }
    let (vid, version) = (n(&p["vid"]) as u16, n(&p["version"]) as u16);
    if p["kind"] == "xinput" {
        let sub = n(&p["subtype"]) as u8;
        return sdl_guid(Guid { bus: 3, vid, pid, version, driver: b'x', data: if sub == 0 { 1 } else { sub } });
    }
    sdl_guid(Guid { bus: if p["bus"] == "bluetooth" { 5 } else { 3 }, vid, pid, version, driver: b'h', data: 0 })
}

#[test]
fn xbox_virtual_output_follows_emulation() {
    let xbox = json!({"kind":"xinput", "vid":0x3537, "pid":0x105f});
    assert_eq!(eden_guid(&xbox, Some("dualshock4")), sdl_guid(virtual_pad("dualshock4")));
    for mode in ["dualsense", "xbox360"] {
        assert_eq!(eden_guid(&xbox, Some(mode)), sdl_guid(virtual_pad("xbox360")));
    }
    assert_ne!(eden_guid(&xbox, None), sdl_guid(virtual_pad("dualshock4")));
}

/// A player's controls, as yuzu sets them up for a gamepad (Nintendo layout: A is the right-hand button).
const PLAYER_KEYS: [(&str, Option<&str>); 26] = [
    ("button_a", Some("button:1")),
    ("button_b", Some("button:0")),
    ("button_x", Some("button:3")),
    ("button_y", Some("button:2")),
    ("button_lstick", Some("button:7")),
    ("button_rstick", Some("button:8")),
    ("button_l", Some("button:9")),
    ("button_r", Some("button:10")),
    ("button_zl", Some("axis:4,threshold:0.5,invert:+")),
    ("button_zr", Some("axis:5,threshold:0.5,invert:+")),
    ("button_plus", Some("button:6")),
    ("button_minus", Some("button:4")),
    ("button_dleft", Some("button:13")),
    ("button_dup", Some("button:11")),
    ("button_dright", Some("button:14")),
    ("button_ddown", Some("button:12")),
    ("button_slleft", Some("button:9")),
    ("button_srleft", Some("button:10")),
    ("button_home", Some("button:5")),
    ("button_screenshot", Some("button:15")),
    ("button_slright", Some("button:9")),
    ("button_srright", Some("button:10")),
    ("lstick", Some("axis_x:0,axis_y:1,offset_x:0.000000,offset_y:0.000000,invert_x:+,invert_y:+")),
    ("rstick", Some("axis_x:2,axis_y:3,offset_x:0.000000,offset_y:0.000000,invert_x:+,invert_y:+")),
    ("motionleft", None), // motion: 'engine:sdl,motion:0,port:…,guid:…'
    ("motionright", None),
];

fn unquote(v: &str) -> String {
    let v = v.strip_prefix('"').unwrap_or(v);
    v.strip_suffix('"').unwrap_or(v).to_string()
}

fn is_sdl(v: Option<&str>) -> bool {
    v.is_some_and(|v| unquote(v).starts_with("engine:sdl,"))
}

/// A binding for another device: the same buttons, the new GUID and port.
fn retarget(binding: &str, guid: &str, port: i64) -> String {
    static PORT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(^|,)port:\d+").unwrap());
    static GUID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(^|,)guid:[0-9a-f]+").unwrap());
    let b = unquote(binding);
    let b = PORT.replace(&b, format!("${{1}}port:{port}").as_str()).into_owned();
    GUID.replace(&b, format!("${{1}}guid:{guid}").as_str()).into_owned()
}

/// Point players at controllers in qt-config.ini's [Controls]: each given
/// player gets a { guid, port } (keeping its own button choices when it was
/// set up for a controller already) or 'off' (not connected). Players not
/// given stay as the emulator has them. Values get "\default=false", or the
/// emulator would use its defaults instead.
pub async fn write_switch_players(user_dir: &str, players: &Value) -> Result<(), String> {
    let user_dir = user_dir.to_string();
    let players = players.clone();
    tauri::async_runtime::spawn_blocking(move || write_switch_players_sync(&user_dir, &players)).await.map_err(|e| e.to_string())?
}

fn write_switch_players_sync(user_dir: &str, players: &Value) -> Result<(), String> {
    let file = join(&[user_dir, "config", "qt-config.ini"]);
    let text = fs::read_to_string(&file).map_err(|e| e.to_string())?;
    let backup = format!("{file}.launcher-backup");
    if !Path::new(&backup).exists() {
        fs::write(&backup, &text).map_err(|e| e.to_string())?;
    }
    let nl = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let mut lines: Vec<String> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l).to_string()).collect();
    let start = lines.iter().position(|l| l.trim() == "[Controls]").ok_or("The emulator’s settings have no controls yet. Start it once first.")?;
    static SEC: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*\[.+\]\s*$").unwrap());
    let end = lines.iter().enumerate().position(|(i, l)| i > start && SEC.is_match(l)).unwrap_or(lines.len());
    let mut index: HashMap<String, usize> = HashMap::new();
    for (i, line) in lines.iter().enumerate().take(end).skip(start + 1) {
        if let Some(eq) = line.find('=').filter(|&e| e > 0) {
            index.insert(line[..eq].to_string(), i);
        }
    }
    let get = |lines: &Vec<String>, k: &str| index.get(k).map(|&i| lines[i][k.len() + 1..].to_string());
    let mut added: Vec<String> = Vec::new();
    let set = |lines: &mut Vec<String>, added: &mut Vec<String>, k: &str, v: &str| {
        for (key, val) in [(k.to_string(), v.to_string()), (format!("{k}\\default"), "false".to_string())] {
            match index.get(&key) {
                Some(&i) => lines[i] = format!("{key}={val}"),
                None => added.push(format!("{key}={val}")),
            }
        }
    };
    let Some(map) = players.as_object() else { return Ok(()) };
    for (num, want) in map {
        if want == "off" {
            set(&mut lines, &mut added, &format!("player_{num}_connected"), "false");
            continue;
        }
        let guid = want["guid"].as_str().unwrap_or("");
        let port = want["port"].as_i64().unwrap_or(0);
        // Button choices to start from: the player's own, else player 1's, else yuzu's.
        let from: i64 = if is_sdl(get(&lines, &format!("player_{num}_button_a")).as_deref()) {
            num.parse().unwrap_or(0)
        } else if is_sdl(get(&lines, "player_0_button_a").as_deref()) {
            0
        } else {
            -1
        };
        for (key, def) in PLAYER_KEYS {
            let own = if from >= 0 { get(&lines, &format!("player_{from}_{key}")) } else { None };
            let value = match (own.filter(|o| is_sdl(Some(o))), def) {
                (Some(own), _) => retarget(&own, guid, port),
                (None, Some(def)) => format!("engine:sdl,port:{port},guid:{guid},{def}"),
                (None, None) => format!("engine:sdl,motion:0,port:{port},guid:{guid}"),
            };
            set(&mut lines, &mut added, &format!("player_{num}_{key}"), &format!("\"{value}\""));
        }
        set(&mut lines, &mut added, &format!("player_{num}_connected"), "true");
        if get(&lines, &format!("player_{num}_type")).is_none() {
            set(&mut lines, &mut added, &format!("player_{num}_type"), "0");
        }
    }
    // New keys go at the end of the section (before its blank line).
    let mut at = end;
    while at > start + 1 && lines[at - 1].trim().is_empty() {
        at -= 1;
    }
    lines.splice(at..at, added);
    crate::util::atomic_write(Path::new(&file), lines.join(nl))
}
