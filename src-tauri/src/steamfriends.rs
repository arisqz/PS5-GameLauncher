//! Steam friends for the Game Base (port of main/steamfriends.js): who is
//! online and what they are playing, for the account signed in to Steam on
//! this PC.
//!
//! It reads Steam's Web API (ISteamUser GetFriendList + GetPlayerSummaries)
//! with the user's own key from steamcommunity.com/dev/apikey, stored like the
//! Discord secret (secure.rs). Nothing here signs in to Steam or reads chats:
//! messaging a friend, joining their game or opening their profile hands a
//! steam:// link to the Steam client, which does it itself. When the friends
//! list isn't public, the friends come from the Steam client's own copy on
//! this PC (userdata\<account>\config\localconfig.vdf, "friends").

use crate::util::{now_ms, send, truthy};
use crate::{launcher, scanner, secure, vdf};
use regex::Regex;
use serde_json::{json, Value};
#[cfg(windows)]
use std::collections::HashSet;
use std::{
    path::PathBuf,
    sync::{atomic::AtomicU64, atomic::Ordering, LazyLock, Mutex},
    time::Duration,
};
use tauri::AppHandle;

const API: &str = "https://api.steampowered.com";
const STEAM64: u64 = 76561197960265728;
const STALE: i64 = 30 * 1000; // older than this and a look at the list refreshes it
const BACKGROUND: u64 = 3 * 60 * 1000; // the bar's online count, while nobody looks
const STATES: [&str; 7] = ["offline", "online", "busy", "away", "snooze", "trade", "play"]; // personastate 0-6

pub struct SteamFriends {
    file: PathBuf,
    creds: Mutex<Value>,
    state: Mutex<Value>,
    busy: tokio::sync::Mutex<()>,
    timer: AtomicU64,
}

impl SteamFriends {
    pub fn new(file: PathBuf) -> Self {
        let creds: Value = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str(&t).ok()).filter(Value::is_object).unwrap_or(json!({}));
        let configured = truthy(&creds["key"]);
        Self {
            file,
            state: Mutex::new(json!({
                "configured": configured,
                "status": if configured { "idle" } else { "setup" }, // setup | idle | loading | ready | error
                "error": null,
                "self": null,
                "source": null, // 'steam' (the Web API's list) | 'local' (the Steam client's copy: the list is private)
                "friends": [],
                "online": 0,
                "updated": 0,
            })),
            creds: Mutex::new(creds),
            busy: tokio::sync::Mutex::new(()),
            timer: AtomicU64::new(0),
        }
    }
}

fn sf(app: &AppHandle) -> &SteamFriends {
    &launcher(app).inner().friends
}

fn save(app: &AppHandle) {
    let s = sf(app);
    let text = serde_json::to_string_pretty(&*s.creds.lock().unwrap()).unwrap_or_default();
    if let Some(dir) = s.file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Err(e) = std::fs::write(&s.file, text) {
        eprintln!("[steamfriends] failed to save the key {e}");
    }
}

fn key(app: &AppHandle) -> Option<String> {
    let k = sf(app).creds.lock().unwrap()["key"].clone();
    if !truthy(&k) {
        return None;
    }
    secure::open(&k)
}

pub fn public_state(app: &AppHandle) -> Value {
    sf(app).state.lock().unwrap().clone()
}

fn push(app: &AppHandle) {
    send(app, "steamfriends:state", public_state(app));
}

fn set_state(app: &AppHandle, f: impl FnOnce(&mut serde_json::Map<String, Value>)) {
    if let Value::Object(m) = &mut *sf(app).state.lock().unwrap() {
        f(m);
    }
}

/// Save the Web API key (typed, or from the clipboard), then load the friends.
pub async fn set_key(app: &AppHandle, data: &Value) -> Result<Value, String> {
    // The key is picked out of whatever was copied or typed: Steam's key page
    // shows it as "Key: …" next to the domain name.
    let from_clipboard = truthy(&data["fromClipboard"]);
    let text = if from_clipboard { crate::clipboard_text() } else { crate::util::js_str(&data["key"]).replace("null", "") };
    static HEX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[0-9A-Fa-f]{32,}").unwrap());
    let found = HEX.find_iter(&text).map(|m| m.as_str()).find(|m| m.len() == 32);
    let Some(found) = found else {
        return Err(if from_clipboard { "The clipboard has no Steam Web API key (32 letters and numbers).".into() } else { "A Steam Web API key is 32 letters and numbers (0-9, A-F).".into() });
    };
    let sealed = secure::seal(&found.to_uppercase());
    #[cfg(target_os = "linux")]
    let sealed = sealed?;
    #[cfg(target_os = "linux")]
    secure::clear(&sf(app).creds.lock().unwrap()["key"]);
    sf(app).creds.lock().unwrap()["key"] = sealed;
    save(app);
    set_state(app, |s| {
        s.insert("configured".into(), json!(true));
        s.insert("error".into(), Value::Null);
        s.insert("status".into(), json!("idle"));
    });
    push(app);
    refresh(app, true).await;
    Ok(public_state(app))
}

pub fn forget(app: &AppHandle) -> Value {
    #[cfg(target_os = "linux")]
    secure::clear(&sf(app).creds.lock().unwrap()["key"]);
    *sf(app).creds.lock().unwrap() = json!({});
    save(app);
    sf(app).timer.fetch_add(1, Ordering::SeqCst);
    set_state(app, |s| {
        for (k, v) in [("configured", json!(false)), ("status", json!("setup")), ("error", Value::Null), ("self", Value::Null), ("friends", json!([])), ("online", json!(0)), ("updated", json!(0))] {
            s.insert(k.into(), v);
        }
    });
    push(app);
    public_state(app)
}

pub fn profile_changed(app:&AppHandle) {
    stop(app);
    set_state(app, |s| {
        for (k,v) in [("self",Value::Null),("friends",json!([])),("online",json!(0)),("updated",json!(0)),("error",Value::Null)] {
            s.insert(k.into(),v);
        }
    });
    push(app);
    if truthy(&public_state(app)["configured"]) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            drop(sf(&app).busy.lock().await);
            refresh(&app,true).await;
        });
    }
}

pub fn start(app: &AppHandle) {
    if truthy(&public_state(app)["configured"]) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { refresh(&app, true).await });
    }
}

pub fn stop(app: &AppHandle) {
    sf(app).timer.fetch_add(1, Ordering::SeqCst);
}

/// The state now; the list is refreshed first when it is older than STALE (or always, with refresh).
pub async fn get(app: &AppHandle, opts: &Value) -> Value {
    let st = public_state(app);
    let force = truthy(&opts["refresh"]);
    if truthy(&st["configured"]) && (force || now_ms() - st["updated"].as_i64().unwrap_or(0) > STALE) {
        refresh(app, force).await;
    }
    public_state(app)
}

struct ApiError {
    msg: String,
    setup: bool,
    private: bool,
}

impl From<String> for ApiError {
    fn from(msg: String) -> Self {
        Self { msg, setup: false, private: false }
    }
}

/// The Web API key, for achievements.rs.
pub(crate) fn api_key(app: &AppHandle) -> Option<String> {
    key(app)
}

/// The signed-in Steam account as a SteamID64, for achievements.rs.
pub(crate) async fn my_steam_id(app:&AppHandle) -> Result<String, String> {
    steam_id(app).await.map(|(id, _)| id).map_err(|e| e.msg)
}

/// The signed-in Steam account as a SteamID64.
async fn steam_id(app:&AppHandle) -> Result<(String, String), ApiError> {
    let sp = scanner::find_steam_path_cached().await.ok_or_else(|| "Steam was not found on this PC.".to_string())?;
    let sp2 = sp.clone();
    let (active, _) = tauri::async_runtime::spawn_blocking(move || crate::steamowned::steam_accounts(&sp2)).await.unwrap_or((None, 0));
    let active = crate::steamowned::linked(app).or(active).ok_or_else(|| "Sign in to Steam once on this PC.".to_string())?;
    Ok(((active.parse::<u64>().unwrap_or(0) + STEAM64).to_string(), sp))
}

async fn api(app: &AppHandle, method: &str, params: &[(&str, String)]) -> Result<Value, ApiError> {
    let Some(k) = key(app) else { return Err(ApiError { msg: "Enter your Steam Web API key in Settings.".into(), setup: true, private: false }) };
    let mut q: Vec<(&str, String)> = vec![("key", k)];
    q.extend(params.iter().cloned());
    let res = crate::metadata::client()
        .get(format!("{API}/ISteamUser/{method}/"))
        .query(&q)
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .map_err(|_| "Steam can’t be reached. Check the internet connection.".to_string())?;
    match res.status().as_u16() {
        401 => return Err(ApiError { msg: "Steam didn’t share the friends list. In Steam › Profile › Edit Profile › Privacy Settings, set Friends List to Public.".into(), setup: false, private: true }),
        403 => return Err("Steam turned the key down. Check the Steam Web API key in Settings.".to_string().into()),
        429 => return Err("Steam asked to slow down. Try again in a minute.".to_string().into()),
        s if !(200..300).contains(&s) => return Err(format!("Steam answered {s}. Try again in a moment.").into()),
        _ => {}
    }
    res.json::<Value>().await.map_err(|e| e.to_string().into())
}

/// The friends the Steam client keeps on this PC (SteamID64s), for a private friends list.
fn local_friends(steam_path: &str, me: &str) -> Vec<String> {
    let account = me.parse::<u64>().unwrap_or(0).saturating_sub(STEAM64).to_string();
    let Ok(text) = std::fs::read_to_string(crate::util::join(&[steam_path, "userdata", &account, "config", "localconfig.vdf"])) else { return Vec::new() };
    let root = vdf::parse(&text);
    let friends = vdf::get_ci(&root, &["UserLocalConfigStore"]).and_then(|u| vdf::get_ci(u, &["friends"])).and_then(|f| f.as_object()).cloned().unwrap_or_default();
    friends
        .iter()
        .filter(|(k, v)| !k.is_empty() && k.chars().all(|c| c.is_ascii_digit()) && **k != account && v.is_object())
        .filter_map(|(k, _)| k.parse::<u64>().ok().map(|n| (n + STEAM64).to_string()))
        .collect()
}

async fn summaries(app: &AppHandle, ids: &[String]) -> Result<Vec<Value>, ApiError> {
    let mut out = Vec::new();
    for chunk in ids.chunks(100) {
        let j = api(app, "GetPlayerSummaries/v2", &[("steamids", chunk.join(","))]).await?;
        out.extend(j["response"]["players"].as_array().cloned().unwrap_or_default());
    }
    Ok(out)
}

fn describe(p: &Value) -> Value {
    let state = p["personastate"].as_u64().and_then(|i| STATES.get(i as usize)).copied().unwrap_or("offline");
    let avatar = [&p["avatarfull"], &p["avatarmedium"], &p["avatar"]].into_iter().find(|v| truthy(v)).cloned().unwrap_or(Value::Null);
    json!({
        "id": p["steamid"],
        "name": if truthy(&p["personaname"]) { p["personaname"].clone() } else { p["steamid"].clone() },
        "avatar": avatar,
        "state": state,
        "game": if truthy(&p["gameextrainfo"]) { p["gameextrainfo"].clone() } else { Value::Null },
        "gameId": if truthy(&p["gameid"]) { p["gameid"].clone() } else { Value::Null },
        "lobby": if truthy(&p["lobbysteamid"]) { p["lobbysteamid"].clone() } else { Value::Null },
        "lastOnline": if truthy(&p["lastlogoff"]) { json!(crate::util::num(&p["lastlogoff"]) * 1000.0) } else { json!(0) },
    })
}

/// Read the friends list and everyone's status again (one at a time).
pub async fn refresh(app: &AppHandle, force: bool) {
    let s = sf(app);
    let Ok(_one) = s.busy.try_lock() else {
        let _wait = s.busy.lock().await;
        return;
    };
    if !force && now_ms() - public_state(app)["updated"].as_i64().unwrap_or(0) < STALE / 2 {
        return;
    }
    s.timer.fetch_add(1, Ordering::SeqCst);
    if public_state(app)["updated"].as_i64().unwrap_or(0) == 0 {
        set_state(app, |s| {
            s.insert("status".into(), json!("loading"));
        });
        push(app);
    }
    let account = crate::steamowned::linked(app);
    let r: Result<(), ApiError> = async {
        let (me, sp) = steam_id(app).await?;
        let mut source = "steam";
        let ids: Vec<String> = match api(app, "GetFriendList/v1", &[("steamid", me.clone()), ("relationship", "friend".into())]).await {
            Ok(list) => list["friendslist"]["friends"].as_array().into_iter().flatten().map(|f| crate::util::js_str(&f["steamid"])).collect(),
            Err(e) if e.private => {
                let (sp2, me2) = (sp.clone(), me.clone());
                let ids = tauri::async_runtime::spawn_blocking(move || local_friends(&sp2, &me2)).await.unwrap_or_default();
                source = "local";
                if ids.is_empty() {
                    return Err(e);
                }
                ids
            }
            Err(e) => return Err(e),
        };
        let mut all = vec![me.clone()];
        all.extend(ids);
        let people = summaries(app, &all).await?;
        let self_ = people.iter().find(|p| p["steamid"] == me.as_str()).map(describe);
        let mut friends: Vec<Value> = people.iter().filter(|p| p["steamid"] != me.as_str()).map(describe).collect();
        // As on the PS5: whoever is in a game first, then the rest online, then offline (most recent first).
        let rank = |f: &Value| {
            let st = f["state"].as_str().unwrap_or("");
            if st == "offline" {
                3
            } else if truthy(&f["game"]) {
                0
            } else if matches!(st, "online" | "play" | "trade") {
                1
            } else {
                2
            }
        };
        friends.sort_by(|a, b| {
            rank(a).cmp(&rank(b)).then_with(|| {
                if rank(a) == 3 {
                    crate::util::num(&b["lastOnline"]).partial_cmp(&crate::util::num(&a["lastOnline"])).unwrap_or(std::cmp::Ordering::Equal)
                } else {
                    crate::files::natural_cmp(a["name"].as_str().unwrap_or(""), b["name"].as_str().unwrap_or(""))
                }
            })
        });
        if account != crate::steamowned::linked(app) {return Ok(());}
        let online = friends.iter().filter(|f| f["state"] != "offline").count();
        set_state(app, |s| {
            for (k, v) in [("status", json!("ready")), ("error", Value::Null), ("source", json!(source)), ("self", self_.unwrap_or(Value::Null)), ("friends", Value::Array(friends)), ("online", json!(online)), ("updated", json!(now_ms()))] {
                s.insert(k.into(), v);
            }
        });
        Ok(())
    }
    .await;
    if account != crate::steamowned::linked(app) {return;}
    if let Err(e) = r {
        let updated = public_state(app)["updated"].as_i64().unwrap_or(0);
        set_state(app, |s| {
            s.insert("error".into(), json!(e.msg));
            if e.setup {
                s.insert("status".into(), json!("setup"));
            } else if updated == 0 {
                s.insert("status".into(), json!("error"));
            }
        });
    }
    push(app);
    if truthy(&public_state(app)["configured"]) {
        schedule_background(app);
    }
}

/// The bar's online count, while nobody looks: again in a few minutes.
fn schedule_background(app: &AppHandle) {
    let gen = sf(app).timer.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(BACKGROUND)).await;
            if sf(&app).timer.load(Ordering::SeqCst) != gen {
                return;
            }
            if crate::games::asleep(&app) {
                continue; // skip network/VDF polling while in-game sleep is active
            }
            refresh(&app, true).await;
            return;
        }
    });
}

/* Actions (the Steam client does them) -------------------------------- */

/// message | profile | join | friends: a steam:// link for Steam, then its
/// window is brought in front of the launcher.
pub async fn open(app: &AppHandle, kind: &str, id: &Value) -> Result<Value, String> {
    let sid = if id.is_null() { String::new() } else { crate::util::js_str(id) };
    if kind != "friends" && !(sid.len() == 17 && sid.chars().all(|c| c.is_ascii_digit())) {
        return Err("Unknown Steam friend.".into());
    }
    let f = public_state(app)["friends"].as_array().and_then(|a| a.iter().find(|x| x["id"] == sid.as_str()).cloned());
    let url = match kind {
        "message" => format!("steam://friends/message/{sid}"),
        "profile" => format!("steam://url/SteamIDPage/{sid}"),
        "friends" => "steam://open/friends".into(),
        "join" => {
            // Only a game that shows a joinable lobby, as Steam's own Join Game.
            let digits = |v: &Value| truthy(v) && crate::util::js_str(v).chars().all(|c| c.is_ascii_digit());
            match &f {
                Some(f) if digits(&f["gameId"]) && digits(&f["lobby"]) => format!("steam://joinlobby/{}/{}/{sid}", crate::util::js_str(&f["gameId"]), crate::util::js_str(&f["lobby"])),
                _ => return Err("Your friend’s game can’t be joined right now.".into()),
            }
        }
        _ => return Err("Unknown action.".into()),
    };
    #[cfg(windows)]
    let before: HashSet<i64> = steam_windows(app).await.iter().filter_map(|w| w["hwnd"].as_i64()).collect();
    #[cfg(windows)]
    crate::winapi::open_external(&url);
    #[cfg(target_os = "linux")]
    crate::linux::games::open_uri(&url)?;
    #[cfg(windows)]
    if kind != "join" {
        let name = f.as_ref().and_then(|f| f["name"].as_str().map(str::to_string));
        let app = app.clone();
        tauri::async_runtime::spawn(async move { bring_forward(&app, before, name).await });
    }
    Ok(json!(true))
}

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

/// The window Steam opened for it (new, or the chat with that friend) in front.
#[cfg(windows)]
async fn bring_forward(app: &AppHandle, before: HashSet<i64>, name: Option<String>) {
    for _ in 0..16 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        let list = steam_windows(app).await;
        let win = list.iter().find(|w| !before.contains(&w["hwnd"].as_i64().unwrap_or(0))).or_else(|| name.as_ref().and_then(|n| list.iter().find(|w| w["title"].as_str().unwrap_or("").contains(n.as_str()))));
        if let Some(w) = win {
            let _ = launcher(app).system.request("fgSet", json!({ "hwnd": w["hwnd"] }), 3000).await;
            return;
        }
    }
}
