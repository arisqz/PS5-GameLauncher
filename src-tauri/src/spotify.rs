// SPDX-License-Identifier: AGPL-3.0-only
//! Official Spotify Web API + Spotify Connect integration (OAuth 2.0 PKCE).
//!
//! Uses a public PKCE client ID the user creates in the Spotify Developer
//! Dashboard (no Client Secret required). Access and refresh tokens are sealed
//! with Windows DPAPI in `<data>/spotify.json`.
//!
//! Reading playlists and liked tracks works on any Spotify account. Starting
//! playback through Spotify Connect (`PUT /v1/me/player/play`) requires
//! Spotify Premium (Spotify returns 403 PREMIUM_REQUIRED on Free accounts).

use crate::secure;
use crate::util::{now_ms, send};
use crate::Launcher;
use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const REDIRECT_URI: &str = "http://127.0.0.1:43821/callback";
const BIND_ADDR: &str = "127.0.0.1:43821";
const AUTHORIZE_URL: &str = "https://accounts.spotify.com/authorize";
const TOKEN_URL: &str = "https://accounts.spotify.com/api/token";
const API_BASE: &str = "https://api.spotify.com/v1";
const SCOPES: &str = "user-read-private playlist-read-private playlist-read-collaborative user-library-read user-read-playback-state user-modify-playback-state";

pub struct Spotify {
    file: PathBuf,
    creds: Mutex<Value>,
    state: Mutex<Value>,
    auth_gen: AtomicU64,
    auth_task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    refresh_lock: tokio::sync::Mutex<()>,
}

fn spotify(app: &AppHandle) -> &Spotify {
    &app.state::<Launcher>().inner().spotify
}

fn valid_client_id(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.len() >= 16 && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric()) {
        Some(s.to_string())
    } else {
        None
    }
}

fn valid_id(raw: &str) -> bool {
    !raw.is_empty() && raw.len() <= 48 && raw.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_uri(raw: &str) -> bool {
    let mut parts = raw.split(':');
    matches!(
        (parts.next(), parts.next(), parts.next(), parts.next()),
        (Some("spotify"), Some("playlist" | "track" | "album" | "artist"), Some(id), None) if valid_id(id)
    )
}

fn random_b64(len: usize) -> String {
    let mut b = vec![0u8; len];
    unsafe {
        let _ = windows::Win32::Security::Cryptography::BCryptGenRandom(
            None,
            &mut b,
            windows::Win32::Security::Cryptography::BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        );
    }
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

fn pkce_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn url_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or(""), 16) {
                out.push(v);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_callback_query(req: &str) -> Option<(Option<String>, Option<String>, Option<String>)> {
    let first = req.lines().next()?;
    let path = first.split_whitespace().nth(1)?;
    let (_, query) = path.split_once('?')?;
    let mut code = None;
    let mut state = None;
    let mut error = None;
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        match k {
            "code" => code = Some(url_decode(v)),
            "state" => state = Some(url_decode(v)),
            "error" => error = Some(url_decode(v)),
            _ => {}
        }
    }
    Some((code, state, error))
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent("PS5GameLauncher-Spotify")
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

impl Spotify {
    pub fn new(file: PathBuf) -> Self {
        let creds: Value = std::fs::read_to_string(&file)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .filter(|v: &Value| v.is_object())
            .unwrap_or_else(|| json!({}));
        let configured = creds["clientId"].as_str().and_then(valid_client_id).is_some();
        let authorized = !creds["refresh"].is_null() || !creds["access"].is_null();
        let state = json!({
            "configured": configured,
            "clientId": creds["clientId"].as_str().unwrap_or(""),
            "authorized": authorized,
            "status": if !configured { "setup" } else if authorized { "idle" } else { "needs-auth" },
            "user": creds["user"].as_str(),
            "product": creds["product"].as_str(),
            "error": null,
            "redirect": REDIRECT_URI,
        });
        Self {
            file,
            creds: Mutex::new(creds),
            state: Mutex::new(state),
            auth_gen: AtomicU64::new(0),
            auth_task: Mutex::new(None),
            refresh_lock: tokio::sync::Mutex::new(()),
        }
    }

    pub fn public_state(&self) -> Value {
        self.state.lock().unwrap().clone()
    }

    fn save_creds(&self) {
        let data = self.creds.lock().unwrap().clone();
        if let Some(dir) = self.file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(text) = serde_json::to_string_pretty(&data) {
            let tmp = self.file.with_extension("json.tmp");
            if std::fs::write(&tmp, text).is_ok() {
                let _ = std::fs::rename(&tmp, &self.file);
            }
        }
    }

    fn set_state(&self, app: &AppHandle, status: &str, error: Option<String>) {
        let creds = self.creds.lock().unwrap().clone();
        let configured = creds["clientId"].as_str().and_then(valid_client_id).is_some();
        let authorized = !creds["refresh"].is_null() || !creds["access"].is_null();
        let next = json!({
            "configured": configured,
            "clientId": creds["clientId"].as_str().unwrap_or(""),
            "authorized": authorized,
            "status": status,
            "user": creds["user"].as_str(),
            "product": creds["product"].as_str(),
            "error": error,
            "redirect": REDIRECT_URI,
        });
        *self.state.lock().unwrap() = next.clone();
        send(app, "spotify:state", next);
    }
}

pub fn start(app: &AppHandle) {
    let sp = spotify(app);
    let has_auth = {
        let c = sp.creds.lock().unwrap();
        c["clientId"].as_str().and_then(valid_client_id).is_some()
            && (!c["refresh"].is_null() || !c["access"].is_null())
    };
    if !has_auth {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = ensure_ready(&app).await;
    });
}

pub fn setup(app: &AppHandle, raw: &Value) -> Result<Value, String> {
    let sp = spotify(app);
    let id = raw
        .get("clientId")
        .and_then(|v| v.as_str())
        .or_else(|| raw.as_str())
        .unwrap_or("")
        .trim();
    if id.is_empty() {
        return Err("Enter a Spotify Client ID.".into());
    }
    let Some(clean) = valid_client_id(id) else {
        return Err("That doesn't look like a valid Spotify Client ID.".into());
    };
    {
        let mut c = sp.creds.lock().unwrap();
        let changed = c["clientId"].as_str() != Some(clean.as_str());
        c["clientId"] = json!(clean);
        if changed {
            c["access"] = Value::Null;
            c["refresh"] = Value::Null;
            c["expiresAt"] = Value::Null;
            c["user"] = Value::Null;
            c["product"] = Value::Null;
        }
    }
    sp.save_creds();
    let authorized = {
        let c = sp.creds.lock().unwrap();
        !c["refresh"].is_null() || !c["access"].is_null()
    };
    sp.set_state(app, if authorized { "idle" } else { "needs-auth" }, None);
    Ok(sp.public_state())
}

async fn exchange_token(params: &[(&str, &str)]) -> Result<Value, String> {
    let encoded = params
        .iter()
        .map(|(k, v)| format!("{}={}", url_encode(k), url_encode(v)))
        .collect::<Vec<_>>()
        .join("&");
    let resp = client()
        .post(TOKEN_URL)
        .header(reqwest::header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(encoded)
        .send()
        .await
        .map_err(|e| format!("Could not reach Spotify: {e}"))?;
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        let msg = body["error_description"]
            .as_str()
            .or_else(|| body["error"].as_str())
            .unwrap_or("Spotify rejected the sign-in.");
        return Err(msg.to_string());
    }
    Ok(body)
}

fn store_tokens(sp: &Spotify, tok: &Value) {
    let mut c = sp.creds.lock().unwrap();
    if let Some(a) = tok["access_token"].as_str().filter(|s| !s.is_empty()) {
        c["access"] = secure::seal(a);
    }
    if let Some(r) = tok["refresh_token"].as_str().filter(|s| !s.is_empty()) {
        c["refresh"] = secure::seal(r);
    }
    let ttl = tok["expires_in"].as_i64().unwrap_or(3600).max(60);
    c["expiresAt"] = json!(now_ms() + (ttl - 60) * 1000);
}

async fn access_token(app: &AppHandle, force_refresh: bool) -> Result<String, String> {
    let sp = spotify(app);
    if !force_refresh {
        let c = sp.creds.lock().unwrap();
        let exp = c["expiresAt"].as_i64().unwrap_or(0);
        if exp > now_ms() {
            if let Some(tok) = secure::open(&c["access"]).filter(|s| !s.is_empty()) {
                return Ok(tok);
            }
        }
    }
    let _guard = sp.refresh_lock.lock().await;
    if !force_refresh {
        let c = sp.creds.lock().unwrap();
        let exp = c["expiresAt"].as_i64().unwrap_or(0);
        if exp > now_ms() {
            if let Some(tok) = secure::open(&c["access"]).filter(|s| !s.is_empty()) {
                return Ok(tok);
            }
        }
    }
    let (client_id, refresh) = {
        let c = sp.creds.lock().unwrap();
        (
            c["clientId"].as_str().unwrap_or("").to_string(),
            secure::open(&c["refresh"]).unwrap_or_default(),
        )
    };
    if client_id.is_empty() || refresh.is_empty() {
        sp.set_state(app, "needs-auth", None);
        return Err("Connect to Spotify in Settings › Users and Accounts › Spotify.".into());
    }
    let tok = exchange_token(&[
        ("grant_type", "refresh_token"),
        ("refresh_token", &refresh),
        ("client_id", &client_id),
    ])
    .await
    .map_err(|e| {
        sp.set_state(app, "needs-auth", Some(e.clone()));
        e
    })?;
    store_tokens(sp, &tok);
    sp.save_creds();
    let c = sp.creds.lock().unwrap();
    secure::open(&c["access"])
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Spotify did not return an access token.".to_string())
}

async fn api_request(app: &AppHandle, method: reqwest::Method, path: &str, body: Option<Value>) -> Result<(reqwest::StatusCode, Value), String> {
    let url = if path.starts_with("http") { path.to_string() } else { format!("{API_BASE}{path}") };
    for attempt in 0..2 {
        let token = access_token(app, attempt == 1).await?;
        let mut req = client().request(method.clone(), &url).bearer_auth(&token);
        if let Some(b) = &body {
            req = req.json(b);
        }
        let resp = req.send().await.map_err(|e| format!("Could not reach Spotify: {e}"))?;
        let status = resp.status();
        if status.as_u16() == 401 && attempt == 0 {
            continue;
        }
        let text = resp.text().await.unwrap_or_default();
        let val = if text.trim().is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }))
        };
        return Ok((status, val));
    }
    Err("Spotify session expired. Reconnect in Settings.".into())
}

async fn ensure_ready(app: &AppHandle) -> Result<Value, String> {
    let sp = spotify(app);
    sp.set_state(app, "connecting", None);
    let (status, me) = match api_request(app, reqwest::Method::GET, "/me", None).await {
        Ok(r) => r,
        Err(e) => {
            sp.set_state(app, "error", Some(e.clone()));
            return Err(e);
        }
    };
    if !status.is_success() {
        let msg = me["error"]["message"].as_str().unwrap_or("Could not read Spotify profile.").to_string();
        sp.set_state(app, "error", Some(msg.clone()));
        return Err(msg);
    }
    {
        let mut c = sp.creds.lock().unwrap();
        let name = me["display_name"].as_str().or_else(|| me["id"].as_str()).unwrap_or("Spotify");
        c["user"] = json!(name);
        c["product"] = json!(me["product"].as_str().unwrap_or(""));
    }
    sp.save_creds();
    sp.set_state(app, "ready", None);
    Ok(sp.public_state())
}

pub async fn connect(app: &AppHandle) -> Value {
    let sp = spotify(app);
    let (client_id, has_refresh) = {
        let c = sp.creds.lock().unwrap();
        (
            c["clientId"].as_str().and_then(valid_client_id),
            !c["refresh"].is_null(),
        )
    };
    let Some(client_id) = client_id else {
        sp.set_state(app, "setup", Some("Enter your Spotify Client ID first.".into()));
        return sp.public_state();
    };
    if has_refresh {
        if ensure_ready(app).await.is_ok() {
            return sp.public_state();
        }
    }
    let gen = sp.auth_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let prev_task = sp.auth_task.lock().unwrap().take();
    if let Some(old) = prev_task {
        old.abort();
        let _ = old.await;
    }
    let listener = match tokio::net::TcpListener::bind(BIND_ADDR).await {
        Ok(l) => l,
        Err(e) => {
            sp.set_state(app, "error", Some(format!("Port 43821 is busy: {e}")));
            return sp.public_state();
        }
    };
    let verifier = random_b64(48);
    let challenge = pkce_challenge(&verifier);
    let state_nonce = random_b64(18);
    let auth_url = format!(
        "{AUTHORIZE_URL}?client_id={}&response_type=code&redirect_uri={}&code_challenge_method=S256&code_challenge={}&state={}&scope={}",
        url_encode(&client_id),
        url_encode(REDIRECT_URI),
        url_encode(&challenge),
        url_encode(&state_nonce),
        url_encode(SCOPES)
    );
    sp.set_state(app, "authorizing", None);
    send(app, "browser:open", json!({
        "url": auth_url,
        "title": "Sign in to Spotify",
        "autoCloseOn": REDIRECT_URI,
    }));

    let app_bg = app.clone();
    let handle = tauri::async_runtime::spawn(async move {
        let sp = spotify(&app_bg);
        let accepted = tokio::time::timeout(Duration::from_secs(180), listener.accept()).await;
        if sp.auth_gen.load(Ordering::SeqCst) != gen {
            return;
        }
        let Ok(Ok((mut stream, _))) = accepted else {
            sp.set_state(&app_bg, "needs-auth", Some("Spotify sign-in timed out. Try again.".into()));
            return;
        };
        let mut buf = vec![0u8; 8192];
        let n = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buf))
            .await
            .ok()
            .and_then(|r| r.ok())
            .unwrap_or(0);
        let req = String::from_utf8_lossy(&buf[..n]);
        let parsed = parse_callback_query(&req);
        let (ok_page, res) = match parsed {
            Some((Some(code), Some(st), None)) if st == state_nonce => {
                ("Connected to PS5 Game Launcher. You can close this tab.", Ok(code))
            }
            Some((_, _, Some(err))) => (
                "Spotify authorization was cancelled. You can close this tab.",
                Err(format!("Spotify authorization declined ({err}).")),
            ),
            _ => (
                "Invalid Spotify callback. You can close this tab.",
                Err("Spotify sign-in returned an unexpected response.".into()),
            ),
        };
        let html = format!(
            "<!doctype html><html><body style=\"font-family:system-ui;background:#0e1118;color:#fff;display:grid;place-items:center;height:100vh;margin:0\"><h2>{ok_page}</h2></body></html>"
        );
        let reply = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}",
            html.len()
        );
        let _ = stream.write_all(reply.as_bytes()).await;
        let _ = stream.shutdown().await;
        drop(listener);

        if sp.auth_gen.load(Ordering::SeqCst) != gen {
            return;
        }
        let code = match res {
            Ok(c) => c,
            Err(e) => {
                sp.set_state(&app_bg, "needs-auth", Some(e));
                return;
            }
        };
        match exchange_token(&[
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("redirect_uri", REDIRECT_URI),
            ("client_id", &client_id),
            ("code_verifier", &verifier),
        ])
        .await
        {
            Ok(tok) => {
                store_tokens(sp, &tok);
                sp.save_creds();
                let _ = ensure_ready(&app_bg).await;
            }
            Err(e) => sp.set_state(&app_bg, "error", Some(e)),
        }
    });
    *sp.auth_task.lock().unwrap() = Some(handle);

    sp.public_state()
}

pub fn disconnect(app: &AppHandle) -> Value {
    let sp = spotify(app);
    sp.auth_gen.fetch_add(1, Ordering::SeqCst);
    if let Some(old) = sp.auth_task.lock().unwrap().take() {
        old.abort();
    }
    {
        let mut c = sp.creds.lock().unwrap();
        c["access"] = Value::Null;
        c["refresh"] = Value::Null;
        c["expiresAt"] = Value::Null;
        c["user"] = Value::Null;
        c["product"] = Value::Null;
    }
    sp.save_creds();
    let configured = sp.creds.lock().unwrap()["clientId"].as_str().and_then(valid_client_id).is_some();
    sp.set_state(app, if configured { "needs-auth" } else { "setup" }, None);
    sp.public_state()
}

pub fn forget(app: &AppHandle) -> Value {
    let sp = spotify(app);
    sp.auth_gen.fetch_add(1, Ordering::SeqCst);
    if let Some(old) = sp.auth_task.lock().unwrap().take() {
        old.abort();
    }
    *sp.creds.lock().unwrap() = json!({});
    let _ = std::fs::remove_file(&sp.file);
    sp.set_state(app, "setup", None);
    sp.public_state()
}

fn cover_url(item: &Value) -> &str {
    // At 4K a Music row uses ~192 physical pixels. Prefer the smallest
    // sufficient cover, keeping the original aspect ratio.
    item["images"].as_array().into_iter().flatten()
        .filter_map(|img| {
            let url = img["url"].as_str()?.strip_prefix("https://")?;
            let host = url.split('/').next()?;
            if !["i.scdn.co", "mosaic.scdn.co", "image-cdn-ak.spotifycdn.com", "image-cdn-fa.spotifycdn.com", "image-cdn-ak.spotifycdn.net", "image-cdn-fa.spotifycdn.net"].contains(&host) {
                return None;
            }
            let w = img["width"].as_u64().unwrap_or(0);
            Some(((w < 192, w.abs_diff(192)), img["url"].as_str()?))
        }).min_by_key(|x| x.0).map(|x| x.1).unwrap_or("")
}

fn page(items: Vec<Value>, body: &Value, offset: u64) -> Value {
    let count = body["items"].as_array().map_or(0, Vec::len) as u64;
    let next = (body["next"].is_string() && count > 0).then_some(offset + count);
    json!({ "items":items, "next":next })
}

pub async fn playlists(app: &AppHandle, offset: u64) -> Result<Value, String> {
    let mut items = Vec::new();
    if offset == 0 {
        let (st, liked) = api_request(app, reqwest::Method::GET, "/me/tracks?limit=1", None).await
            .unwrap_or((reqwest::StatusCode::SERVICE_UNAVAILABLE, Value::Null));
        items.push(json!({
            "id": "__liked__", "name": "Liked Songs", "uri": "", "liked": true,
            "tracks": if st.is_success() { liked["total"].as_u64() } else { None },
        }));
    }
    let (status, body) = api_request(app, reqwest::Method::GET, &format!("/me/playlists?limit=50&offset={offset}"), None).await?;
    if !status.is_success() {
        let msg = body["error"]["message"].as_str().unwrap_or("Could not load Spotify playlists.");
        return Err(msg.to_string());
    }
    if let Some(arr) = body["items"].as_array() {
        for p in arr {
            let Some(id) = p["id"].as_str().filter(|s| valid_id(s)) else { continue };
            let Some(uri) = p["uri"].as_str().filter(|s| valid_uri(s)) else { continue };
            let image = cover_url(p);
            items.push(json!({
                "id": id,
                "name": p["name"].as_str().unwrap_or("Playlist"),
                "uri": uri,
                "tracks": p["items"]["total"].as_u64().or_else(|| p["tracks"]["total"].as_u64()),
                "owner": p["owner"]["display_name"].as_str().unwrap_or(""),
                "image": image,
                "liked": false,
            }));
        }
    }
    Ok(page(items, &body, offset))
}

pub async fn tracks(app: &AppHandle, playlist_id: &str, offset: u64) -> Result<Value, String> {
    let path = if playlist_id == "__liked__" {
        format!("/me/tracks?limit=50&offset={offset}")
    } else if valid_id(playlist_id) {
        format!("/playlists/{playlist_id}/items?limit=50&offset={offset}")
    } else {
        return Err("Invalid Spotify playlist.".into());
    };
    let (status, body) = api_request(app, reqwest::Method::GET, &path, None).await?;
    if !status.is_success() {
        let msg = body["error"]["message"].as_str().unwrap_or("Could not load tracks.");
        return Err(msg.to_string());
    }
    let mut out = Vec::new();
    if let Some(arr) = body["items"].as_array() {
        for (idx, item) in arr.iter().enumerate() {
            let tr = if item["item"].is_object() { &item["item"] } else { &item["track"] };
            if tr["is_local"] == true || tr["is_playable"] == false { continue; }
            let Some(uri) = tr["uri"].as_str().filter(|s| valid_uri(s)) else { continue };
            let artists: Vec<&str> = tr["artists"]
                .as_array()
                .map(|a| a.iter().filter_map(|x| x["name"].as_str()).collect())
                .unwrap_or_default();
            out.push(json!({
                "id": tr["id"].as_str().unwrap_or(""),
                "uri": uri,
                "name": tr["name"].as_str().unwrap_or("Track"),
                "artist": artists.join(", "),
                "album": tr["album"]["name"].as_str().unwrap_or(""),
                "durationMs": tr["duration_ms"].as_u64().unwrap_or(0),
                "image": cover_url(&tr["album"]),
                "index": offset + idx as u64,
            }));
        }
    }
    Ok(page(out, &body, offset))
}

fn friendly_play_error(status: reqwest::StatusCode, body: &Value) -> String {
    let reason = body["error"]["reason"].as_str().unwrap_or("");
    let msg = body["error"]["message"].as_str().unwrap_or("");
    if status.as_u16() == 403 || reason.eq_ignore_ascii_case("PREMIUM_REQUIRED") || msg.to_ascii_lowercase().contains("premium") {
        return "Spotify Premium is required to start playback from the launcher.".into();
    }
    if status.as_u16() == 404 || reason.eq_ignore_ascii_case("NO_ACTIVE_DEVICE") {
        return "Open the Spotify app first so a playback device is active.".into();
    }
    if !msg.is_empty() {
        return msg.to_string();
    }
    format!("Spotify playback failed (HTTP {}).", status.as_u16())
}

pub async fn play(app: &AppHandle, opts: &Value) -> Result<Value, String> {
    let context_uri = opts["contextUri"].as_str().filter(|s| !s.is_empty());
    let track_uri = opts["trackUri"].as_str().filter(|s| !s.is_empty());
    let uris: Vec<String> = opts["uris"]
        .as_array()
        .map(|a| a.iter().filter_map(|x| x.as_str()).filter(|s| valid_uri(s)).map(str::to_string).collect())
        .unwrap_or_default();

    let mut payload = serde_json::Map::new();
    if let Some(ctx) = context_uri {
        if !valid_uri(ctx) {
            return Err("Invalid Spotify playlist URI.".into());
        }
        payload.insert("context_uri".into(), json!(ctx));
        if let Some(turi) = track_uri {
            if !valid_uri(turi) {
                return Err("Invalid Spotify track URI.".into());
            }
            let offset = opts["position"].as_u64().map_or_else(|| json!({"uri":turi}), |p| json!({"position":p}));
            payload.insert("offset".into(), offset);
        }
    } else if !uris.is_empty() {
        payload.insert("uris".into(), json!(uris));
    } else if let Some(turi) = track_uri {
        if !valid_uri(turi) {
            return Err("Invalid Spotify track URI.".into());
        }
        payload.insert("uris".into(), json!([turi]));
    } else {
        return Err("Nothing selected to play.".into());
    }

    let body = Value::Object(payload);
    let (status, resp) = api_request(app, reqwest::Method::PUT, "/me/player/play", Some(body.clone())).await?;
    if status.is_success() {
        return Ok(json!(true));
    }
    // If no active device, look up available Spotify Connect devices and target the first usable one.
    if status.as_u16() == 404 {
        if let Ok((dst, devs)) = api_request(app, reqwest::Method::GET, "/me/player/devices", None).await {
            if dst.is_success() {
                if let Some(dev_id) = devs["devices"]
                    .as_array()
                    .and_then(|a| {
                        a.iter()
                            .find(|d| d["is_active"] == true && d["is_restricted"] != true)
                            .or_else(|| a.iter().find(|d| d["is_restricted"] != true))
                    })
                    .and_then(|d| d["id"].as_str())
                    .filter(|s| !s.is_empty())
                {
                    let path = format!("/me/player/play?device_id={}", url_encode(dev_id));
                    let (st2, resp2) = api_request(app, reqwest::Method::PUT, &path, Some(body)).await?;
                    if st2.is_success() {
                        return Ok(json!(true));
                    }
                    return Err(friendly_play_error(st2, &resp2));
                }
            }
        }
    }
    Err(friendly_play_error(status, &resp))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn music_cover_and_pagination() {
        let images = json!({"images":[{"url":"https://i.scdn.co/big","width":640},
            {"url":"https://i.scdn.co/medium","width":300},{"url":"https://i.scdn.co/icon","width":64},
            {"url":"https://i.scdn.co.bad.example/image","width":192}]});
        assert_eq!(cover_url(&images), "https://i.scdn.co/medium");
        let body = json!({"items":[null,{},{}],"next":"ignored"});
        assert_eq!(page(Vec::new(), &body, 50)["next"], 53);
        assert!(page(Vec::new(), &json!({"next":"ignored"}), 0)["next"].is_null());
    }

    #[test]
    fn validates_spotify_ids_and_uris() {
        assert!(valid_client_id("0123456789abcdef0123456789abcdef").is_some());
        assert!(valid_client_id("short").is_none());
        assert!(valid_client_id("bad id with spaces 12345678").is_none());
        assert!(valid_uri("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M"));
        assert!(valid_uri("spotify:track:4cOdK2wGLETKBW3PvgPWqT"));
        assert!(!valid_uri("https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT"));
        assert!(!valid_uri("spotify:playlist:../evil"));
    }

    #[test]
    fn parses_oauth_callback_and_pkce() {
        let req = "GET /callback?code=abc%2D123&state=xyz HTTP/1.1\r\nHost: 127.0.0.1:43821\r\n\r\n";
        let (code, st, err) = parse_callback_query(req).unwrap();
        assert_eq!(code.as_deref(), Some("abc-123"));
        assert_eq!(st.as_deref(), Some("xyz"));
        assert!(err.is_none());
        // RFC 7636 Appendix B test vector
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }
}
