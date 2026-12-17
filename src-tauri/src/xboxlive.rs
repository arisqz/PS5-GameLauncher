//! Xbox games the account has played, through Microsoft sign-in
//! (Settings › Users and Accounts › Linked Platforms › Xbox).
//!
//! Sign-in uses an app ID the user registers under their own Microsoft
//! account (a free app registration on portal.azure.com, "Personal Microsoft
//! accounts only", redirect URI below, as a public client): Microsoft's page
//! in the launcher's web view, then Xbox Live's user and XSTS tokens. Only the
//! Microsoft refresh token is kept, sealed with Windows' DPAPI
//! (data\xbox-account.json); the Xbox app's own data isn't read.
//!
//! The library comes from Xbox Live's title history (titlehub): PC games the
//! account has played. Xbox Live has no public list of everything a PC
//! account owns, so games never started aren't in it. Not installed, a game
//! downloads in the background through the Microsoft Store's install service
//! (xboxinstalls.rs), or opens in the Xbox app when that can't start it; the
//! library scan (scanner::scan_xbox) has it as installed after.

use crate::launcher;
use crate::util::{now_ms, send, tidy_name};
use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        LazyLock, Mutex,
    },
    time::Duration,
};
use tauri::AppHandle;

const AUTHORIZE: &str = "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize";
const DEVICE_CODE: &str = "https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode";
const TOKEN: &str = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";
/// Where Microsoft's page ends with the code (the app registration's redirect URI).
pub const REDIRECT: &str = "https://login.microsoftonline.com/common/oauth2/nativeclient";
const SCOPE: &str = "XboxLive.signin offline_access";
const REFRESH_EVERY: u64 = 6 * 60 * 60;

/// Optional built-in Microsoft Entra public Application (client) ID for PS5 Game Launcher
/// ("Personal Microsoft accounts only", "Allow public client flows" = Yes, no client secret).
/// Client IDs are public (not secrets). When non-empty, users get instant QR/device-code
/// Xbox sign-in with zero Azure portal setup; a custom `xboxClientId` setting still overrides it.
pub const DEFAULT_CLIENT_ID: &str = "";

#[derive(Default)]
struct State {
    /// The sign-in under way: (code verifier, state, app ID).
    pending: Option<(String, String, String)>,
    signing_in: bool,
    refreshing: bool,
    error: Option<String>,
}

static ST: LazyLock<Mutex<State>> = LazyLock::new(|| Mutex::new(State::default()));
static GEN: AtomicU64 = AtomicU64::new(0);
static DEVICE_GEN: AtomicU64 = AtomicU64::new(0);
static STOPPED: AtomicBool = AtomicBool::new(false);
static WATCH: AtomicU64 = AtomicU64::new(0);

fn data(app: &AppHandle) -> PathBuf {
    launcher(app).dirs.data.clone()
}

fn account_file(data: &Path) -> PathBuf {
    data.join("xbox-account.json")
}

fn library_file(data: &Path) -> PathBuf {
    data.join("xbox-library.json")
}

fn read_json(file: &Path) -> Option<Value> {
    let text = std::fs::read_to_string(file).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

fn valid_guid(s: &str) -> Option<String> {
    let id = s.trim().to_lowercase();
    static GUID: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").unwrap());
    GUID.is_match(&id).then_some(id)
}

/// The custom app ID from Settings, falling back to the launcher's built-in Entra public client ID.
fn client_id(app: &AppHandle) -> Option<String> {
    let v = crate::setting(app, "xboxClientId");
    valid_guid(v.as_str().unwrap_or("")).or_else(|| valid_guid(DEFAULT_CLIENT_ID))
}

/// The signed-in account's gamertag.
fn account_in(data: &Path) -> Option<String> {
    read_json(&account_file(data)).and_then(|a| a["gamertag"].as_str().filter(|s| !s.is_empty()).map(str::to_string))
}

pub fn account(app: &AppHandle) -> Option<String> {
    account_in(&data(app))
}

fn random(n: usize) -> String {
    let mut b = vec![0u8; n];
    unsafe {
        let _ = windows::Win32::Security::Cryptography::BCryptGenRandom(None, &mut b, windows::Win32::Security::Cryptography::BCRYPT_USE_SYSTEM_PREFERRED_RNG);
    }
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

pub async fn state(app: &AppHandle) -> Value {
    let data = data(app);
    let configured = client_id(app).is_some();
    let (games, account) = tauri::async_runtime::spawn_blocking(move || {
        let games = read_json(&library_file(&data)).and_then(|l| l["games"].as_array().map(|a| a.len())).unwrap_or(0);
        (games, account_in(&data))
    })
    .await
    .unwrap_or((0, None));
    let s = ST.lock().unwrap();
    json!({
        "configured": configured,
        "hasBuiltin": valid_guid(DEFAULT_CLIENT_ID).is_some(),
        "account": account,
        "signingIn": s.signing_in,
        "refreshing": s.refreshing,
        "games": games,
        "error": s.error,
        "redirect": REDIRECT,
    })
}

fn emit(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let st = state(&app).await;
        send(&app, "xbox:state", st);
    });
}

/* ---------------------------------------------------------------- */
/* Sign-in                                                           */
/* ---------------------------------------------------------------- */

/// Microsoft's sign-in page for the user's app ID (with PKCE): where the web view starts.
pub fn login_url(app: &AppHandle) -> Result<Value, String> {
    let Some(client) = client_id(app) else { return Err("Enter your Xbox app ID first.".into()) };
    let verifier = random(48);
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let state = random(16);
    let enc = crate::util::encode_uri_component;
    let url = format!(
        "{AUTHORIZE}?client_id={}&response_type=code&redirect_uri={}&response_mode=query&scope={}&state={}&code_challenge={}&code_challenge_method=S256&prompt=select_account",
        enc(&client),
        enc(REDIRECT),
        enc(SCOPE),
        enc(&state),
        enc(&challenge)
    );
    ST.lock().unwrap().pending = Some((verifier, state, client));
    Ok(json!({ "url": url, "redirect": REDIRECT }))
}

fn xerr_message(code: u64) -> &'static str {
    match code {
        2148916233 => "This Microsoft account has no Xbox profile yet. Sign in at xbox.com once, then try again.",
        2148916234 => "Accept the Xbox terms on xbox.com first, then try again.",
        2148916235 => "Xbox Live isn’t available in this account’s country or region.",
        2148916229 | 2148916236 | 2148916237 => "This account needs adult or family verification on xbox.com first.",
        2148916238 => "This is a child account: an adult has to add it to a Microsoft family first.",
        _ => "Xbox Live didn’t accept the sign-in. Try again.",
    }
}

/// Start controller-friendly OAuth 2.0 Device Code sign-in (shows QR code + short code
/// to enter at microsoft.com/link on a phone or browser). Emits `xbox:device` when finished.
pub async fn device_start(app: &AppHandle) -> Result<Value, String> {
    let Some(client) = client_id(app) else {
        return Err("Enter your Xbox app ID first.".into());
    };
    let gen = DEVICE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let body = format!(
        "client_id={}&scope={}",
        crate::util::encode_uri_component(&client),
        crate::util::encode_uri_component(SCOPE)
    );
    let res = crate::metadata::client()
        .post(DEVICE_CODE)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| net(&e))?;
    let ok = res.status().is_success();
    let v: Value = res.json().await.map_err(|e| e.to_string())?;
    if !ok {
        let code = v["error"].as_str().unwrap_or("");
        eprintln!("[xbox] devicecode: {code} {}", v["error_description"].as_str().unwrap_or("").lines().next().unwrap_or(""));
        return Err(match code {
            "unauthorized_client" | "invalid_client" => {
                "Microsoft rejected device code sign-in for this app ID. Enable “Allow public client flows” in your app registration, or use browser sign-in.".into()
            }
            _ => "Microsoft couldn’t start sign-in. Try again.".into(),
        });
    }
    let user_code = v["user_code"].as_str().unwrap_or("").to_string();
    let verification_uri = v["verification_uri"].as_str().filter(|s| !s.is_empty()).unwrap_or("https://www.microsoft.com/link").to_string();
    let device_code = v["device_code"].as_str().unwrap_or("").to_string();
    if user_code.is_empty() || device_code.is_empty() {
        return Err("Microsoft didn’t return a sign-in code. Try again.".into());
    }
    let mut interval = v["interval"].as_u64().filter(|&n| n > 0).unwrap_or(5);
    let expires_in = v["expires_in"].as_u64().filter(|&n| n > 0).unwrap_or(900);

    {
        let mut s = ST.lock().unwrap();
        s.signing_in = true;
        s.error = None;
    }
    emit(app);

    let app_bg = app.clone();
    tauri::async_runtime::spawn(async move {
        let deadline = std::time::Instant::now() + Duration::from_secs(expires_in);
        let mut unreachable = 0u32;
        let finish_err = |msg: String| {
            if DEVICE_GEN.load(Ordering::SeqCst) != gen {
                return;
            }
            ST.lock().unwrap().signing_in = false;
            emit(&app_bg);
            send(&app_bg, "xbox:device", json!({ "status": "error", "error": msg }));
        };

        while std::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_secs(interval)).await;
            if DEVICE_GEN.load(Ordering::SeqCst) != gen || STOPPED.load(Ordering::SeqCst) {
                return;
            }
            let form_body = [
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                ("client_id", client.as_str()),
                ("device_code", device_code.as_str()),
            ]
            .iter()
            .map(|(k, val)| format!("{}={}", crate::util::encode_uri_component(k), crate::util::encode_uri_component(val)))
            .collect::<Vec<_>>()
            .join("&");

            let resp = crate::metadata::client()
                .post(TOKEN)
                .header("Content-Type", "application/x-www-form-urlencoded")
                .body(form_body)
                .timeout(Duration::from_secs(20))
                .send()
                .await;
            let res = match resp {
                Ok(r) => {
                    unreachable = 0;
                    r
                }
                Err(e) => {
                    unreachable += 1;
                    if unreachable >= 6 {
                        finish_err(net(&e));
                        return;
                    }
                    continue;
                }
            };
            let status = res.status();
            let tv: Value = res.json().await.unwrap_or(Value::Null);
            if status.is_success() {
                if let Some(access) = tv["access_token"].as_str() {
                    let refresh = tv["refresh_token"].as_str().unwrap_or("");
                    if refresh.is_empty() {
                        finish_err("Microsoft didn’t return a refresh token. Check the app’s permissions and try again.".into());
                        return;
                    }
                    match xsts(access).await {
                        Ok(x) if !x.xuid.is_empty() => {
                            if DEVICE_GEN.load(Ordering::SeqCst) != gen {
                                return;
                            }
                            save_account(&app_bg, &client, refresh, &x);
                            ST.lock().unwrap().signing_in = false;
                            emit(&app_bg);
                            send(&app_bg, "xbox:device", json!({ "status": "done", "account": x.gamertag }));
                            let a = app_bg.clone();
                            tauri::async_runtime::spawn(async move { refresh_library(&a).await });
                            return;
                        }
                        Ok(_) => {
                            finish_err("Xbox Live didn’t accept the sign-in. Try again.".into());
                            return;
                        }
                        Err(e) => {
                            finish_err(e);
                            return;
                        }
                    }
                }
                finish_err("Microsoft didn’t return an access token. Try again.".into());
                return;
            }
            if status.as_u16() >= 500 {
                unreachable += 1;
                if unreachable >= 6 {
                    finish_err("Microsoft sign-in is temporarily unreachable. Try again.".into());
                    return;
                }
                continue;
            }
            match tv["error"].as_str().unwrap_or("") {
                "authorization_pending" => continue,
                "slow_down" => {
                    interval += 5;
                    continue;
                }
                "authorization_declined" => {
                    finish_err("Sign-in was declined on your device.".into());
                    return;
                }
                "expired_token" => {
                    finish_err("The sign-in code expired. Try again.".into());
                    return;
                }
                code => {
                    eprintln!("[xbox] device poll: {code} {}", tv["error_description"].as_str().unwrap_or("").lines().next().unwrap_or(""));
                    finish_err("Microsoft didn’t accept the sign-in. Try again.".into());
                    return;
                }
            }
        }
        finish_err("The sign-in code expired. Try again.".into());
    });

    Ok(json!({
        "userCode": user_code,
        "verificationUri": verification_uri,
        "expiresIn": expires_in,
        "interval": interval,
    }))
}

pub fn device_cancel(app: &AppHandle) {
    DEVICE_GEN.fetch_add(1, Ordering::SeqCst);
    let mut s = ST.lock().unwrap();
    if s.signing_in {
        s.signing_in = false;
        drop(s);
        emit(app);
    }
}

async fn ms_token(form: &[(&str, &str)]) -> Result<Value, String> {
    let body = form.iter().map(|(k, v)| format!("{}={}", crate::util::encode_uri_component(k), crate::util::encode_uri_component(v))).collect::<Vec<_>>().join("&");
    let res = crate::metadata::client()
        .post(TOKEN)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| net(&e))?;
    let ok = res.status().is_success();
    let v: Value = res.json().await.map_err(|e| e.to_string())?;
    if !ok || v["access_token"].as_str().is_none() {
        let code = v["error"].as_str().unwrap_or("");
        eprintln!("[xbox] token: {code} {}", v["error_description"].as_str().unwrap_or("").lines().next().unwrap_or(""));
        return Err(match code {
            "invalid_grant" => "Sign in to Xbox again.".into(),
            "unauthorized_client" | "invalid_client" => "Microsoft doesn’t accept this app ID. Check the app registration (Personal Microsoft accounts, the redirect URI as a public client).".into(),
            _ => "Microsoft didn’t accept the sign-in. Try again.".into(),
        });
    }
    Ok(v)
}

fn net(e: &reqwest::Error) -> String {
    if e.is_timeout() || e.is_connect() {
        "Xbox Live can’t be reached. Check the internet connection.".into()
    } else {
        e.to_string()
    }
}

struct Xsts {
    uhs: String,
    token: String,
    xuid: String,
    gamertag: String,
}

/// A Microsoft access token -> Xbox Live user token -> XSTS token for xboxlive.com.
async fn xsts(access: &str) -> Result<Xsts, String> {
    let c = crate::metadata::client();
    let res = c
        .post("https://user.auth.xboxlive.com/user/authenticate")
        .header("x-xbl-contract-version", "1")
        .header("Accept", "application/json")
        .json(&json!({ "Properties": { "AuthMethod": "RPS", "SiteName": "user.auth.xboxlive.com", "RpsTicket": format!("d={access}") }, "RelyingParty": "http://auth.xboxlive.com", "TokenType": "JWT" }))
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| net(&e))?;
    if !res.status().is_success() {
        eprintln!("[xbox] user.auth {}", res.status());
        return Err("Xbox Live didn’t accept the sign-in. Try again.".into());
    }
    let user: Value = res.json().await.map_err(|e| e.to_string())?;
    let Some(user_token) = user["Token"].as_str() else { return Err("Xbox Live didn’t accept the sign-in. Try again.".into()) };
    let res = c
        .post("https://xsts.auth.xboxlive.com/xsts/authorize")
        .header("x-xbl-contract-version", "1")
        .header("Accept", "application/json")
        .json(&json!({ "Properties": { "SandboxId": "RETAIL", "UserTokens": [user_token] }, "RelyingParty": "http://xboxlive.com", "TokenType": "JWT" }))
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| net(&e))?;
    let status = res.status();
    let v: Value = res.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        let code = v["XErr"].as_u64().unwrap_or(0);
        eprintln!("[xbox] xsts {status} {code}");
        return Err(xerr_message(code).into());
    }
    let xui = &v["DisplayClaims"]["xui"][0];
    let (Some(token), Some(uhs)) = (v["Token"].as_str(), xui["uhs"].as_str()) else { return Err("Xbox Live didn’t accept the sign-in. Try again.".into()) };
    Ok(Xsts { uhs: uhs.into(), token: token.into(), xuid: xui["xid"].as_str().unwrap_or("").into(), gamertag: xui["gtg"].as_str().unwrap_or("").into() })
}

fn save_account(app: &AppHandle, client: &str, refresh: &str, x: &Xsts) {
    let v = json!({ "client": client, "refresh": crate::secure::seal(refresh), "gamertag": x.gamertag, "xuid": x.xuid, "at": now_ms() });
    let _ = crate::util::atomic_write(&account_file(&data(app)), serde_json::to_vec_pretty(&v).unwrap_or_default());
}

/// Finish signing in with the code Microsoft's page ended on.
pub async fn login(app: &AppHandle, code: &str, state: &str) -> Result<Value, String> {
    let Some((verifier, want, client)) = ST.lock().unwrap().pending.take() else { return Err("Start signing in again.".into()) };
    if state != want || code.trim().is_empty() {
        return Err("Start signing in again.".into());
    }
    {
        let mut s = ST.lock().unwrap();
        s.signing_in = true;
        s.error = None;
    }
    emit(app);
    let r: Result<Xsts, String> = async {
        let t = ms_token(&[("client_id", &client), ("grant_type", "authorization_code"), ("code", code.trim()), ("redirect_uri", REDIRECT), ("code_verifier", &verifier), ("scope", SCOPE)]).await?;
        let x = xsts(t["access_token"].as_str().unwrap_or("")).await?;
        if x.xuid.is_empty() {
            return Err("Xbox Live didn’t accept the sign-in. Try again.".into());
        }
        let refresh = t["refresh_token"].as_str().unwrap_or("");
        if refresh.is_empty() {
            return Err("Microsoft didn’t return a refresh token. Check the app’s permissions and try again.".into());
        }
        save_account(app, &client, refresh, &x);
        Ok(x)
    }
    .await;
    ST.lock().unwrap().signing_in = false;
    emit(app);
    let x = r?;
    let a = app.clone();
    tauri::async_runtime::spawn(async move { refresh_library(&a).await });
    Ok(json!({ "account": x.gamertag }))
}

/// Tokens for a library fetch, from the kept refresh token (Microsoft hands out a new one each time).
async fn session(app: &AppHandle) -> Result<Xsts, String> {
    let file = account_file(&data(app));
    let Some(acc) = read_json(&file) else { return Err("Not signed in.".into()) };
    let client = acc["client"].as_str().unwrap_or("").to_string();
    let Some(refresh) = crate::secure::open(&acc["refresh"]).filter(|r| !r.is_empty()) else { return Err("Sign in to Xbox again.".into()) };
    let t = ms_token(&[("client_id", &client), ("grant_type", "refresh_token"), ("refresh_token", &refresh), ("scope", SCOPE)]).await?;
    let x = xsts(t["access_token"].as_str().unwrap_or("")).await?;
    let new_refresh = t["refresh_token"].as_str().filter(|r| !r.is_empty()).unwrap_or(&refresh).to_string();
    save_account(app, &client, &new_refresh, &x);
    Ok(x)
}

pub async fn logout(app: &AppHandle) -> Result<(), String> {
    let data = data(app);
    let _ = std::fs::remove_file(account_file(&data));
    let _ = std::fs::remove_file(library_file(&data));
    ST.lock().unwrap().error = None;
    emit(app);
    crate::library::scan(app, true).await;
    Ok(())
}

/* ---------------------------------------------------------------- */
/* The library                                                       */
/* ---------------------------------------------------------------- */

/// The Store product ID of a titlehub title (9N…, 9P…, BX…), wherever this title has it.
fn product_id(t: &Value) -> Option<String> {
    let ok = |s: &str| s.len() == 12 && s.chars().all(|c| c.is_ascii_alphanumeric());
    if let Some(p) = t["productId"].as_str().filter(|s| ok(s)) {
        return Some(p.to_uppercase());
    }
    if let Some(p) = t["productIds"].as_array().and_then(|a| a.iter().filter_map(|x| x.as_str()).find(|s| ok(s))) {
        return Some(p.to_uppercase());
    }
    t["detail"]["availabilities"].as_array().and_then(|a| a.iter().filter_map(|x| x["ProductId"].as_str()).find(|s| ok(s))).map(str::to_uppercase)
}

/// Fetch the account's played PC games (titlehub), keep a slim copy and rescan when it changed.
pub async fn refresh_library(app: &AppHandle) {
    if account(app).is_none() {
        return;
    }
    {
        let mut s = ST.lock().unwrap();
        if s.refreshing {
            return;
        }
        s.refreshing = true;
    }
    emit(app);
    let r: Result<Vec<Value>, String> = async {
        let x = session(app).await?;
        let lang = match crate::setting(app, "language").as_str().unwrap_or("en") {
            "de" => "de-DE",
            "es" => "es-ES",
            "fr" => "fr-FR",
            "pt" => "pt-BR",
            "ru" => "ru-RU",
            "vi" => "vi-VN",
            "zh" => "zh-CN",
            _ => "en-US",
        };
        let url = format!("https://titlehub.xboxlive.com/users/xuid({})/titles/titlehistory/decoration/detail,image,productId?maxItems=1000", x.xuid);
        let res = crate::metadata::client()
            .get(url)
            .header("Authorization", format!("XBL3.0 x={};{}", x.uhs, x.token))
            .header("x-xbl-contract-version", "2")
            .header("Accept-Language", lang)
            .header("Accept", "application/json")
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(|e| net(&e))?;
        if !res.status().is_success() {
            eprintln!("[xbox] titlehub {}", res.status());
            return Err("Xbox Live didn’t send the game list. Try again later.".into());
        }
        let v: Value = res.json().await.map_err(|e| e.to_string())?;
        let mut games = Vec::new();
        let mut seen = HashSet::new();
        for t in v["titles"].as_array().into_iter().flatten() {
            if t["type"] != "Game" {
                continue;
            }
            // PC games (from the Store / Game Pass): not console-only ones, and not
            // other stores' PC games that report to Xbox Live (no package to install).
            let pc = t["devices"].as_array().is_some_and(|d| d.iter().any(|x| x == "PC"));
            let pfn = t["pfn"].as_str().filter(|p| !p.is_empty());
            let product = product_id(t);
            if !pc || (pfn.is_none() && product.is_none()) {
                continue;
            }
            let title_id = crate::util::js_str(&t["titleId"]);
            if !seen.insert(title_id.clone()) {
                continue;
            }
            games.push(json!({
                "titleId": title_id,
                "name": t["name"],
                "pfn": pfn,
                "productId": product,
                "image": t["displayImage"],
                "lastPlayed": t["titleHistory"]["lastTimePlayed"],
            }));
        }
        Ok(games)
    }
    .await;
    let data = data(app);
    let changed = match r {
        Ok(games) => {
            ST.lock().unwrap().error = None;
            let new = json!({ "account": account_in(&data), "at": now_ms(), "games": games });
            let old = read_json(&library_file(&data));
            let changed = old.as_ref().is_none_or(|o| o["games"] != new["games"] || o["account"] != new["account"]);
            let _ = crate::util::atomic_write(&library_file(&data), serde_json::to_vec(&new).unwrap_or_default());
            changed
        }
        Err(e) => {
            eprintln!("[xbox] library: {e}");
            ST.lock().unwrap().error = Some(e);
            false
        }
    };
    ST.lock().unwrap().refreshing = false;
    emit(app);
    if changed {
        crate::library::scan(app, true).await;
    }
}

fn family_id(pfn: &str) -> String {
    format!("xbox-{}", pfn.split('_').next().unwrap_or(pfn).to_lowercase())
}

/// The Xbox games for the library scan: the installed ones (scanner::scan_xbox)
/// and, while signed in, the played ones that aren't installed (to install in the Xbox app).
pub fn scan(data: &Path, installed: Vec<Value>) -> Vec<Value> {
    let mut out: Vec<Value> = installed
        .into_iter()
        .map(|mut g| {
            g["installed"] = json!(true);
            g["xboxInstall"] = Value::Null;
            g
        })
        .collect();
    let Some(lib) = read_json(&library_file(data)).filter(|l| l["account"].as_str().is_some() && l["account"].as_str() == account_in(data).as_deref()) else { return out };
    let ids: HashSet<String> = out.iter().filter_map(|g| g["id"].as_str().map(str::to_string)).collect();
    let stores: HashSet<String> = out.iter().filter_map(|g| g["storeId"].as_str().map(str::to_uppercase)).collect();
    let has_xbox_app = winreg::RegKey::predef(winreg::enums::HKEY_CLASSES_ROOT).open_subkey("msxbox").is_ok();
    for t in lib["games"].as_array().into_iter().flatten() {
        let pfn = t["pfn"].as_str();
        let product = t["productId"].as_str();
        let id = match pfn {
            Some(p) => family_id(p),
            None => format!("xbox-title-{}", t["titleId"].as_str().unwrap_or("")),
        };
        if ids.contains(&id) || product.is_some_and(|p| stores.contains(&p.to_uppercase())) {
            continue;
        }
        let Some(product) = product else { continue };
        let uri = if has_xbox_app {
            format!("msxbox://game/?productId={product}")
        } else {
            format!("ms-windows-store://pdp/?productid={product}")
        };
        out.push(json!({
            "id": id,
            "name": tidy_name(t["name"].as_str().unwrap_or("")),
            "source": "xbox",
            "installDir": "",
            "sizeOnDisk": 0,
            "storeId": product,
            "installed": false,
            "launch": { "type": "uri", "target": uri },
            "xboxInstall": uri,
        }));
    }
    out
}

/// The game's page in the Xbox app (where it installs), or in the Microsoft Store without the Xbox app.
pub fn install_uri(product: &str) -> String {
    let has_xbox_app = winreg::RegKey::predef(winreg::enums::HKEY_CLASSES_ROOT).open_subkey("msxbox").is_ok();
    if has_xbox_app {
        format!("msxbox://game/?productId={product}")
    } else {
        format!("ms-windows-store://pdp/?productid={product}")
    }
}

/// After a game went to the Xbox app to install: look for it now and then
/// (the library scan finds it once Windows has the package), for up to 6 hours.
pub fn watch_install(app: &AppHandle, id: String) {
    let gen = WATCH.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let until = std::time::Instant::now() + Duration::from_secs(6 * 3600);
        while WATCH.load(Ordering::SeqCst) == gen && std::time::Instant::now() < until && !STOPPED.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_secs(90)).await;
            if crate::games::asleep(&app) || !crate::launcher(&app).monitor.is_empty() {
                continue; // don't run full library scan (including PowerShell) during gameplay
            }
            crate::library::scan(&app, true).await;
            if crate::library::find(&app, &id).is_none_or(|g| g["installed"] != false) {
                return;
            }
        }
    });
}

/* ---------------------------------------------------------------- */
/* Start and stop                                                    */
/* ---------------------------------------------------------------- */

pub fn start(app: &AppHandle) {
    STOPPED.store(false, Ordering::SeqCst);
    let gen = GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(25)).await;
        loop {
            if GEN.load(Ordering::SeqCst) != gen || STOPPED.load(Ordering::SeqCst) {
                return;
            }
            if !crate::games::asleep(&app) && crate::launcher(&app).monitor.is_empty() && account(&app).is_some() {
                refresh_library(&app).await;
            }
            tokio::time::sleep(Duration::from_secs(REFRESH_EVERY)).await;
        }
    });
}

pub fn stop() {
    STOPPED.store(true, Ordering::SeqCst);
    GEN.fetch_add(1, Ordering::SeqCst);
    DEVICE_GEN.fetch_add(1, Ordering::SeqCst);
    WATCH.fetch_add(1, Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_product_ids() {
        assert_eq!(product_id(&json!({ "productId": "9nblggh4r315" })).as_deref(), Some("9NBLGGH4R315"));
        assert_eq!(product_id(&json!({ "detail": { "availabilities": [{ "ProductId": "9PDV8FKWP3B4" }] } })).as_deref(), Some("9PDV8FKWP3B4"));
        assert_eq!(product_id(&json!({ "productId": "" })), None);
    }

    #[test]
    fn ids_match_the_scanner() {
        assert_eq!(family_id("Microsoft.624F8B84B80_8wekyb3d8bbwe"), "xbox-microsoft.624f8b84b80");
    }
}
