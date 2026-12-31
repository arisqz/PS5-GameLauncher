//! Steam games the user owns but hasn't installed (port of main/steamowned.js),
//! read from the Steam client's own caches (no sign-in, no Web API key,
//! nothing sent anywhere):
//!
//!  - appcache\packageinfo.vdf: the packages (licences) the client knows, each
//!    with the app ids it grants. Package 0 is Steam's own base package. The
//!    cache is shared by every account used on the PC, so with several accounts
//!    the list is narrowed to apps the signed-in account has in its own
//!    userdata\<account>\config\localconfig.vdf.
//!  - appcache\appinfo.vdf: name, type, supported systems, install folder and
//!    depot sizes of every app the client knows. Since late 2026 Steam splits
//!    it into 256 shards, appcache\appinfo\appinfo_00.vdf … appinfo_ff.vdf
//!    (format 42), and deletes appinfo.vdf.

use crate::vdf;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::{
    collections::HashSet,
    fs,
    path::Path,
    sync::LazyLock,
};

/// Binary KeyValues reader (types 0 = section, 1 = string, 2 = int32, 3 = float, 7 = uint64, 8 = end).
struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
    strings: Option<&'a [String]>,
}

const MAX_KV_DEPTH: usize = 64;

impl Reader<'_> {
    fn u32_at(&self, at: usize) -> Result<u32, String> {
        let end = at.checked_add(4).ok_or("truncated file")?;
        self.buf.get(at..end).map(|b| u32::from_le_bytes(b.try_into().unwrap())).ok_or_else(|| "truncated file".to_string())
    }
    fn cstr(&mut self) -> Result<String, String> {
        let rest = self.buf.get(self.pos..).ok_or("truncated file")?;
        let e = rest.iter().position(|&b| b == 0).ok_or("truncated file")?;
        let s = String::from_utf8_lossy(&rest[..e]).into_owned();
        self.pos = self.pos.checked_add(e + 1).ok_or("truncated file")?;
        Ok(s)
    }
    fn key(&mut self) -> Result<String, String> {
        match self.strings {
            None => self.cstr(),
            Some(strings) => {
                let i = self.u32_at(self.pos)? as usize;
                self.pos = self.pos.checked_add(4).ok_or("truncated file")?;
                Ok(strings.get(i).cloned().unwrap_or_else(|| "undefined".into()))
            }
        }
    }
    fn kv(&mut self) -> Result<Map<String, Value>, String> {
        self.kv_depth(0)
    }
    fn kv_depth(&mut self, depth: usize) -> Result<Map<String, Value>, String> {
        if depth >= MAX_KV_DEPTH {
            return Err("KeyValues nesting too deep".into());
        }
        let mut obj = Map::new();
        loop {
            let Some(&t) = self.buf.get(self.pos) else { return Ok(obj) };
            self.pos += 1;
            if t == 0x08 {
                return Ok(obj);
            }
            let name = self.key()?;
            let v = match t {
                0x00 => Value::Object(self.kv_depth(depth + 1)?),
                0x01 => Value::String(self.cstr()?),
                0x02 => {
                    let v = self.u32_at(self.pos)? as i32;
                    self.pos += 4;
                    json!(v)
                }
                0x03 => {
                    let v = f32::from_bits(self.u32_at(self.pos)?);
                    self.pos += 4;
                    json!(v as f64)
                }
                0x07 => {
                    let end = self.pos.checked_add(8).ok_or("truncated file")?;
                    let b = self.buf.get(self.pos..end).ok_or("truncated file")?;
                    self.pos = end;
                    json!(u64::from_le_bytes(b.try_into().unwrap()).to_string())
                }
                other => return Err(format!("unknown KeyValues type {other}")),
            };
            obj.insert(name, v);
        }
    }
}

fn u32_at(buf: &[u8], at: usize) -> Result<u32, String> {
    let end = at.checked_add(4).ok_or("truncated file")?;
    buf.get(at..end).map(|b| u32::from_le_bytes(b.try_into().unwrap())).ok_or_else(|| "truncated file".to_string())
}

/// Package id -> app ids, from packageinfo.vdf (format 27 / 28).
fn read_packages(buf: &[u8]) -> Result<Vec<(u32, Vec<u32>, bool)>, String> {
    let magic = u32_at(buf, 0)?;
    if magic != 0x06565527 && magic != 0x06565528 {
        return Err("unknown packageinfo.vdf format".into());
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
    let mut r = Reader { buf, pos: 8, strings: None };
    let mut out = Vec::new();
    loop {
        let id = r.u32_at(r.pos)?;
        r.pos += 4;
        if id == 0xffff_ffff {
            break;
        }
        r.pos += 20 + 4 + if magic == 0x06565528 { 8 } else { 0 }; // sha1, change number, PICS token
        let data = r.kv()?;
        let p = data.get(&id.to_string()).or_else(|| data.values().next()).cloned().unwrap_or(json!({}));
        let apps = p["appids"].as_object().map(|a| a.values().map(|v| crate::util::num(v) as u32).collect()).unwrap_or_default();
        out.push((id, apps, expired(&p, now)));
    }
    Ok(out)
}

fn first_appinfo(data: Map<String, Value>) -> Value {
    data.get("appinfo").cloned().or_else(|| data.values().next().cloned()).unwrap_or(json!({}))
}

/// Calls f(id, appinfo) for the apps in `wanted`, from appinfo.vdf (format 28 / 29) or one shard (format 2A).
fn each_app(buf: &[u8], wanted: &HashSet<u32>, f: &mut dyn FnMut(u32, Value)) -> Result<(), String> {
    let magic = u32_at(buf, 0)?;
    if magic == 0x0756442a {
        return each_shard_app(buf, wanted, f);
    }
    let mut strings: Vec<String> = Vec::new();
    let mut start = 8;
    if magic == 0x07564429 {
        // Format 29: key names come from a string table at the offset after the universe.
        let raw_p = buf.get(8..16).map(|b| i64::from_le_bytes(b.try_into().unwrap())).ok_or("truncated file")?;
        if raw_p < 0 {
            return Err("invalid string table offset".into());
        }
        let mut p = raw_p as usize;
        let count = u32_at(buf, p)? as usize;
        p = p.checked_add(4).ok_or("truncated file")?;
        strings.reserve(count.min(buf.len().saturating_sub(p)));
        for _ in 0..count {
            let rest = buf.get(p..).ok_or("truncated file")?;
            let rel = rest.iter().position(|&b| b == 0).ok_or("truncated file")?;
            strings.push(String::from_utf8_lossy(&rest[..rel]).into_owned());
            p = p.checked_add(rel + 1).ok_or("truncated file")?;
        }
        start = 16;
    } else if magic != 0x07564428 {
        return Err("unknown appinfo.vdf format".into());
    }
    let mut r = Reader { buf, pos: start, strings: (magic == 0x07564429).then_some(strings.as_slice()) };
    loop {
        let id = r.u32_at(r.pos)?;
        if id == 0 {
            break;
        }
        let size = r.u32_at(r.pos.checked_add(4).ok_or("truncated file")?)? as usize;
        let end = r.pos.checked_add(8).and_then(|v| v.checked_add(size)).ok_or("truncated file")?;
        if end > buf.len() {
            return Err("truncated file".into());
        }
        if wanted.contains(&id) {
            // info state, last updated, PICS token, sha1, change number, binary sha1
            r.pos = r.pos.checked_add(8 + 4 + 4 + 8 + 20 + 4 + 20).ok_or("truncated file")?;
            if r.pos < end {
                if let Ok(data) = r.kv() {
                    f(id, first_appinfo(data));
                }
            }
        }
        r.pos = end;
    }
    Ok(())
}

/// One appinfo shard (format 42, see github.com/xPaw/SteamAppInfo): a 44-byte
/// header, an index of apps, the shard's string table, then each app's data
/// (a 20-byte SHA-1 and its binary KeyValues, keys from the string table).
fn each_shard_app(buf: &[u8], wanted: &HashSet<u32>, f: &mut dyn FnMut(u32, Value)) -> Result<(), String> {
    let count = u32_at(buf, 16)?;
    let index_size = u32_at(buf, 20)? as usize;
    let string_count = u32_at(buf, 24)? as usize;
    let table_size = u32_at(buf, 28)? as usize;
    let index = 44usize;
    let mut p = index.checked_add(index_size).ok_or("truncated file")?;
    let data = p.checked_add(table_size).ok_or("truncated file")?;
    if data > buf.len() {
        return Err("truncated file".into());
    }
    let mut strings = Vec::with_capacity(string_count.min(table_size));
    for _ in 0..string_count {
        let rest = buf.get(p..).ok_or("truncated file")?;
        let rel = rest.iter().position(|&b| b == 0).ok_or("truncated file")?;
        strings.push(String::from_utf8_lossy(&rest[..rel]).into_owned());
        p = p.checked_add(rel + 1).ok_or("truncated file")?;
    }
    let mut r = Reader { buf, pos: 0, strings: Some(&strings) };
    let mut p = index;
    for _ in 0..count {
        let id = u32_at(buf, p)?;
        let offset = u32_at(buf, p.checked_add(4).ok_or("truncated file")?)? as usize;
        let summary = u32_at(buf, p.checked_add(12).ok_or("truncated file")?)? as usize;
        p = p.checked_add(16).and_then(|v| v.checked_add(summary)).ok_or("truncated file")?;
        if !wanted.contains(&id) {
            continue;
        }
        let pos = data.checked_add(offset).and_then(|v| v.checked_add(20)).ok_or("truncated file")?;
        if pos >= buf.len() {
            continue;
        }
        r.pos = pos; // binary SHA-1
        if let Ok(kv) = r.kv() {
            f(id, first_appinfo(kv));
        }
    }
    Ok(())
}

/// The shard an app's info is in: low byte of the MurmurHash3 finalizer of its id.
fn shard_of(appid: u32) -> String {
    let mut h = appid;
    h ^= h >> 16;
    h = h.wrapping_mul(0x85eb_ca6b);
    h ^= h >> 13;
    h = h.wrapping_mul(0xc2b2_ae35);
    h ^= h >> 16;
    format!("{:02x}", h & 0xff)
}

/// Calls f(id, appinfo) for the apps in `wanted`, from the shards when Steam
/// has them (only the shards those apps are in), else from appinfo.vdf.
fn read_apps(steam_path: &str, wanted: &HashSet<u32>, f: &mut dyn FnMut(u32, Value)) -> Result<(), String> {
    let cache = Path::new(steam_path).join("appcache");
    let dir = cache.join("appinfo");
    static SHARD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^appinfo_[0-9a-f]{2}\.vdf$").unwrap());
    let shards: Vec<String> = fs::read_dir(&dir).map(|rd| rd.flatten().filter_map(|e| e.file_name().into_string().ok()).filter(|n| SHARD.is_match(n)).collect()).unwrap_or_default();
    if shards.is_empty() {
        let buf = fs::read(cache.join("appinfo.vdf")).map_err(|e| e.to_string())?;
        return each_app(&buf, wanted, f);
    }
    let need: HashSet<String> = wanted.iter().map(|&id| shard_of(id)).collect();
    let mut seen: HashSet<u32> = HashSet::new();
    let first: Vec<&String> = shards.iter().filter(|s| need.contains(&s[8..10].to_lowercase())).collect();
    for s in &first {
        let Ok(buf) = fs::read(dir.join(s)) else { continue };
        let _ = each_app(&buf, wanted, &mut |id, a| {
            seen.insert(id);
            f(id, a)
        });
    }
    // Fallback only if zero wanted apps matched the MurmurHash3-predicted shards
    // (meaning a future Steam build changed its shard mapping). Delisted/DLC IDs
    // from packageinfo.vdf are routinely absent from every shard, so scanning
    // all 256 shards whenever `left` is non-empty wastes huge disk I/O and RAM.
    if seen.is_empty() && !wanted.is_empty() {
        for s in shards.iter().filter(|s| !first.contains(s)) {
            let Ok(buf) = fs::read(dir.join(s)) else { continue };
            let _ = each_app(&buf, wanted, f);
        }
    }
    Ok(())
}

/* Accounts -------------------------------------------------------------- */

const ID64_BASE: u64 = 76561197960265728;

/// The account Steam is (or was last) signed in with, and how many accounts
/// have been used on this PC. From logs\connection_log.txt ("[Logged On, …]
/// [U:1:<account>]"), else the newest entry of config\loginusers.vdf.
pub fn steam_accounts(steam_path: &str) -> (Option<String>, usize) {
    let mut active = None;
    let mut count = 0;
    if let Ok(text) = fs::read_to_string(Path::new(steam_path).join("config").join("loginusers.vdf")) {
        let root = vdf::parse(&text);
        if let Some(users) = vdf::get_ci(&root, &["users"]).and_then(|u| u.as_object()) {
            let mut list: Vec<(String, bool, f64)> = users
                .iter()
                .filter_map(|(id64, u)| {
                    let acc = id64.parse::<u64>().ok()?.checked_sub(ID64_BASE)?.to_string();
                    Some((acc, vdf::str_ci(u, &["MostRecent"]) == Some("1"), vdf::str_ci(u, &["Timestamp"]).and_then(|t| t.parse().ok()).unwrap_or(0.0)))
                })
                .collect();
            count = users.len();
            let pick = list.iter().find(|u| u.1).cloned().or_else(|| {
                list.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal));
                list.first().cloned()
            });
            active = pick.map(|p| p.0);
        }
    }
    if let Ok(mut f) = fs::File::open(Path::new(steam_path).join("logs").join("connection_log.txt")) {
        use std::io::{Read, Seek, SeekFrom};
        let size = f.metadata().map(|m| m.len()).unwrap_or(0);
        let len = size.min(256 * 1024);
        let mut buf = vec![0u8; len as usize];
        if f.seek(SeekFrom::Start(size - len)).is_ok() && f.read_exact(&mut buf).is_ok() {
            static LOGGED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[Logged On, [^\]]*\] \[U:1:(\d+)\]").unwrap());
            let text = String::from_utf8_lossy(&buf);
            if let Some(c) = LOGGED.captures_iter(&text).last() {
                active = Some(c[1].to_string());
            }
        }
    }
    (active, count)
}

/// App ids the account has its own settings for (played, installed, updated…).
fn account_apps(steam_path: &str, account: &str) -> Option<HashSet<String>> {
    let text = fs::read_to_string(Path::new(steam_path).join("userdata").join(account).join("config").join("localconfig.vdf")).ok()?;
    let root = vdf::parse(&text);
    let apps = vdf::get_ci(&root, &["UserLocalConfigStore", "Software", "Valve", "Steam", "apps"]).and_then(|a| a.as_object()).cloned().unwrap_or_default();
    Some(apps.keys().cloned().collect())
}

/* Owned games ----------------------------------------------------------- */

// Not games to show: test and experimental servers, dedicated servers, playtests.
static NOT_GAMES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\b(test server|experimental server|public test|dedicated server|playtest)\b").unwrap());

pub struct Owned {
    pub appid: String,
    pub name: String,
}

fn supported_game(oslist: &Value) -> bool {
    // Missing metadata is common. Keep Windows titles available through Proton.
    if !crate::util::truthy(oslist) {
        return true;
    }
    let platforms = crate::util::js_str(oslist).to_ascii_lowercase();
    platforms.contains("windows") || (cfg!(target_os = "linux") && platforms.contains("linux"))
}

#[test]
fn owned_games_include_native_and_proton_titles() {
    assert!(supported_game(&Value::Null));
    assert!(supported_game(&json!("windows")));
    assert_eq!(supported_game(&json!("linux,macos")), cfg!(target_os = "linux"));
    assert!(!supported_game(&json!("macos")));
}

/// Owned games (and demos) that aren't installed. installed: the app ids that have an appmanifest.
pub fn owned_not_installed(steam_path: &str, all_accounts: bool, installed: &HashSet<String>, exclude: impl Fn(&str, &str) -> bool) -> Result<Vec<Owned>, String> {
    let cache = Path::new(steam_path).join("appcache");
    let pk = fs::read(cache.join("packageinfo.vdf")).map_err(|e| e.to_string())?;
    let mut owned: HashSet<u32> = HashSet::new();
    for (id, apps, _) in read_packages(&pk)? {
        if id != 0 {
            owned.extend(apps);
        }
    }
    // Several accounts on this PC share the cache: leave out what only another
    // account knows. A game no account knows yet stays: Steam lists a game in an
    // account's localconfig.vdf only once it's been used (or Steam closes), so
    // one just added to the library would otherwise never show.
    let (active, count) = steam_accounts(steam_path);
    let mine = match (&active, !all_accounts && count > 1) {
        (Some(a), true) => account_apps(steam_path, a),
        _ => None,
    };
    let mut others: HashSet<String> = HashSet::new();
    if let (Some(mine), Some(active)) = (&mine, &active) {
        for d in fs::read_dir(Path::new(steam_path).join("userdata")).map(|rd| rd.flatten().filter_map(|e| e.file_name().into_string().ok()).collect::<Vec<_>>()).unwrap_or_default() {
            if d == *active || !d.chars().all(|c| c.is_ascii_digit()) || d.is_empty() {
                continue;
            }
            for id in account_apps(steam_path, &d).unwrap_or_default() {
                if !mine.contains(&id) {
                    others.insert(id);
                }
            }
        }
    }
    let mut out: Vec<(u32, Owned)> = Vec::new();
    read_apps(steam_path, &owned, &mut |id, a| {
        let c = &a["common"];
        let kind = crate::util::js_str(&c["type"]).to_lowercase();
        let name = match &c["name"] {
            Value::String(s) if !s.is_empty() => s.clone(),
            _ => return,
        };
        if kind != "game" && kind != "demo" {
            return;
        }
        if !supported_game(&c["oslist"]) {
            return;
        }
        let sid = id.to_string();
        if installed.contains(&sid) || NOT_GAMES.is_match(&name) || exclude(&sid, &name) || others.contains(&sid) {
            return;
        }
        out.push((id, Owned { appid: sid, name }));
    })?;
    Ok(out.into_iter().map(|(_, o)| o).collect())
}

/// What installing a game needs: its install folder and sizes (Windows, public branch).
pub fn app_details(steam_path: &str, appid: &str) -> Option<Value> {
    let id: u32 = appid.parse().ok()?;
    let mut found: Option<Value> = None;
    let _ = read_apps(steam_path, &HashSet::from([id]), &mut |_, a| found = Some(a));
    let found = found?;
    let c = &found["common"];
    let (mut size, mut download) = (0f64, 0f64);
    if let Some(depots) = found["depots"].as_object() {
        for (id, d) in depots {
            if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) || !d.is_object() {
                continue;
            }
            if crate::util::truthy(&d["dlcappid"]) || crate::util::truthy(&d["depotfromapp"]) || crate::util::truthy(&d["sharedinstall"]) {
                continue; // DLC, redistributables
            }
            let os = &d["config"]["oslist"];
            if crate::util::truthy(os) && !crate::util::js_str(os).to_lowercase().contains("windows") {
                continue;
            }
            let m = &d["manifests"]["public"];
            if !m.is_object() {
                continue;
            }
            size += crate::util::num(&m["size"]);
            download += crate::util::num(&m["download"]);
        }
    }
    let name = c["name"].as_str().unwrap_or("").to_string();
    let installdir = found["config"]["installdir"].as_str().filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| name.clone());
    Some(json!({ "name": name, "installdir": installdir, "size": size, "download": download }))
}

// Adapted from ByTiku’s v2.1.0 fork (issue #52).
fn expired(package: &Value, now: u64) -> bool {
    ["expirytime", "expirytimeclient"].iter().any(|key| {
        let expiry = vdf::get_ci(package, &["extended", key]).map(crate::util::num).unwrap_or(0.0) as u64;
        expiry > 0 && expiry < now
    })
}

fn account_number(id: &str) -> Option<String> {
    let n = u32::try_from(id.parse::<u64>().ok()?.checked_sub(ID64_BASE)?).ok()?;
    (n > 0 && id.len() == 17).then(|| n.to_string())
}

pub fn linked(app: &tauri::AppHandle) -> Option<String> {
    account_number(crate::setting(app, "profileSteamId64").as_str()?)
}

fn accounts(sp: &str) -> Vec<Value> {
    let Ok(text) = fs::read_to_string(Path::new(sp).join("config/loginusers.vdf")) else {return vec![]};
    let root = vdf::parse(&text);
    let Some(users) = vdf::get_ci(&root,&["users"]).and_then(Value::as_object) else {return vec![]};
    let (active,_) = steam_accounts(sp);
    users.iter().filter_map(|(id,u)| {
        let n = account_number(id)?;
        let name = vdf::str_ci(u,&["PersonaName"]).filter(|s| !s.is_empty()).unwrap_or(id);
        Some(json!({"id":id,"name":name,"active":Some(n)==active}))
    }).collect()
}

fn account_known_apps(steam_path: &str, account: &str, times: &mut Map<String, Value>) -> HashSet<String> {
    let mut apps = HashSet::new();
    let base = Path::new(steam_path).join("userdata").join(account);
    if let Ok(text) = fs::read_to_string(base.join("config").join("localconfig.vdf")) {
        let root = vdf::parse(&text);
        if let Some(m) = vdf::get_ci(&root, &["UserLocalConfigStore", "Software", "Valve", "Steam", "apps"]).and_then(|a| a.as_object()) {
            for (id, app) in m {
                if id.parse::<u32>().is_err() {continue;}
                apps.insert(id.clone());
                let minutes = vdf::str_ci(app,&["Playtime"]).and_then(|s|s.parse::<u32>().ok()).unwrap_or_default();
                let last = vdf::str_ci(app,&["LastPlayed"]).and_then(|s|s.parse::<u32>().ok()).unwrap_or_default();
                if minutes>0 || last>0 {times.insert(id.clone(),json!([minutes, u64::from(last)*1000]));}
            }
        }
    }
    if let Ok(text) = fs::read_to_string(base.join("7").join("remote").join("sharedconfig.vdf")) {
        let root = vdf::parse(&text);
        for root_key in ["UserRoamingConfigStore", "UserLocalConfigStore"] {
            if let Some(m) = vdf::get_ci(&root, &[root_key, "Software", "Valve", "Steam", "apps"]).and_then(|a| a.as_object()) {
                apps.extend(m.keys().filter(|k| !k.is_empty() && k.chars().all(|c| c.is_ascii_digit())).cloned());
            }
        }
    }
    let prefix = format!("usergamestats_{account}_");
    if let Ok(rd) = fs::read_dir(Path::new(steam_path).join("appcache").join("stats")) {
        for ent in rd.flatten() {
            if let Ok(name) = ent.file_name().into_string() {
                let low = name.to_ascii_lowercase();
                if let Some(rest) = low.strip_prefix(&prefix) {
                    if let Some(appid) = rest.strip_suffix(".bin") {
                        if !appid.is_empty() && appid.chars().all(|c| c.is_ascii_digit()) {
                            apps.insert(appid.to_string());
                        }
                    }
                }
            }
        }
    }
    apps
}


pub async fn profile_view(app: &tauri::AppHandle, mode:&str) -> Result<Value,String> {
    let Some(sp) = crate::scanner::find_steam_path_cached().await else { return Ok(json!({"accounts":[],"known":[]})) };
    let id = crate::setting(app,"profileSteamId64").as_str().unwrap_or("").to_string();
    let path = sp.clone();
    let list = tauri::async_runtime::spawn_blocking(move || accounts(&path)).await.map_err(|e|e.to_string())?;
    if mode=="list" { return Ok(json!(list)); }
    let linked = account_number(&id).filter(|_| list.iter().any(|a| a["id"]==id));
    let cache = crate::launcher(app).dirs.data.join(format!("steam-owned-{}.json",linked.as_deref().unwrap_or("none")));
    if mode=="sync" {
        if linked.is_none(){return Err("Link a local Steam account first.".into());}
        let key = crate::steamfriends::api_key(app).ok_or("Set a Steam Web API key in Steam Friends first.")?;
        let data: Value = crate::metadata::client().get("https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/")
            .query(&[("key",key.as_str()),("steamid",id.as_str()),("include_played_free_games","1")])
            .timeout(std::time::Duration::from_secs(15)).send().await.ok().and_then(|r|r.error_for_status().ok())
            .ok_or("Steam could not refresh this account.")?.json().await.map_err(|_|"Invalid response from Steam.")?;
        let games = data["response"]["games"].as_array().ok_or("Steam did not return this library. Check Game details privacy.")?;
        let ids:Vec<String> = games.iter().filter_map(|g|g["appid"].as_u64().map(|n|n.to_string())).collect();
        if ids.len()!=games.len() {return Err("Incomplete Steam library.".into());}
        let dest = cache.clone();
        tauri::async_runtime::spawn_blocking(move || crate::util::atomic_write(&dest, serde_json::to_vec(&ids).unwrap()))
            .await.map_err(|e|e.to_string())??;
    }
    let filter = crate::setting(app,"filterExpiredSteam")==true;
    tauri::async_runtime::spawn_blocking(move || {
        let mut times = Map::new();
        let mut known = HashSet::new();
        let mut others = HashSet::new();
        let mut expired = HashSet::new();
        let mut owned:Option<HashSet<String>> = None;
        if let Some(acc) = linked {
            known = account_known_apps(&sp,&acc,&mut times);
            owned = fs::read(cache).ok().and_then(|b|serde_json::from_slice(&b).ok());
            for a in &list {
                if let Some(n) = a["id"].as_str().and_then(account_number).filter(|n| n!=&acc) {
                    others.extend(account_apps(&sp,&n).unwrap_or_default());
                }
            }
            others.retain(|n|!known.contains(n));
        }
        if filter {
            if let Some(packages) = fs::read(Path::new(&sp).join("appcache/packageinfo.vdf")).ok().and_then(|b|read_packages(&b).ok()) {
                let mut valid = HashSet::new();
                for (id,apps,old) in packages {
                    if id==0 {continue;}
                    if old {expired.extend(apps);} else {valid.extend(apps);}
                }
                expired.retain(|i| !valid.contains(i));
            }
        }
        json!({"accounts":list,"times":times,"known":known,"others":others,"expired":expired,"owned":owned})
    }).await.map_err(|e|e.to_string())
}

#[test]
fn profile_ids_and_expiration_are_conservative() {
    assert_eq!(account_number("76561197960265729").as_deref(),Some("1"));
    assert_eq!(account_number("../1"),None);
    assert_eq!(account_number("99999999999999999"),None);
    assert!(!expired(&json!({"billingtype":2,"extended":{"subscriptionappid":1}}),100));
    assert!(!expired(&json!({"extended":{"ExpiryTime":101}}),100));
    assert!(expired(&json!({"extended":{"expirytime":"99"}}),100));
}
