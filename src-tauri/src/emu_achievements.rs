//! Achievements / trophies for emulated games, shown in the same PS5 trophy
//! UI as Steam achievements (Home trophy box, GameHub card, full trophy list,
//! and live trophy pop-ups while playing):
//!
//! - RPCS3 (PS3): reads local PS3 trophies directly from
//!   `dev_hdd0/home/*/trophy/<NPCOMMID>/TROPCONF.SFM` + `TROPUSR.DAT` (and falls
//!   back to `PS3_GAME/TROPDIR/<NPCOMMID>/TROPHY.TRP` before first launch).
//!   Works 100% offline with zero configuration.
//! - shadPS4 (PS4): reads local PS4 trophies from
//!   `<user>/trophy/<TITLE_ID>/Xml/TROP.XML` + `Icons/TROP*.PNG`. Works 100%
//!   offline with zero configuration.
//! - DuckStation (PS1), PCSX2 (PS2), Dolphin (GameCube / Wii): reads
//!   RetroAchievements via the official Web API (`API_GetGameList.php` +
//!   `API_GetGameInfoAndUserProgress.php`). Auto-detects the user's RA username
//!   from the emulators' own config files, and stores the RA Web API key
//!   encrypted with Windows DPAPI (`secure.rs`).

use crate::util::{dirname, join, now_ms, send, truthy};
use crate::{emus, launcher, library, secure};
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex,
    },
    time::Duration,
};
use tauri::AppHandle;

const RA_API: &str = "https://retroachievements.org/API";
const RA_BADGE: &str = "https://media.retroachievements.org/Badge";
const FRESH: i64 = 60 * 1000;
const RA_LIST_FRESH: i64 = 7 * 24 * 60 * 60 * 1000;
const LOCAL_POLL: u64 = 2000;
const RA_POLL: u64 = 20_000;
/// Microseconds between 0001-01-01 00:00:00 UTC and 1970-01-01 00:00:00 UTC (Sony CellRtcTick / OrbisRtcTick epoch).
const SONY_EPOCH_US: u64 = 62_135_596_800_000_000;

struct Watch {
    stop: Arc<AtomicBool>,
}

/// Allowed local icon sources served via `app://emuicon/<token>.png`.
#[derive(Clone)]
pub enum IconSource {
    File(PathBuf),
    TrpEntry { trp: PathBuf, offset: u64, size: u64 },
}

pub struct EmuAchievements {
    creds_file: PathBuf,
    creds: Mutex<Value>,
    cache: Mutex<HashMap<String, Value>>,
    ra_lists: Mutex<HashMap<u32, (i64, Vec<RaGame>)>>,
    icons: Mutex<HashMap<String, IconSource>>,
    watches: Mutex<HashMap<String, Watch>>,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct RaGame {
    id: u64,
    title: String,
    #[serde(default)]
    norm: String,
}

impl EmuAchievements {
    pub fn new(creds_file: PathBuf) -> Self {
        let creds: Value = fs::read_to_string(&creds_file)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        Self {
            creds_file,
            creds: Mutex::new(creds),
            cache: Mutex::new(HashMap::new()),
            ra_lists: Mutex::new(HashMap::new()),
            icons: Mutex::new(HashMap::new()),
            watches: Mutex::new(HashMap::new()),
        }
    }
}

fn st(app: &AppHandle) -> &EmuAchievements {
    &launcher(app).inner().emu_achievements
}

fn save_creds(app: &AppHandle) {
    let s = st(app);
    let text = serde_json::to_string_pretty(&*s.creds.lock().unwrap()).unwrap_or_default();
    if let Some(dir) = s.creds_file.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let _ = crate::util::atomic_write(&s.creds_file, text);
}

pub(crate) fn register_icon(app: &AppHandle, key: &str, src: IconSource) -> String {
    let mut h = Sha256::new();
    h.update(key.as_bytes());
    let hex: String = h.finalize()[..12].iter().map(|b| format!("{b:02x}")).collect();
    st(app).icons.lock().unwrap().insert(hex.clone(), src);
    format!("app://emuicon/{hex}.png")
}

/// Read an allowlisted local trophy PNG icon for `protocol.rs` (`app://emuicon/<token>.png`).
pub fn read_icon(app: &AppHandle, rel: &str) -> Option<Vec<u8>> {
    let token = rel.strip_suffix(".png")?;
    let src = st(app).icons.lock().unwrap().get(token).cloned()?;
    match src {
        IconSource::File(p) => fs::read(p).ok(),
        IconSource::TrpEntry { trp, offset, size } => {
            if size > 4 * 1024 * 1024 {
                return None;
            }
            use std::io::{Read, Seek, SeekFrom};
            let mut f = fs::File::open(trp).ok()?;
            f.seek(SeekFrom::Start(offset)).ok()?;
            let mut buf = vec![0u8; size as usize];
            f.read_exact(&mut buf).ok()?;
            Some(buf)
        }
    }
}

/* ------------------------------------------------------------------ */
/* RetroAchievements credentials (DPAPI-sealed) + auto-detection       */
/* ------------------------------------------------------------------ */

fn ini_value(path: &Path, section: &str, key: &str) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    let mut in_sec = false;
    for raw in text.lines() {
        let line = raw.trim();
        if line.starts_with('[') && line.ends_with(']') {
            in_sec = line[1..line.len() - 1].trim().eq_ignore_ascii_case(section);
            continue;
        }
        if !in_sec || line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            if k.trim().eq_ignore_ascii_case(key) {
                let val = v.trim().trim_matches('"').to_string();
                if !val.is_empty() {
                    return Some(val);
                }
            }
        }
    }
    None
}

/// Auto-detect the user's RetroAchievements username from configured DuckStation, PCSX2, or Dolphin settings.
fn detect_ra_username(app: &AppHandle) -> Option<String> {
    let ems = crate::setting(app, "emulators");
    let checks = [
        ("duckstation", "settings.ini", "Cheevos", "Username"),
        ("pcsx2", "inis/PCSX2.ini", "Achievements", "Username"),
        ("dolphin", "Config/RetroAchievements.ini", "Cheevos", "Username"),
    ];
    for (id, rel, sec, key) in checks {
        let exe = ems[id]["exe"].as_str().unwrap_or("");
        if exe.is_empty() {
            continue;
        }
        if let Some((dir, _)) = emus::user_dir(id, exe) {
            let file = PathBuf::from(join(&[&dir, rel]));
            if let Some(u) = ini_value(&file, sec, key) {
                return Some(u);
            }
        }
    }
    None
}

fn ra_credentials(app: &AppHandle) -> (Option<String>, Option<String>) {
    let c = st(app).creds.lock().unwrap().clone();
    let user = c["username"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| detect_ra_username(app));
    let key = if truthy(&c["key"]) { secure::open(&c["key"]) } else { None };
    (user, key)
}

pub fn ra_state(app: &AppHandle) -> Value {
    let c = st(app).creds.lock().unwrap().clone();
    let saved_user = c["username"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from);
    let detected = detect_ra_username(app);
    let has_key = truthy(&c["key"]) && secure::open(&c["key"]).is_some();
    json!({
        "username": saved_user.clone().or_else(|| detected.clone()).unwrap_or_default(),
        "savedUsername": saved_user.unwrap_or_default(),
        "detectedUsername": detected.unwrap_or_default(),
        "hasKey": has_key,
    })
}

pub fn ra_set(app: &AppHandle, data: &Value) -> Result<Value, String> {
    let mut c = st(app).creds.lock().unwrap();
    if let Some(u) = data.get("username").and_then(|v| v.as_str()) {
        let trimmed = u.trim();
        if trimmed.is_empty() {
            if let Some(m) = c.as_object_mut() {
                m.remove("username");
            }
        } else {
            c["username"] = json!(trimmed);
        }
    }
    let from_clipboard = truthy(&data["fromClipboard"]);
    let raw_key = if from_clipboard {
        Some(crate::clipboard_text())
    } else {
        data.get("key").and_then(|v| v.as_str()).map(String::from)
    };
    if let Some(k) = raw_key {
        let cleaned = k.trim();
        if !cleaned.is_empty() {
            if cleaned.len() < 16 || !cleaned.chars().all(|ch| ch.is_ascii_alphanumeric()) {
                return Err(if from_clipboard {
                    "The clipboard doesn’t look like a RetroAchievements Web API key.".into()
                } else {
                    "A RetroAchievements Web API key is letters and numbers (from retroachievements.org/settings).".into()
                });
            }
            let sealed = secure::seal(cleaned);
            #[cfg(target_os = "linux")]
            let sealed = sealed?;
            #[cfg(target_os = "linux")]
            secure::clear(&c["key"]);
            c["key"] = sealed;
        }
    }
    drop(c);
    save_creds(app);
    st(app).cache.lock().unwrap().clear();
    Ok(ra_state(app))
}

pub fn ra_forget(app: &AppHandle) -> Value {
    #[cfg(target_os = "linux")]
    secure::clear(&st(app).creds.lock().unwrap()["key"]);
    *st(app).creds.lock().unwrap() = json!({});
    save_creds(app);
    st(app).cache.lock().unwrap().clear();
    ra_state(app)
}

/* ------------------------------------------------------------------ */
/* XML & timestamp helpers (RPCS3 TROPCONF.SFM + shadPS4 TROP.XML)     */
/* ------------------------------------------------------------------ */

fn xml_unescape(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&#10;", " ")
        .replace("&#13;", "")
}

fn xml_attr<'a>(attrs: &'a str, name: &str) -> Option<&'a str> {
    let needle = format!("{name}=");
    let idx = attrs.find(&needle)?;
    let rest = &attrs[idx + needle.len()..];
    let q = rest.as_bytes().first().copied()?;
    if q != b'"' && q != b'\'' {
        return None;
    }
    let inner = &rest[1..];
    let end = inner.find(q as char)?;
    Some(&inner[..end])
}

fn xml_tag(body: &str, tag: &str) -> String {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let Some(start) = body.find(&open) else { return String::new() };
    let after = &body[start + open.len()..];
    let Some(gt) = after.find('>') else { return String::new() };
    let inner = &after[gt + 1..];
    let Some(end) = inner.find(&close) else { return String::new() };
    xml_unescape(inner[..end].trim())
}

fn grade_from_ttype(ttype: &str) -> &'static str {
    match ttype.trim().to_ascii_uppercase().as_str() {
        "P" | "PLATINUM" => "platinum",
        "G" | "GOLD" => "gold",
        "S" | "SILVER" => "silver",
        _ => "bronze",
    }
}

#[derive(Clone, Debug)]
struct TrophyDef {
    id: u32,
    id_str: String,
    name: String,
    desc: String,
    hidden: bool,
    grade: &'static str,
    group: u32,
    group_name: Option<String>,
    unlocked: Option<bool>,
    time_ms: Option<i64>,
}

fn parse_trophy_xml(xml: &str) -> (String, Vec<TrophyDef>) {
    static RE_TROPHY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<trophy\b([^>]*)>(.*?)</trophy>").unwrap());
    static RE_GROUP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<group\b([^>]*)>(.*?)</group>").unwrap());
    let groups: HashMap<u32, String> = RE_GROUP.captures_iter(xml).filter_map(|cap| {
        let id = xml_attr(cap.get(1)?.as_str(), "id")?.parse().ok()?;
        let name = xml_tag(cap.get(2)?.as_str(), "name");
        (!name.is_empty()).then_some((id, name))
    }).collect();
    let title = xml_tag(xml, "title-name");
    let mut out = Vec::new();
    for cap in RE_TROPHY.captures_iter(xml) {
        let attrs = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        let body = cap.get(2).map(|m| m.as_str()).unwrap_or("");
        let id_raw = xml_attr(attrs, "id").unwrap_or("0").trim();
        let Ok(id) = id_raw.parse::<u32>() else { continue };
        let hidden = matches!(xml_attr(attrs, "hidden").unwrap_or("no").to_ascii_lowercase().as_str(), "yes" | "true" | "1");
        let grade = grade_from_ttype(xml_attr(attrs, "ttype").unwrap_or("B"));
        let unlocked = xml_attr(attrs, "unlocked").map(|u| matches!(u.to_ascii_lowercase().as_str(), "true" | "yes" | "1"));
        let time_ms = xml_attr(attrs, "timestamp").and_then(parse_sony_or_unix_ts);
        let name = xml_tag(body, "name");
        let desc = xml_tag(body, "detail");
        let group = xml_attr(attrs, "gid").and_then(|v| v.parse::<u32>().ok()).unwrap_or_default();
        out.push(TrophyDef {
            group,
            group_name: groups.get(&group).cloned(),
            id,
            id_str: format!("{id:03}"),
            name: if name.is_empty() { format!("Trophy {id:03}") } else { name },
            desc,
            hidden,
            grade,
            unlocked,
            time_ms,
        });
    }
    (title, out)
}

fn parse_sony_or_unix_ts(raw: &str) -> Option<i64> {
    let n = raw.trim().parse::<u64>().ok()?;
    if n == 0 {
        return None;
    }
    if n > SONY_EPOCH_US {
        // Sony CellRtcTick / OrbisRtcTick (microseconds since 0001-01-01 UTC)
        Some(((n - SONY_EPOCH_US) / 1000) as i64)
    } else if n > 1_000_000_000_000 {
        // Already milliseconds
        Some(n as i64)
    } else if n > 946_684_800 {
        // Unix seconds (after year 2000)
        Some((n * 1000) as i64)
    } else {
        None
    }
}

/* ------------------------------------------------------------------ */
/* RPCS3 (PS3) local trophies: TROPCONF.SFM + TROPUSR.DAT + TROPHY.TRP */
/* ------------------------------------------------------------------ */

/// Parse RPCS3's `TROPUSR.DAT` binary trophy progress file -> map of trophy_id -> (unlocked, time_ms).
fn parse_tropusr_dat(bytes: &[u8]) -> Option<HashMap<u32, (bool, Option<i64>)>> {
    if bytes.len() < 64 {
        return None;
    }
    // Standard PS3 TROPUSR.DAT magic: 0x81 0x8F 0x54 0xAD
    if bytes[0..4] != [0x81, 0x8F, 0x54, 0xAD] {
        return None;
    }
    let u32_be = |off: usize| -> Option<u32> {
        let s: [u8; 4] = bytes.get(off..off + 4)?.try_into().ok()?;
        Some(u32::from_be_bytes(s))
    };
    let u64_be = |off: usize| -> Option<u64> {
        let s: [u8; 8] = bytes.get(off..off + 8)?.try_into().ok()?;
        Some(u64::from_be_bytes(s))
    };
    let dir_count = u32_be(0x10)? as usize;
    let mut map = HashMap::new();
    for i in 0..dir_count.min(64) {
        let base = 0x40 + i * 32;
        if base + 32 > bytes.len() {
            break;
        }
        let rec_type = u32_be(base)?;
        let rec_size = u32_be(base + 4)? as usize;
        let rec_offset = u64_be(base + 16)? as usize;
        let rec_count = u32_be(base + 24)? as usize;
        // Type 6 = Trophy unlock info records (112 bytes each: 0x10=id, 0x14=state, 0x20=timestamp_us)
        if rec_type == 6 && rec_size >= 0x28 {
            for r in 0..rec_count.min(1024) {
                let off = rec_offset.saturating_add(r.saturating_mul(rec_size));
                if off + 0x28 > bytes.len() {
                    break;
                }
                let id = u32_be(off + 0x10)?;
                let state = u32_be(off + 0x14)?;
                let tick = u64_be(off + 0x20)?;
                let unlocked = state != 0;
                let ts = if unlocked && tick > SONY_EPOCH_US {
                    Some(((tick - SONY_EPOCH_US) / 1000) as i64)
                } else {
                    None
                };
                map.insert(id, (unlocked, ts));
            }
        }
    }
    Some(map)
}

/// Parse an unencrypted PS3 `TROPHY.TRP` archive header -> map of filename -> (offset, size).
fn parse_trp_index(bytes: &[u8]) -> Option<HashMap<String, (u64, u64)>> {
    if bytes.len() < 64 || bytes[0..4] != [0xDC, 0xA2, 0x4D, 0x00] {
        return None;
    }
    let u32_be = |off: usize| -> Option<u32> { Some(u32::from_be_bytes(bytes.get(off..off + 4)?.try_into().ok()?)) };
    let u64_be = |off: usize| -> Option<u64> { Some(u64::from_be_bytes(bytes.get(off..off + 8)?.try_into().ok()?)) };
    let count = u32_be(0x10)? as usize;
    let entry_size = (u32_be(0x14)? as usize).max(64);
    let mut out = HashMap::new();
    for i in 0..count.min(2048) {
        let base = 0x40 + i * entry_size;
        if base + 48 > bytes.len() {
            break;
        }
        let name_bytes = &bytes[base..base + 32];
        let nul = name_bytes.iter().position(|&c| c == 0).unwrap_or(32);
        let name = String::from_utf8_lossy(&name_bytes[..nul]).to_string();
        let offset = u64_be(base + 32)?;
        let size = u64_be(base + 40)?;
        if !name.is_empty() {
            out.insert(name.to_ascii_uppercase(), (offset, size));
        }
    }
    Some(out)
}

/// Map launcher 2-letter language code to Sony PS3 `TROP_XX.SFM` suffix.
fn ps3_lang_sfm(lang: &str) -> Option<&'static str> {
    match lang {
        "de" => Some("TROP_04.SFM"),
        "es" => Some("TROP_03.SFM"),
        "fr" => Some("TROP_02.SFM"),
        "pt" => Some("TROP_07.SFM"),
        "ru" => Some("TROP_08.SFM"),
        "zh" => Some("TROP_11.SFM"),
        _ => None,
    }
}

fn find_rpcs3_npcommid_in_game(game_path: &str) -> Option<(String, Option<PathBuf>)> {
    for rel in ["PS3_GAME/TROPDIR", "TROPDIR"] {
        let tropdir = PathBuf::from(join(&[game_path, rel]));
        let Ok(rd) = fs::read_dir(&tropdir) else { continue };
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                let name = entry.file_name().to_string_lossy().to_string();
                let trp = p.join("TROPHY.TRP");
                return Some((name, trp.is_file().then_some(trp)));
            }
        }
    }
    None
}

fn find_rpcs3_trophy_dir(rpcs3_dir: &str, game: &Value) -> (Option<PathBuf>, Option<PathBuf>) {
    let game_path = game["path"].as_str().unwrap_or("");
    let game_name = game["name"].as_str().unwrap_or("");
    let from_game = if !game_path.is_empty() { find_rpcs3_npcommid_in_game(game_path) } else { None };
    let npcommid = from_game.as_ref().map(|(id, _)| id.clone());
    let trp_file = from_game.and_then(|(_, t)| t);

    #[cfg(windows)]
    let home_root = PathBuf::from(join(&[rpcs3_dir, "dev_hdd0", "home"]));
    #[cfg(target_os = "linux")]
    let home_root = PathBuf::from(emus::rpcs3_hdd0(rpcs3_dir)).join("home");
    let mut user_dirs: Vec<PathBuf> = fs::read_dir(&home_root)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path().join("trophy"))
        .filter(|p| p.is_dir())
        .collect();
    user_dirs.sort();

    // 1. Direct NPCOMMID match (exact, fast)
    if let Some(ref npid) = npcommid {
        for troot in &user_dirs {
            let cand = troot.join(npid);
            if cand.join("TROPCONF.SFM").is_file() {
                return (Some(cand), trp_file);
            }
        }
    }

    // 2. Title match across installed trophy folders (handles PKG / installed games where TROPDIR isn't next to game_path)
    let want_norm = norm_title(game_name);
    if !want_norm.is_empty() {
        for troot in &user_dirs {
            let Ok(rd) = fs::read_dir(troot) else { continue };
            for entry in rd.flatten() {
                let cand = entry.path();
                let sfm = cand.join("TROPCONF.SFM");
                if let Ok(xml) = fs::read_to_string(&sfm) {
                    let t = xml_tag(&xml, "title-name");
                    if !t.is_empty() && norm_title(&t) == want_norm {
                        return (Some(cand), trp_file);
                    }
                }
            }
        }
    }

    (None, trp_file)
}

fn read_rpcs3(app: &AppHandle, game: &Value, lang: &str) -> Option<(Value, Option<PathBuf>)> {
    let exe = game["exe"].as_str().unwrap_or("");
    if exe.is_empty() {
        return None;
    }
    #[cfg(windows)]
    let rpcs3_dir = dirname(exe);
    #[cfg(target_os = "linux")]
    let rpcs3_dir = emus::user_dir("rpcs3",exe)?.0;
    let (trophy_dir, trp_file) = find_rpcs3_trophy_dir(&rpcs3_dir, game);

    if let Some(dir) = trophy_dir {
        let sfm_path = ps3_lang_sfm(lang)
            .map(|f| dir.join(f))
            .filter(|p| p.is_file())
            .unwrap_or_else(|| dir.join("TROPCONF.SFM"));
        let xml = fs::read_to_string(&sfm_path).ok()?;
        let (_, defs) = parse_trophy_xml(&xml);
        if defs.is_empty() {
            return None;
        }
        let usr_path = dir.join("TROPUSR.DAT");
        let progress = fs::read(&usr_path).ok().and_then(|b| parse_tropusr_dat(&b));
        let known = progress.is_some();
        let prog_map = progress.unwrap_or_default();

        let mut list = Vec::with_capacity(defs.len());
        let mut unlocked_count = 0usize;
        for d in defs {
            let (achieved, time_ms) = prog_map.get(&d.id).cloned().unwrap_or((false, None));
            if achieved {
                unlocked_count += 1;
            }
            let icon_file = dir.join(format!("TROP{:03}.PNG", d.id));
            let icon = if icon_file.is_file() {
                let key = icon_file.to_string_lossy().into_owned();
                Some(register_icon(app, &key, IconSource::File(icon_file)))
            } else {
                None
            };
            list.push(json!({
                "id": d.id_str,
                "name": d.name,
                "desc": d.desc,
                "hidden": d.hidden,
                "grade": d.grade,
                "group": d.group, "groupName": d.group_name,
                "icon": icon,
                "iconGray": icon,
                "achieved": achieved,
                "time": time_ms,
                "rarity": Value::Null,
            }));
        }
        let total = list.len();
        let out = json!({
            "appId": format!("game:{}", game["id"].as_str().unwrap_or("")),
            "total": total,
            "unlocked": unlocked_count,
            "percent": if total > 0 { unlocked_count * 100 / total } else { 0 },
            "known": known,
            "source": "rpcs3",
            "list": list,
            "updated": now_ms(),
            "error": Value::Null,
        });
        return Some((out, Some(usr_path)));
    }

    // Fallback: unlaunched PS3 game with a TROPHY.TRP archive in TROPDIR
    if let Some(trp) = trp_file {
        let bytes = fs::read(&trp).ok()?;
        let idx = parse_trp_index(&bytes)?;
        let sfm_key = ps3_lang_sfm(lang).filter(|k| idx.contains_key(*k)).unwrap_or("TROPCONF.SFM");
        let (off, sz) = *idx.get(sfm_key)?;
        let xml = String::from_utf8_lossy(bytes.get(off as usize..(off + sz) as usize)?);
        let (_, defs) = parse_trophy_xml(&xml);
        if defs.is_empty() {
            return None;
        }
        let mut list = Vec::with_capacity(defs.len());
        for d in defs {
            let png_name = format!("TROP{:03}.PNG", d.id);
            let icon = idx.get(&png_name).map(|&(o, s)| {
                register_icon(
                    app,
                    &format!("{}#{}", trp.to_string_lossy(), png_name),
                    IconSource::TrpEntry { trp: trp.clone(), offset: o, size: s },
                )
            });
            list.push(json!({
                "id": d.id_str,
                "name": d.name,
                "desc": d.desc,
                "hidden": d.hidden,
                "grade": d.grade,
                "group": d.group, "groupName": d.group_name,
                "icon": icon,
                "iconGray": icon,
                "achieved": false,
                "time": Value::Null,
                "rarity": Value::Null,
            }));
        }
        let total = list.len();
        let out = json!({
            "appId": format!("game:{}", game["id"].as_str().unwrap_or("")),
            "total": total,
            "unlocked": 0,
            "percent": 0,
            "known": true,
            "source": "rpcs3",
            "list": list,
            "updated": now_ms(),
            "error": Value::Null,
        });
        return Some((out, None));
    }

    None
}

/* ------------------------------------------------------------------ */
/* shadPS4 (PS4) local trophies: <user>/trophy/<TITLE_ID>/Xml/TROP.XML */
/* ------------------------------------------------------------------ */

fn find_shadps4_trophy_dir(exe: &str, title_id: &str) -> Option<PathBuf> {
    if title_id.is_empty() {
        return None;
    }
    let mut roots = Vec::new();
    if let Some((udir, _)) = emus::user_dir("shadps4", exe) {
        roots.push(PathBuf::from(join(&[&udir, "trophy"])));
        roots.push(PathBuf::from(join(&[&udir, "user", "trophy"])));
    }
    let exe_dir = dirname(exe);
    roots.push(PathBuf::from(join(&[&exe_dir, "user", "trophy"])));
    roots.push(PathBuf::from(join(&[&exe_dir, "trophy"])));

    let want = title_id.to_ascii_uppercase();
    for root in roots {
        let exact = root.join(&want);
        if exact.join("Xml").join("TROP.XML").is_file() {
            return Some(exact);
        }
        if let Ok(rd) = fs::read_dir(&root) {
            for entry in rd.flatten() {
                if entry.file_name().to_string_lossy().eq_ignore_ascii_case(&want) {
                    let p = entry.path();
                    if p.join("Xml").join("TROP.XML").is_file() {
                        return Some(p);
                    }
                }
            }
        }
    }
    None
}

fn read_shadps4(app: &AppHandle, game: &Value) -> Option<(Value, Option<PathBuf>)> {
    let exe = game["exe"].as_str().unwrap_or("");
    let title_id = game["titleId"].as_str().unwrap_or("");
    if exe.is_empty() || title_id.is_empty() {
        return None;
    }
    let dir = find_shadps4_trophy_dir(exe, title_id)?;
    let xml_path = dir.join("Xml").join("TROP.XML");
    let xml = fs::read_to_string(&xml_path).ok()?;
    let (_, defs) = parse_trophy_xml(&xml);
    if defs.is_empty() {
        return None;
    }

    let icons_dir = dir.join("Icons");
    let mut list = Vec::with_capacity(defs.len());
    let mut unlocked_count = 0usize;
    for d in defs {
        let achieved = d.unlocked.unwrap_or(false);
        if achieved {
            unlocked_count += 1;
        }
        let icon_file = [format!("TROP{:03}.PNG", d.id), format!("TROP{:03}.png", d.id)]
            .into_iter()
            .map(|f| icons_dir.join(f))
            .find(|p| p.is_file());
        let icon = icon_file.map(|p| {
            let key = p.to_string_lossy().into_owned();
            register_icon(app, &key, IconSource::File(p))
        });
        list.push(json!({
            "id": d.id_str,
            "name": d.name,
            "desc": d.desc,
            "hidden": d.hidden,
            "grade": d.grade,
            "group": d.group, "groupName": d.group_name,
            "icon": icon,
            "iconGray": icon,
            "achieved": achieved,
            "time": if achieved { d.time_ms } else { None },
            "rarity": Value::Null,
        }));
    }
    let total = list.len();
    let out = json!({
        "appId": format!("game:{}", game["id"].as_str().unwrap_or("")),
        "total": total,
        "unlocked": unlocked_count,
        "percent": if total > 0 { unlocked_count * 100 / total } else { 0 },
        "known": true,
        "source": "shadps4",
        "list": list,
        "updated": now_ms(),
        "error": Value::Null,
    });
    Some((out, Some(xml_path)))
}

/* ------------------------------------------------------------------ */
/* RetroAchievements (DuckStation PS1, PCSX2 PS2, Dolphin GC & Wii)    */
/* ------------------------------------------------------------------ */

fn ra_console_id(platform: &str) -> Option<u32> {
    match platform {
        "ps1" => Some(12),
        "ps2" => Some(21),
        "gc" => Some(16),
        "wii" => Some(19),
        _ => None,
    }
}

fn norm_title(s: &str) -> String {
    static PARENS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*[\(\[][^\)\]]*[\)\]]").unwrap());
    static NON_ALNUM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^a-z0-9]+").unwrap());
    let stripped = PARENS.replace_all(s, " ");
    let lower = stripped.to_lowercase().replace('&', " and ");
    let clean = NON_ALNUM.replace_all(&lower, " ");
    clean.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn strip_the(s: &str) -> &str {
    s.strip_prefix("the ").unwrap_or(s)
}

fn match_ra_game(list: &[RaGame], game_name: &str) -> Option<u64> {
    let want = norm_title(game_name);
    if want.is_empty() {
        return None;
    }
    let want_no_the = strip_the(&want);
    // 1. Exact normalized title match
    if let Some(g) = list.iter().find(|g| g.norm == want) {
        return Some(g.id);
    }
    // 2. Exact match ignoring leading "the" or trailing ", the"
    if let Some(g) = list.iter().find(|g| {
        let gn = strip_the(&g.norm);
        gn == want_no_the || g.norm.strip_suffix(" the").is_some_and(|x| x == want_no_the)
    }) {
        return Some(g.id);
    }
    // 3. Strong prefix/containment match (for subtitles like "Metal Gear Solid" vs "Metal Gear Solid: Integral")
    let mut best: Option<(usize, u64)> = None;
    for g in list {
        let gn = strip_the(&g.norm);
        if gn.len() < 4 || want_no_the.len() < 4 {
            continue;
        }
        // Skip hacks/subsets tagged with ~Hack~ or [Subset ...] in original RA title
        if g.title.starts_with('~') || g.title.contains("[Subset") {
            continue;
        }
        if gn == want_no_the {
            return Some(g.id);
        }
        if gn.starts_with(want_no_the) || want_no_the.starts_with(gn) {
            let diff = gn.len().abs_diff(want_no_the.len());
            if diff <= 12 && best.map_or(true, |(bd, _)| diff < bd) {
                best = Some((diff, g.id));
            }
        }
    }
    best.map(|(_, id)| id)
}

/// Parse RetroAchievements `"YYYY-MM-DD HH:MM:SS"` UTC string -> Unix ms.
fn parse_ra_date(s: &str) -> Option<i64> {
    let s = s.trim();
    if s.len() < 19 {
        return None;
    }
    let y: i64 = s[0..4].parse().ok()?;
    let m: i64 = s[5..7].parse().ok()?;
    let d: i64 = s[8..10].parse().ok()?;
    let hh: i64 = s[11..13].parse().ok()?;
    let mm: i64 = s[14..16].parse().ok()?;
    let ss: i64 = s[17..19].parse().ok()?;
    // Howard Hinnant's civil-from-days formula (UTC)
    let y_adj = if m <= 2 { y - 1 } else { y };
    let era = y_adj.div_euclid(400);
    let yoe = y_adj.rem_euclid(400);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let secs = days * 86400 + hh * 3600 + mm * 60 + ss;
    Some(secs * 1000)
}

async fn ra_game_list(app: &AppHandle, api_key: &str, console_id: u32) -> Result<Vec<RaGame>, String> {
    if let Some((at, list)) = st(app).ra_lists.lock().unwrap().get(&console_id) {
        if now_ms() - *at < RA_LIST_FRESH {
            return Ok(list.clone());
        }
    }
    let disk = launcher(app).dirs.data.join(format!("ra-list-{console_id}.json"));
    if let Ok(meta) = fs::metadata(&disk) {
        if let Ok(mod_t) = meta.modified() {
            let age_ms = mod_t.elapsed().map(|d| d.as_millis() as i64).unwrap_or(RA_LIST_FRESH);
            if age_ms < RA_LIST_FRESH {
                if let Ok(raw) = fs::read_to_string(&disk) {
                    if let Ok(mut list) = serde_json::from_str::<Vec<RaGame>>(&raw) {
                        for g in &mut list {
                            if g.norm.is_empty() {
                                g.norm = norm_title(&g.title);
                            }
                        }
                        st(app).ra_lists.lock().unwrap().insert(console_id, (now_ms(), list.clone()));
                        return Ok(list);
                    }
                }
            }
        }
    }

    static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
        reqwest::Client::builder()
            .user_agent("PS5GameLauncher/2.0")
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap()
    });
    let res = CLIENT
        .get(format!("{RA_API}/API_GetGameList.php"))
        .query(&[("y", api_key), ("i", &console_id.to_string()), ("f", "1")])
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("RetroAchievements returned HTTP {}", res.status().as_u16()));
    }
    let arr: Vec<Value> = res.json().await.map_err(|e| e.to_string())?;
    let mut list = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(id) = item["ID"].as_u64() else { continue };
        let title = item["Title"].as_str().unwrap_or("").to_string();
        if title.is_empty() {
            continue;
        }
        let norm = norm_title(&title);
        list.push(RaGame { id, title, norm });
    }
    if let Ok(text) = serde_json::to_string(&list) {
        let _ = crate::util::atomic_write(&disk, text);
    }
    st(app).ra_lists.lock().unwrap().insert(console_id, (now_ms(), list.clone()));
    Ok(list)
}

async fn read_retroachievements(app: &AppHandle, game: &Value) -> Result<Option<Value>, String> {
    let plat = game["platform"].as_str().unwrap_or("");
    let Some(console_id) = ra_console_id(plat) else {
        return Ok(None);
    };
    let (user, key) = ra_credentials(app);
    let (Some(user), Some(key)) = (user, key) else {
        return Ok(Some(json!({
            "appId": format!("game:{}", game["id"].as_str().unwrap_or("")),
            "total": 0,
            "unlocked": 0,
            "percent": 0,
            "known": false,
            "source": "retroachievements",
            "list": [],
            "updated": now_ms(),
            "error": "Add your RetroAchievements username and Web API key in Settings › Users and Accounts › Achievements.",
        })));
    };

    let games = ra_game_list(app, &key, console_id).await?;
    let name = game["name"].as_str().unwrap_or("");
    let Some(ra_id) = match_ra_game(&games, name) else {
        return Ok(None);
    };

    static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
        reqwest::Client::builder()
            .user_agent("PS5GameLauncher/2.0")
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap()
    });
    let res = CLIENT
        .get(format!("{RA_API}/API_GetGameInfoAndUserProgress.php"))
        .query(&[("y", key.as_str()), ("u", user.as_str()), ("g", &ra_id.to_string())])
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("RetroAchievements returned HTTP {}", res.status().as_u16()));
    }
    let body: Value = res.json().await.map_err(|e| e.to_string())?;
    let players = body["NumDistinctPlayersCasual"].as_f64().unwrap_or(0.0).max(1.0);
    let Some(achs) = body["Achievements"].as_object() else {
        return Ok(None);
    };
    let mut rows: Vec<(i64, Value)> = Vec::with_capacity(achs.len());
    let mut unlocked = 0usize;
    for (aid, a) in achs {
        let earned_hc = a["DateEarnedHardcore"].as_str().and_then(parse_ra_date);
        let earned_sc = a["DateEarned"].as_str().and_then(parse_ra_date);
        let time_ms = earned_hc.or(earned_sc);
        let achieved = time_ms.is_some();
        if achieved {
            unlocked += 1;
        }
        let badge = a["BadgeName"].as_str().unwrap_or("");
        let icon = if badge.is_empty() { None } else { Some(format!("{RA_BADGE}/{badge}.png")) };
        let icon_gray = if badge.is_empty() { None } else { Some(format!("{RA_BADGE}/{badge}_lock.png")) };
        let awarded = a["NumAwarded"].as_f64().unwrap_or(0.0);
        let rarity = if body["NumDistinctPlayersCasual"].as_f64().unwrap_or(0.0) > 0.0 {
            Some(((awarded / players) * 100.0).clamp(0.0, 100.0))
        } else {
            None
        };
        let order = a["DisplayOrder"].as_i64().unwrap_or(0);
        let pts = a["Points"].as_u64().unwrap_or(0);
        rows.push((
            order,
            json!({
                "id": aid,
                "name": a["Title"].as_str().unwrap_or(""),
                "desc": a["Description"].as_str().unwrap_or(""),
                "hidden": false,
                "points": pts,
                "hardcore": earned_hc.is_some(),
                "icon": icon,
                "iconGray": icon_gray,
                "achieved": achieved,
                "time": time_ms,
                "rarity": rarity,
            }),
        ));
    }
    rows.sort_by_key(|(ord, _)| *ord);
    let list: Vec<Value> = rows.into_iter().map(|(_, v)| v).collect();
    let total = list.len();
    if total == 0 {
        return Ok(None);
    }
    Ok(Some(json!({
        "appId": format!("game:{}", game["id"].as_str().unwrap_or("")),
        "total": total,
        "unlocked": unlocked,
        "percent": unlocked * 100 / total,
        "known": true,
        "source": "retroachievements",
        "raGameId": ra_id,
        "list": list,
        "updated": now_ms(),
        "error": Value::Null,
    })))
}

/* ------------------------------------------------------------------ */
/* Public entrypoint + live in-game trophy watcher                     */
/* ------------------------------------------------------------------ */

pub fn supports_game(g: &Value) -> bool {
    g["source"].as_str() == Some("emulator")
        && matches!(g["emu"].as_str().unwrap_or(""), "rpcs3" | "shadps4" | "duckstation" | "pcsx2" | "dolphin")
}

async fn read_game(app: &AppHandle, g: &Value, lang: &str) -> (Option<Value>, Option<PathBuf>) {
    match g["emu"].as_str().unwrap_or("") {
        "rpcs3" => {
            let app_c = app.clone();
            let g_c = g.clone();
            let l_c = lang.to_string();
            match tauri::async_runtime::spawn_blocking(move || read_rpcs3(&app_c, &g_c, &l_c)).await {
                Ok(Some((v, p))) => (Some(v), p),
                _ => (None, None),
            }
        }
        "shadps4" => {
            let app_c = app.clone();
            let g_c = g.clone();
            match tauri::async_runtime::spawn_blocking(move || read_shadps4(&app_c, &g_c)).await {
                Ok(Some((v, p))) => (Some(v), p),
                _ => (None, None),
            }
        }
        "duckstation" | "pcsx2" | "dolphin" => match read_retroachievements(app, g).await {
            Ok(v) => (v, None),
            Err(e) => (
                Some(json!({
                    "appId": format!("game:{}", g["id"].as_str().unwrap_or("")),
                    "total": 0,
                    "unlocked": 0,
                    "percent": 0,
                    "known": false,
                    "source": "retroachievements",
                    "list": [],
                    "updated": now_ms(),
                    "error": e,
                })),
                None,
            ),
        },
        _ => (None, None),
    }
}

/// Read achievements for an emulated game (`achievements:get` with `"game:<id>"`).
pub async fn get(app: &AppHandle, game_id: &str, opts: &Value) -> Result<Value, String> {
    if crate::setting(app, "emulatorAchievements") == Value::Bool(false) {
        return Ok(Value::Null);
    }
    let Some(g) = library::find(app, game_id) else {
        return Ok(Value::Null);
    };
    if !supports_game(&g) {
        return Ok(Value::Null);
    }
    let lang = opts["lang"].as_str().unwrap_or("en").to_string();
    let ck = format!("{game_id}|{lang}");
    let refresh = truthy(&opts["refresh"]);
    if !refresh {
        if let Some(c) = st(app).cache.lock().unwrap().get(&ck).cloned() {
            if now_ms() - c["updated"].as_i64().unwrap_or(0) <= FRESH {
                return Ok(c);
            }
        }
    }
    let (out, _) = read_game(app, &g, &lang).await;
    if let Some(v) = out {
        st(app).cache.lock().unwrap().insert(ck, v.clone());
        Ok(v)
    } else {
        Ok(Value::Null)
    }
}

pub fn on_running(app: &AppHandle, list: &Value) {
    let mut now: HashMap<String, Value> = HashMap::new();
    if crate::setting(app, "emulatorAchievements") != Value::Bool(false) {
        for r in list.as_array().cloned().unwrap_or_default() {
            let Some(id) = r["id"].as_str() else { continue };
            let Some(g) = library::find(app, id) else { continue };
            if supports_game(&g) {
                now.insert(id.to_string(), g);
            }
        }
    }
    let mut watches = st(app).watches.lock().unwrap();
    let gone: Vec<String> = watches.keys().filter(|k| !now.contains_key(*k)).cloned().collect();
    for gid in gone {
        if let Some(w) = watches.remove(&gid) {
            w.stop.store(true, Ordering::SeqCst);
        }
    }
    for (gid, g) in now {
        if watches.contains_key(&gid) {
            continue;
        }
        let stop = Arc::new(AtomicBool::new(false));
        watches.insert(gid.clone(), Watch { stop: stop.clone() });
        let app = app.clone();
        tauri::async_runtime::spawn(async move { watch_emu(app, gid, g, stop).await });
    }
}

async fn file_mtime(path: &Path) -> Option<std::time::SystemTime> {
    tokio::fs::metadata(path).await.ok()?.modified().ok()
}

async fn watch_emu(app: AppHandle, gid: String, g: Value, stop: Arc<AtomicBool>) {
    let is_local = matches!(g["emu"].as_str().unwrap_or(""), "rpcs3" | "shadps4");
    if !is_local {
        let (u, k) = ra_credentials(&app);
        if u.is_none() || k.is_none() {
            return;
        }
    }
    let lang = crate::setting(&app, "language").as_str().unwrap_or("en").to_string();
    let (first, mut watch_file) = read_game(&app, &g, &lang).await;
    let mut seeded = first.as_ref().is_some_and(|v| truthy(&v["known"]));
    let mut have: HashSet<String> = first
        .as_ref()
        .and_then(|v| v["list"].as_array())
        .into_iter()
        .flatten()
        .filter(|a| truthy(&a["achieved"]))
        .filter_map(|a| a["id"].as_str().map(String::from))
        .collect();
    let mut mtime = match &watch_file {
        Some(p) => file_mtime(p).await,
        None => None,
    };

    let poll_ms = if is_local { LOCAL_POLL } else { RA_POLL };
    loop {
        tokio::time::sleep(Duration::from_millis(poll_ms)).await;
        let ended = stop.load(Ordering::SeqCst);
        if ended {
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
        let should_check = if ended || !is_local {
            true
        } else {
            let m = match &watch_file {
                Some(p) => file_mtime(p).await,
                None => None,
            };
            if watch_file.is_none() {
                // Game might create its trophy folder on first launch!
                true
            } else if m.is_some() && m != mtime {
                mtime = m;
                true
            } else {
                false
            }
        };
        if should_check {
            let (now_val, new_path) = read_game(&app, &g, &lang).await;
            if watch_file.is_none() && new_path.is_some() {
                watch_file = new_path;
                mtime = match &watch_file {
                    Some(p) => file_mtime(p).await,
                    None => None,
                };
            }
            if let Some(now) = now_val {
                if now["total"].as_u64().unwrap_or(0) > 0 && truthy(&now["known"]) {
                    st(&app).cache.lock().unwrap().insert(format!("{gid}|{lang}"), now.clone());
                    let app_id = format!("game:{gid}");
                    if !seeded {
                        seeded = true;
                        for a in now["list"].as_array().into_iter().flatten() {
                            if truthy(&a["achieved"]) {
                                if let Some(id) = a["id"].as_str() {
                                    have.insert(id.to_string());
                                }
                            }
                        }
                        send(&app, "achievements:changed", json!({ "appId": app_id, "gameId": gid }));
                    } else {
                        let mut fresh: Vec<Value> = now["list"]
                            .as_array()
                            .cloned()
                            .unwrap_or_default()
                            .into_iter()
                            .filter(|a| truthy(&a["achieved"]) && a["id"].as_str().is_some_and(|id| !have.contains(id)))
                            .collect();
                        if !fresh.is_empty() {
                            for a in &fresh {
                                have.insert(a["id"].as_str().unwrap_or_default().to_string());
                            }
                            send(&app, "achievements:changed", json!({ "appId": app_id, "gameId": gid }));
                            fresh.sort_by_key(|a| a["time"].as_i64().unwrap_or(0));
                            let all = now["unlocked"].as_u64().unwrap_or(0) >= now["total"].as_u64().unwrap_or(0);
                            let last = fresh.len() - 1;
                            for (i, a) in fresh.into_iter().enumerate() {
                                let is_plat = a["grade"].as_str() == Some("platinum") || (all && i == last);
                                send(
                                    &app,
                                    "notify",
                                    json!({
                                        "title": g["name"],
                                        "body": a["name"],
                                        "image": a["icon"],
                                        "icon": "trophy",
                                        "kind": "trophy",
                                        "template": "B",
                                        "appId": app_id,
                                        "achievementId": a["id"],
                                        "complete": is_plat,
                                    }),
                                );
                            }
                        }
                    }
                }
            }
        }
        if ended {
            return;
        }
    }
}

pub fn stop(app: &AppHandle) {
    for (_, w) in st(app).watches.lock().unwrap().drain() {
        w.stop.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_rpcs3_and_shadps4_xml() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
        <trophyconf version="1.1">
          <title-name>Demon's Souls</title-name>
          <trophy id="000" hidden="no" ttype="P" unlocked="false">
            <name>Toughest Soul Trophy</name>
            <detail>All Trophies Obtained</detail>
          </trophy>
          <group id="01"><name>Expansion</name></group>
          <trophy id="001" gid="001" hidden="yes" ttype="G" unlocked="true" timestamp="1700000000">
            <name>Phalanx's Trophy</name>
            <detail>Slayer of Demon &amp; Hero</detail>
          </trophy>
        </trophyconf>"#;
        let (title, defs) = parse_trophy_xml(xml);
        assert_eq!(title, "Demon's Souls");
        assert_eq!(defs.len(), 2);
        assert_eq!(defs[0].grade, "platinum");
        assert!(!defs[0].hidden);
        assert_eq!(defs[0].unlocked, Some(false));
        assert_eq!(defs[1].grade, "gold");
        assert_eq!(defs[0].group, 0);
        assert_eq!(defs[1].group_name.as_deref(), Some("Expansion"));
        assert!(defs[1].hidden);
        assert_eq!(defs[1].unlocked, Some(true));
        assert_eq!(defs[1].desc, "Slayer of Demon & Hero");
        assert_eq!(defs[1].time_ms, Some(1_700_000_000_000));
    }

    #[test]
    fn parses_tropusr_dat_unlocks_and_ticks() {
        // Minimal valid TROPUSR.DAT with 1 directory entry (Type 6) and 2 trophy records
        let mut buf = vec![0u8; 0x40 + 32 + 2 * 112];
        buf[0..4].copy_from_slice(&[0x81, 0x8F, 0x54, 0xAD]);
        buf[0x10..0x14].copy_from_slice(&1u32.to_be_bytes()); // dir_count = 1
        let d = 0x40;
        buf[d..d + 4].copy_from_slice(&6u32.to_be_bytes()); // type = 6
        buf[d + 4..d + 8].copy_from_slice(&112u32.to_be_bytes()); // size = 112
        buf[d + 16..d + 24].copy_from_slice(&((0x40 + 32) as u64).to_be_bytes()); // offset
        buf[d + 24..d + 28].copy_from_slice(&2u32.to_be_bytes()); // count = 2
        // Record 0: id=0, unlocked=0
        let r0 = 0x40 + 32;
        buf[r0 + 0x10..r0 + 0x14].copy_from_slice(&0u32.to_be_bytes());
        buf[r0 + 0x14..r0 + 0x18].copy_from_slice(&0u32.to_be_bytes());
        // Record 1: id=1, unlocked=1, timestamp = 1700000000s after Unix epoch
        let r1 = r0 + 112;
        buf[r1 + 0x10..r1 + 0x14].copy_from_slice(&1u32.to_be_bytes());
        buf[r1 + 0x14..r1 + 0x18].copy_from_slice(&1u32.to_be_bytes());
        let tick = SONY_EPOCH_US + 1_700_000_000u64 * 1_000_000;
        buf[r1 + 0x20..r1 + 0x28].copy_from_slice(&tick.to_be_bytes());

        let parsed = parse_tropusr_dat(&buf).unwrap();
        assert_eq!(parsed.get(&0), Some(&(false, None)));
        assert_eq!(parsed.get(&1), Some(&(true, Some(1_700_000_000_000))));
    }

    #[test]
    fn parses_ra_dates_and_matches_titles() {
        assert_eq!(parse_ra_date("1970-01-01 00:00:00"), Some(0));
        assert_eq!(parse_ra_date("2024-01-01 00:00:00"), Some(1_704_067_200_000));
        let list = vec![
            RaGame { id: 100, title: "God of War".into(), norm: norm_title("God of War") },
            RaGame { id: 200, title: "Legend of Zelda, The: The Wind Waker".into(), norm: norm_title("The Legend of Zelda: The Wind Waker") },
            RaGame { id: 300, title: "~Hack~ God of War Hard".into(), norm: norm_title("~Hack~ God of War Hard") },
        ];
        assert_eq!(match_ra_game(&list, "God of War (USA)"), Some(100));
        assert_eq!(match_ra_game(&list, "The Legend of Zelda: The Wind Waker (Europe) (En,Fr,De,Es,It)"), Some(200));
    }
}
