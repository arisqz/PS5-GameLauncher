//! Steam achievements for a game, shown the PS5's trophy way (port of
//! main/achievements.js): the hub's trophy chip and card, the list
//! (renderer/js/ui/achievements.js), and a trophy pop-up when one unlocks.
//! Nothing here touches the game.
//!
//! Read first from the Steam client's own files on this PC, which need no key
//! and no network: appcache\stats\UserGameStatsSchema_<app>.bin (the list)
//! and UserGameStats_<account>_<app>.bin (which are unlocked, as the bits of
//! a stat, and when), both Steam's binary KeyValues. Without a copy on this
//! PC, the Web API fills in with the Steam Friends key (GetSchemaForGame,
//! GetPlayerAchievements). Rarity comes from
//! GetGlobalAchievementPercentagesForApp, which needs no key. While a Steam
//! game runs its stats file is watched (and, with a key, the Web API asked
//! every minute); each newly unlocked one pops up as a trophy notification.

use crate::util::{now_ms, send, truthy};
use crate::{launcher, library, scanner, steamfriends};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::AppHandle;

const API: &str = "https://api.steampowered.com";
const CDN: &str = "https://cdn.akamai.steamstatic.com/steamcommunity/public/images/apps";
const FRESH: i64 = 60 * 1000;
const RARITY_FRESH: i64 = 6 * 60 * 60 * 1000;
const FILE_POLL: u64 = 2000;
const WEB_POLL: i64 = 60 * 1000;

struct Watch {
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct Achievements {
    cache: Mutex<HashMap<String, Value>>,
    rarities: Mutex<HashMap<String, (i64, HashMap<String, f64>)>>,
    watches: Mutex<HashMap<String, Watch>>,
    lang: Mutex<String>,
}

fn st(app: &AppHandle) -> &Achievements {
    &launcher(app).inner().achievements
}

pub(crate) fn steam_lang(code: &str) -> &'static str {
    match code {
        "de" => "german",
        "fr" => "french",
        "es" => "spanish",
        "pt" => "brazilian",
        "ru" => "russian",
        "th" => "thai",
        "vi" => "vietnamese",
        "zh" => "schinese",
        _ => "english",
    }
}

pub(crate) fn cur_lang(app: &AppHandle) -> String {
    let l = st(app).lang.lock().unwrap().clone();
    if l.is_empty() {
        "english".into()
    } else {
        l
    }
}

/* Steam's binary KeyValues ------------------------------------------- */

struct Kv<'a> {
    b: &'a [u8],
    o: usize,
}

impl Kv<'_> {
    fn cstr(&mut self) -> Option<String> {
        let rest = self.b.get(self.o..)?;
        let e = rest.iter().position(|&c| c == 0)?;
        let s = String::from_utf8_lossy(&rest[..e]).into_owned();
        self.o += e + 1;
        Some(s)
    }
    fn bytes<const N: usize>(&mut self) -> Option<[u8; N]> {
        let v: [u8; N] = self.b.get(self.o..self.o + N)?.try_into().ok()?;
        self.o += N;
        Some(v)
    }
    fn map(&mut self, depth: u32) -> Option<Value> {
        let mut out = Map::new();
        while self.o < self.b.len() {
            let t = self.b[self.o];
            self.o += 1;
            if t == 8 || t == 11 {
                return Some(Value::Object(out));
            }
            let k = self.cstr()?;
            let v = match t {
                0 => {
                    if depth < 32 {
                        self.map(depth + 1)?
                    } else {
                        json!({})
                    }
                }
                1 => Value::String(self.cstr()?),
                2 | 4 | 6 => json!(i32::from_le_bytes(self.bytes::<4>()?)),
                3 => json!(f32::from_le_bytes(self.bytes::<4>()?) as f64),
                7 | 10 => json!(u64::from_le_bytes(self.bytes::<8>()?)),
                5 => {
                    let mut units = Vec::new();
                    loop {
                        let u = u16::from_le_bytes(self.bytes::<2>()?);
                        if u == 0 {
                            break;
                        }
                        units.push(u);
                    }
                    Value::String(String::from_utf16_lossy(&units))
                }
                _ => return None,
            };
            out.insert(k, v);
        }
        Some(Value::Object(out))
    }
}

pub fn read_kv(b: &[u8]) -> Option<Value> {
    Kv { b, o: 0 }.map(0)
}

/// A text in the language wanted (Steam keeps one per language, plus a token).
fn pick(v: &Value, lang: &str) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Object(m) => {
            for k in [lang, "english"] {
                if let Some(s) = m.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    return s.to_string();
                }
            }
            m.iter().find(|(k, _)| k.as_str() != "token").and_then(|(_, v)| v.as_str()).unwrap_or_default().to_string()
        }
        other => other.to_string(),
    }
}

fn num(v: &Value) -> i64 {
    v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)).or_else(|| v.as_str().and_then(|s| s.parse().ok())).unwrap_or(0)
}

/// Numeric keys in numeric order (Steam's own order).
fn sorted(m: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let mut v: Vec<_> = m.iter().collect();
    v.sort_by_key(|(k, _)| k.parse::<u64>().unwrap_or(u64::MAX));
    v
}

/* Sources -------------------------------------------------------------- */

async fn paths(app: &AppHandle) -> Result<(PathBuf, Option<String>), String> {
    let sp = scanner::find_steam_path_cached().await.ok_or_else(|| "Steam was not found on this PC.".to_string())?;
    if let Some(acc) = crate::steamowned::linked(app) {
        return Ok((PathBuf::from(sp).join("appcache").join("stats"),Some(acc)));
    }
    let sp2 = sp.clone();
    let (active, _) = tauri::async_runtime::spawn_blocking(move || crate::steamowned::steam_accounts(&sp2)).await.unwrap_or((None, 0));
    Ok((PathBuf::from(sp).join("appcache").join("stats"), active))
}

/// Read only Steam's local UserGameStatsSchema_<appId>.bin (no user stats), for external achievement schema lookup.
pub(crate) async fn local_schema(app: &AppHandle, app_id: &str, lang: &str) -> Option<Vec<Value>> {
    let (dir, _) = paths(app).await.ok()?;
    let schema_bytes = tokio::fs::read(dir.join(format!("UserGameStatsSchema_{app_id}.bin"))).await.ok()?;
    let schema = read_kv(&schema_bytes)?;
    let root = schema.get(app_id).cloned().or_else(|| schema.as_object().and_then(|m| m.values().find(|v| v.is_object()).cloned())).unwrap_or(json!({}));
    let mut list = Vec::new();
    if let Some(stats) = root.get("stats").and_then(Value::as_object) {
        for (_stat_id, stat) in sorted(stats) {
            let Some(bits) = stat.get("bits").and_then(Value::as_object) else { continue };
            for (_bit, a) in sorted(bits) {
                let Some(name) = a.get("name").and_then(Value::as_str) else { continue };
                let d = a.get("display").cloned().unwrap_or(json!({}));
                let icon = d["icon"].as_str().filter(|s| !s.is_empty()).map(|s| format!("{CDN}/{app_id}/{s}"));
                let gray = d["icon_gray"].as_str().filter(|s| !s.is_empty()).map(|s| format!("{CDN}/{app_id}/{s}"));
                let title = pick(&d["name"], lang);
                list.push(json!({
                    "id": name,
                    "name": if title.is_empty() { name.to_string() } else { title },
                    "desc": pick(&d["desc"], lang),
                    "hidden": num(&d["hidden"]) == 1,
                    "icon": icon,
                    "iconGray": gray,
                    "achieved": false,
                    "time": 0,
                }));
            }
        }
    }
    (!list.is_empty()).then_some(list)
}

/// The list from the Web API (None without a key).
pub(crate) async fn steam_web_schema(app: &AppHandle, app_id: &str, lang: &str) -> Option<Vec<Value>> {
    web_schema(app, app_id, lang).await.ok().flatten().filter(|v| !v.is_empty())
}

/// From the Steam client's files: (the list, whether this PC has the account's unlocks).
async fn local(app: &AppHandle, app_id: &str, lang: &str) -> Result<Option<(Vec<Value>, bool)>, String> {
    let (dir, account) = paths(app).await?;
    let Ok(schema_bytes) = tokio::fs::read(dir.join(format!("UserGameStatsSchema_{app_id}.bin"))).await else { return Ok(None) };
    let schema = read_kv(&schema_bytes).ok_or("Steam’s achievement list couldn’t be read.")?;
    let root = schema.get(app_id).cloned().or_else(|| schema.as_object().and_then(|m| m.values().find(|v| v.is_object()).cloned())).unwrap_or(json!({}));
    let mut user: Option<Value> = None;
    if let Some(acc) = &account {
        if let Ok(b) = tokio::fs::read(dir.join(format!("UserGameStats_{acc}_{app_id}.bin"))).await {
            user = read_kv(&b).and_then(|v| v.get("cache").cloned());
        }
    }
    let mut list = Vec::new();
    if let Some(stats) = root.get("stats").and_then(Value::as_object) {
        for (stat_id, stat) in sorted(stats) {
            let Some(bits) = stat.get("bits").and_then(Value::as_object) else { continue };
            let mine = user.as_ref().and_then(|u| u.get(stat_id)).cloned().unwrap_or(json!({}));
            let data = num(&mine["data"]) as u32;
            let times = mine["AchievementTimes"].clone();
            for (bit, a) in sorted(bits) {
                let Some(name) = a.get("name").and_then(Value::as_str) else { continue };
                let d = a.get("display").cloned().unwrap_or(json!({}));
                let b: u32 = bit.parse().unwrap_or(99);
                let achieved = b < 32 && (data >> b) & 1 == 1;
                let time = if achieved { num(&times[bit.as_str()]) * 1000 } else { 0 };
                let icon = d["icon"].as_str().filter(|s| !s.is_empty()).map(|s| format!("{CDN}/{app_id}/{s}"));
                let gray = d["icon_gray"].as_str().filter(|s| !s.is_empty()).map(|s| format!("{CDN}/{app_id}/{s}"));
                let title = pick(&d["name"], lang);
                list.push(json!({
                    "id": name,
                    "name": if title.is_empty() { name.to_string() } else { title },
                    "desc": pick(&d["desc"], lang),
                    "hidden": num(&d["hidden"]) == 1,
                    "icon": icon,
                    "iconGray": gray,
                    "achieved": achieved,
                    "time": time,
                }));
            }
        }
    }
    Ok(Some((list, user.is_some())))
}

struct WebError {
    msg: String,
    none: bool,
}

async fn api(method: &str, params: &[(&str, String)]) -> Result<Value, WebError> {
    let err = |msg: &str| WebError { msg: msg.into(), none: false };
    let res = crate::metadata::client()
        .get(format!("{API}/{method}/"))
        .query(params)
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .map_err(|_| err("Steam can’t be reached. Check the internet connection."))?;
    match res.status().as_u16() {
        401 | 403 => return Err(err("Steam didn’t share your achievements. In Steam › Profile › Edit Profile › Privacy Settings, set Game Details to Public.")),
        429 => return Err(err("Steam asked to slow down. Try again in a minute.")),
        400 => return Err(WebError { msg: "This game has no achievements on Steam.".into(), none: true }),
        s if !(200..300).contains(&s) => return Err(err(&format!("Steam answered {s}. Try again in a moment."))),
        _ => {}
    }
    res.json::<Value>().await.map_err(|e| err(&e.to_string()))
}

/// Which are unlocked, from the Web API (None without a key).
async fn web_unlocked(app: &AppHandle, app_id: &str) -> Result<Option<HashMap<String, (bool, i64)>>, WebError> {
    let Some(key) = steamfriends::api_key(app) else { return Ok(None) };
    let me = steamfriends::my_steam_id(app).await.map_err(|msg| WebError { msg, none: false })?;
    let j = api("ISteamUserStats/GetPlayerAchievements/v1", &[("key", key), ("steamid", me), ("appid", app_id.to_string())]).await?;
    let ps = &j["playerstats"];
    if !ps.is_object() || ps["success"] == json!(false) {
        return Err(WebError { msg: "Steam didn’t share your achievements. In Steam › Profile › Edit Profile › Privacy Settings, set Game Details to Public.".into(), none: false });
    }
    let mut out = HashMap::new();
    for a in ps["achievements"].as_array().cloned().unwrap_or_default() {
        let id = a["apiname"].as_str().unwrap_or_default().to_string();
        out.insert(id, (num(&a["achieved"]) == 1, num(&a["unlocktime"]) * 1000));
    }
    Ok(Some(out))
}

/// The list from the Web API (None without a key).
async fn web_schema(app: &AppHandle, app_id: &str, lang: &str) -> Result<Option<Vec<Value>>, WebError> {
    let Some(key) = steamfriends::api_key(app) else { return Ok(None) };
    let j = api("ISteamUserStats/GetSchemaForGame/v2", &[("key", key), ("appid", app_id.to_string()), ("l", lang.to_string())]).await?;
    let defs = j["game"]["availableGameStats"]["achievements"].as_array().cloned().unwrap_or_default();
    Ok(Some(
        defs.iter()
            .map(|a| {
                let id = a["name"].as_str().unwrap_or_default();
                json!({
                    "id": id,
                    "name": a["displayName"].as_str().filter(|s| !s.is_empty()).unwrap_or(id),
                    "desc": a["description"].as_str().unwrap_or_default(),
                    "hidden": num(&a["hidden"]) == 1,
                    "icon": a["icon"].as_str(),
                    "iconGray": a["icongray"].as_str(),
                    "achieved": false,
                    "time": 0,
                })
            })
            .collect(),
    ))
}

/// How many players have each one (percent), kept for a few hours.
pub(crate) async fn rarity(app: &AppHandle, app_id: &str) -> Option<HashMap<String, f64>> {
    let old = st(app).rarities.lock().unwrap().get(app_id).cloned();
    if let Some((at, m)) = &old {
        if now_ms() - at < RARITY_FRESH {
            return Some(m.clone());
        }
    }
    match api("ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2", &[("gameid", app_id.to_string())]).await {
        Ok(j) => {
            let mut m = HashMap::new();
            for a in j["achievementpercentages"]["achievements"].as_array().cloned().unwrap_or_default() {
                let p = a["percent"].as_f64().or_else(|| a["percent"].as_str().and_then(|s| s.parse().ok()));
                if let (Some(n), Some(p)) = (a["name"].as_str(), p) {
                    m.insert(n.to_string(), p);
                }
            }
            st(app).rarities.lock().unwrap().insert(app_id.to_string(), (now_ms(), m.clone()));
            Some(m)
        }
        Err(_) => old.map(|(_, m)| m),
    }
}

async fn read(app: &AppHandle, app_id: &str, lang: &str, refresh: bool) -> Value {
    let mut error: Option<String> = None;
    let mut source = "local";
    let loc = match local(app, app_id, lang).await {
        Ok(l) => l,
        Err(e) => {
            error = Some(e);
            None
        }
    };
    let local_known = loc.as_ref().is_some_and(|l| l.1);
    let mut list = loc.map(|l| l.0).unwrap_or_default();
    let mut known = local_known;
    let key = steamfriends::api_key(app).is_some();
    if key && list.is_empty() {
        match web_schema(app, app_id, lang).await {
            Ok(Some(w)) if !w.is_empty() => {
                list = w;
                source = "steam";
            }
            Ok(_) => {}
            Err(e) => {
                if !e.none {
                    error = Some(e.msg);
                }
            }
        }
    }
    if key && !list.is_empty() && (!known || refresh) {
        match web_unlocked(app, app_id).await {
            Ok(Some(got)) => {
                // Either side unlocked it: the PC's copy can be behind, or ahead of Steam's servers.
                for a in list.iter_mut() {
                    if let Some((true, t)) = a["id"].as_str().and_then(|id| got.get(id)).copied() {
                        a["achieved"] = json!(true);
                        a["time"] = json!(num(&a["time"]).max(t));
                    }
                }
                known = true;
                if !local_known {
                    source = "steam";
                }
            }
            Ok(None) => {}
            Err(e) => {
                if !known {
                    error = Some(e.msg);
                }
            }
        }
    }
    let unlocked = list.iter().filter(|a| truthy(&a["achieved"])).count();
    let total = list.len();
    json!({
        "appId": app_id,
        "total": total,
        "unlocked": unlocked,
        "percent": if total > 0 { unlocked * 100 / total } else { 0 },
        "known": known,
        "source": source,
        "key": key,
        "list": list,
        "updated": now_ms(),
        "error": if total > 0 && known { None } else { error },
    })
}

/// achievements:get (appId or "game:<id>", { refresh, lang, rarity }).
pub async fn get(app: &AppHandle, app_id: &str, opts: &Value) -> Result<Value, String> {
    if let Some(gid) = app_id.strip_prefix("game:") {
        if let Some(g) = library::find(app, gid) {
            if crate::emu_achievements::supports_game(&g) {
                return crate::emu_achievements::get(app, gid, opts).await;
            }
            if crate::ext_achievements::supports_game(&g) {
                return crate::ext_achievements::get(app, gid, opts).await;
            }
        }
        return Ok(Value::Null);
    }
    if app_id.is_empty() || !app_id.chars().all(|c| c.is_ascii_digit()) {
        return Err("Not a Steam game.".into());
    }
    let lang = steam_lang(opts["lang"].as_str().unwrap_or("en")).to_string();
    *st(app).lang.lock().unwrap() = lang.clone();
    let ck = format!("{}|{app_id}|{lang}",crate::steamowned::linked(app).unwrap_or_default());
    let refresh = truthy(&opts["refresh"]);
    let cached = st(app).cache.lock().unwrap().get(&ck).cloned();
    let mut out = match cached {
        Some(c) if !refresh && now_ms() - c["updated"].as_i64().unwrap_or(0) <= FRESH => c,
        _ => read(app, app_id, &lang, refresh).await,
    };
    if truthy(&opts["rarity"]) && out["total"].as_u64().unwrap_or(0) > 0 {
        if let Some(m) = rarity(app, app_id).await {
            if let Some(list) = out["list"].as_array_mut() {
                for a in list.iter_mut() {
                    let r = a["id"].as_str().and_then(|id| m.get(id)).copied();
                    a["rarity"] = json!(r);
                }
            }
        }
    }
    st(app).cache.lock().unwrap().insert(ck, out.clone());
    Ok(out)
}

/* Unlocks while a game runs --------------------------------------------- */

/// The monitor's running games changed: watch the Steam, emulator, and external ones, stop the rest (after a last look).
pub fn on_running(app: &AppHandle, list: &Value) {
    crate::emu_achievements::on_running(app, list);
    crate::ext_achievements::on_running(app, list);
    let mut now: HashMap<String, Value> = HashMap::new();
    for r in list.as_array().cloned().unwrap_or_default() {
        let Some(g) = r["id"].as_str().and_then(|id| library::find(app, id)) else { continue };
        let sid = crate::util::js_str(&g["steamAppId"]);
        if !sid.is_empty() && sid.chars().all(|c| c.is_ascii_digit()) {
            now.insert(sid, g);
        }
    }
    // Settings › Users and Accounts › Achievements.
    if crate::setting(app, "steamAchievements") == Value::Bool(false) {
        now.clear();
    }
    let mut watches = st(app).watches.lock().unwrap();
    let gone: Vec<String> = watches.keys().filter(|k| !now.contains_key(*k)).cloned().collect();
    for app_id in gone {
        if let Some(w) = watches.remove(&app_id) {
            w.stop.store(true, Ordering::SeqCst);
        }
    }
    for (app_id, g) in now {
        if watches.contains_key(&app_id) {
            continue;
        }
        let stop = Arc::new(AtomicBool::new(false));
        watches.insert(app_id.clone(), Watch { stop: stop.clone() });
        let app = app.clone();
        tauri::async_runtime::spawn(async move { watch(app, app_id, g, stop).await });
    }
}

async fn resolve_stats_file(app: &AppHandle, app_id: &str) -> Option<PathBuf> {
    let (dir, account) = paths(app).await.ok()?;
    let acc = account?;
    Some(dir.join(format!("UserGameStats_{acc}_{app_id}.bin")))
}

async fn file_mtime(path: &std::path::Path) -> Option<std::time::SystemTime> {
    tokio::fs::metadata(path).await.ok()?.modified().ok()
}

async fn watch(app: AppHandle, app_id: String, g: Value, stop: Arc<AtomicBool>) {
    let account = crate::steamowned::linked(&app);
    let lang = cur_lang(&app);
    let first = read(&app, &app_id, &lang, false).await;
    let mut seeded = truthy(&first["known"]);
    let mut have: HashSet<String> = first["list"].as_array().cloned().unwrap_or_default().iter().filter(|a| truthy(&a["achieved"])).filter_map(|a| a["id"].as_str().map(String::from)).collect();
    // Resolve UserGameStats path once so the 2-second poll doesn't re-read loginusers.vdf from disk.
    let mut stats_file = resolve_stats_file(&app, &app_id).await;
    let mut mtime = match &stats_file {
        Some(p) => file_mtime(p).await,
        None => None,
    };
    let mut last_web = now_ms();
    loop {
        tokio::time::sleep(Duration::from_millis(FILE_POLL)).await;
        let ended = stop.load(Ordering::SeqCst);
        if ended {
            // Steam writes the stats as the game closes, too.
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
        // A session started under one profile must not announce another account's unlocks.
        if account != crate::steamowned::linked(&app) { break; }
        if stats_file.is_none() {
            stats_file = resolve_stats_file(&app, &app_id).await;
        }
        let m = match &stats_file {
            Some(p) => file_mtime(p).await,
            None => None,
        };
        let web = !ended && steamfriends::api_key(&app).is_some() && now_ms() - last_web >= WEB_POLL;
        if web {
            last_web = now_ms();
        }
        if ended || web || (m.is_some() && m != mtime) {
            mtime = m;
            check(&app, &app_id, &g, &mut have, &mut seeded, web).await;
        }
        if ended {
            return;
        }
    }
}

/// Read the game's achievements again; each one unlocked since pops up.
async fn check(app: &AppHandle, app_id: &str, g: &Value, have: &mut HashSet<String>, seeded: &mut bool, web: bool) {
    let lang = cur_lang(app);
    let account = crate::steamowned::linked(app);
    let now = read(app, app_id, &lang, web).await;
    if account != crate::steamowned::linked(app) {return;}
    if now["total"].as_u64().unwrap_or(0) == 0 || !truthy(&now["known"]) {
        return;
    }
    st(app).cache.lock().unwrap().insert(format!("{}|{app_id}|{lang}",account.unwrap_or_default()), now.clone());
    // If initial read was unknown (Steam hadn't synced yet), seed `have` silently
    // so previously unlocked achievements don't flood trophy pop-ups.
    if !*seeded {
        *seeded = true;
        for a in now["list"].as_array().into_iter().flatten() {
            if truthy(&a["achieved"]) {
                if let Some(id) = a["id"].as_str() {
                    have.insert(id.to_string());
                }
            }
        }
        send(app, "achievements:changed", json!({ "appId": app_id, "gameId": g["id"] }));
        return;
    }
    let mut fresh: Vec<Value> = now["list"].as_array().cloned().unwrap_or_default().into_iter().filter(|a| truthy(&a["achieved"]) && a["id"].as_str().is_some_and(|id| !have.contains(id))).collect();
    if fresh.is_empty() {
        return;
    }
    for a in &fresh {
        have.insert(a["id"].as_str().unwrap_or_default().to_string());
    }
    send(app, "achievements:changed", json!({ "appId": app_id, "gameId": g["id"] }));
    // The newest last (the pop-ups stack newest on top).
    fresh.sort_by_key(|a| num(&a["time"]));
    // The one that completes the game pops up as the PS5's platinum does.
    let all = num(&now["unlocked"]) >= num(&now["total"]);
    let last = fresh.len() - 1;
    for (i, a) in fresh.into_iter().enumerate() {
        send(
            app,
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
                "complete": all && i == last,
            }),
        );
    }
}

pub fn stop(app: &AppHandle) {
    crate::emu_achievements::stop(app);
    crate::ext_achievements::stop(app);
    for (_, w) in st(app).watches.lock().unwrap().drain() {
        w.stop.store(true, Ordering::SeqCst);
    }
}
