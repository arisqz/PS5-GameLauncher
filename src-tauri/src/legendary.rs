//! Epic Games through Legendary (github.com/legendary-gl/legendary), the
//! open-source Epic Games client: sign-in, the account's library, and
//! installs and updates that run in the background, without the Epic Games
//! Launcher in front.
//!
//! legendary.exe comes from its official GitHub release, checked against the
//! SHA-256 GitHub lists for the file, and lives in the data folder's tools\
//! (fetched when the user first signs in). Its own data (sign-in, game list,
//! installs) is in the data folder's legendary\ (LEGENDARY_CONFIG_PATH), apart
//! from the Epic Games Launcher's: the Epic launcher's sign-in is never read,
//! and games installed here are the launcher's own (Epic's launcher doesn't
//! list them; games Epic's launcher installed keep starting through it).
//!
//! Sign-in: the user signs in on Epic's own page in the launcher's web view
//! (Settings › Users and Accounts). Epic then shows a one-time authorization
//! code, which goes to `legendary auth --code`.

use crate::util::NoWindow;
use crate::launcher;
use crate::util::{dirname, exists, join, now_ms, send, tidy_name};
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        LazyLock, Mutex,
    },
    time::Duration,
};
use tauri::AppHandle;
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};

const RELEASE: &str = "https://api.github.com/repos/legendary-gl/legendary/releases/latest";
const ASSET: &str = "legendary_windows_x64.exe";
/// The account's library is fetched again this often (and after sign-in).
const REFRESH_EVERY: u64 = 6 * 60 * 60;
/// A newer Legendary is looked for this often (only while signed in).
const TOOL_CHECK_EVERY: i64 = 7 * 24 * 60 * 60 * 1000;
const MIB: f64 = 1024.0 * 1024.0;

#[derive(Clone, Default)]
struct Job {
    app: String,
    game_id: Value,
    name: String,
    /// A new install (else an update).
    install: bool,
    /// Install: the folder games go into (X:\Epic Games) and the game's own folder in it.
    base: String,
    folder: String,
    /// Install: the game's folder didn't exist before, so Cancel removes it.
    fresh: bool,
    /// queued | running | paused | error
    status: String,
    /// Bytes this download fetches (0 until Legendary says), and the size installed.
    total: f64,
    size: f64,
    pct: f64,
    speed: f64,
    eta: Option<f64>,
    error: String,
    since: i64,
    pid: Option<u32>,
    /// Set while it's being stopped: "pause" or "cancel".
    stopping: Option<&'static str>,
    /// "Downloading" was announced for this run.
    announced: bool,
}

#[derive(Default)]
struct State {
    version: Option<String>,
    tool_busy: bool,
    tool_progress: f64,
    tool_error: Option<String>,
    signing_in: bool,
    refreshing: bool,
    jobs: Vec<Job>,
    last_publish: i64,
    sizes: HashMap<String, (f64, f64, i64)>,
}

static ST: LazyLock<Mutex<State>> = LazyLock::new(|| Mutex::new(State::default()));
static TOOL_JOB: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));
static REFRESH_GEN: AtomicU64 = AtomicU64::new(0);
static STOPPED: AtomicBool = AtomicBool::new(false);

/* ---------------------------------------------------------------- */
/* Files                                                             */
/* ---------------------------------------------------------------- */

fn data(app: &AppHandle) -> PathBuf {
    launcher(app).dirs.data.clone()
}

fn exe_in(data: &Path) -> PathBuf {
    data.join("tools").join("legendary.exe")
}

fn config_in(data: &Path) -> PathBuf {
    data.join("legendary")
}

/// The account's games, as last fetched (a slim copy of `legendary list`).
fn library_file(data: &Path) -> PathBuf {
    data.join("legendary-library.json")
}

fn jobs_file(data: &Path) -> PathBuf {
    data.join("legendary-jobs.json")
}

fn read_json(file: &Path) -> Option<Value> {
    let text = std::fs::read_to_string(file).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

pub fn tool_installed(app: &AppHandle) -> bool {
    exe_in(&data(app)).exists()
}

/// The Epic account Legendary is signed in to (its display name), cached by
/// user.json's (mtime, size) so frequent downloads:state polls do zero JSON parsing.
fn account_in(data: &Path) -> Option<String> {
    type FileStamp = Option<(std::time::SystemTime, u64)>;
    type AccountCache = Option<(PathBuf, FileStamp, Option<String>)>;
    static CACHE: LazyLock<Mutex<AccountCache>> = LazyLock::new(|| Mutex::new(None));
    let file = config_in(data).join("user.json");
    let stamp = std::fs::metadata(&file).ok().and_then(|m| Some((m.modified().ok()?, m.len())));
    {
        let c = CACHE.lock().unwrap();
        if let Some((ref p, ref st, ref val)) = *c {
            if *p == file && *st == stamp {
                return val.clone();
            }
        }
    }
    let val = stamp.and_then(|_| read_json(&file)).and_then(|u| u["displayName"].as_str().filter(|s| !s.is_empty()).map(str::to_string));
    *CACHE.lock().unwrap() = Some((file, stamp, val.clone()));
    val
}

pub fn account(app: &AppHandle) -> Option<String> {
    account_in(&data(app))
}

/// Legendary's installs (installed.json): app name -> entry.
fn installed_in(data: &Path) -> serde_json::Map<String, Value> {
    read_json(&config_in(data).join("installed.json")).and_then(|v| v.as_object().cloned()).unwrap_or_default()
}

/* ---------------------------------------------------------------- */
/* The tool                                                          */
/* ---------------------------------------------------------------- */

fn command(data: &Path, args: &[String]) -> tokio::process::Command {
    let config = config_in(data);
    let _ = std::fs::create_dir_all(&config);
    let mut cmd = tokio::process::Command::new(exe_in(data));
    cmd.args(args)
        .env("LEGENDARY_CONFIG_PATH", &config)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1")
        .env("PYTHONUNBUFFERED", "1")
        .no_window()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    cmd
}

struct Output {
    ok: bool,
    stdout: String,
    stderr: String,
}

async fn run(app: &AppHandle, args: &[&str], timeout_secs: u64) -> Result<Output, String> {
    let data = data(app);
    if !exe_in(&data).exists() {
        return Err("Legendary isn’t installed.".into());
    }
    let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let child = command(&data, &args).spawn().map_err(|e| e.to_string())?;
    let out = tokio::time::timeout(Duration::from_secs(timeout_secs), child.wait_with_output())
        .await
        .map_err(|_| "Epic Games didn’t answer in time. Try again.".to_string())?
        .map_err(|e| e.to_string())?;
    Ok(Output { ok: out.status.success(), stdout: String::from_utf8_lossy(&out.stdout).into_owned(), stderr: String::from_utf8_lossy(&out.stderr).into_owned() })
}

/// Legendary's last error line ("[cli] ERROR: …"), if it logged one.
fn last_error(text: &str) -> Option<String> {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\[[^\]]+\] (?:ERROR|CRITICAL): (.+)$|^ ! Failure: (.+)$").unwrap());
    text.lines().rev().find_map(|l| RE.captures(l.trim_end()).and_then(|c| c.get(1).or(c.get(2)).map(|m| m.as_str().trim().to_string())))
}

pub async fn state(app: &AppHandle) -> Value {
    let data = data(app);
    let have = exe_in(&data).exists();
    if have && ST.lock().unwrap().version.is_none() {
        if let Ok(o) = run(app, &["--version"], 20).await {
            static VER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"version "([^"]+)""#).unwrap());
            let v = VER.captures(&o.stdout).map(|c| c[1].to_string());
            ST.lock().unwrap().version = v;
        }
    }
    let (count, acc, installs) = tauri::async_runtime::spawn_blocking(move || {
        let count = read_json(&library_file(&data)).and_then(|v| v["games"].as_array().map(|a| a.len())).unwrap_or(0);
        let acc = account_in(&data);
        let installs = installed_in(&data).values().filter(|g| g["is_dlc"] != true).count();
        (count, acc, installs)
    })
    .await
    .unwrap_or((0, None, 0));
    let s = ST.lock().unwrap();
    json!({
        "installed": have,
        "version": s.version,
        "installing": s.tool_busy,
        "progress": s.tool_progress,
        "error": s.tool_error,
        "account": acc,
        "signingIn": s.signing_in,
        "refreshing": s.refreshing,
        "games": count,
        "installs": installs,
    })
}

fn emit(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let st = state(&app).await;
        send(&app, "legendary:state", st);
    });
}

fn github(url: &str) -> reqwest::RequestBuilder {
    crate::metadata::client().get(url).header("User-Agent", "PS5GameLauncher").header("Accept", "application/vnd.github+json").timeout(Duration::from_secs(15))
}

/// Download (or replace) legendary.exe from the latest release.
pub async fn install_tool(app: &AppHandle) -> Result<(), String> {
    let _job = match TOOL_JOB.try_lock() {
        Ok(g) => g,
        Err(_) => {
            // One at a time: wait for the one under way.
            let _wait = TOOL_JOB.lock().await;
            return match ST.lock().unwrap().tool_error.clone() {
                Some(e) => Err(e),
                None => Ok(()),
            };
        }
    };
    {
        let mut s = ST.lock().unwrap();
        s.tool_busy = true;
        s.tool_error = None;
        s.tool_progress = 0.0;
    }
    emit(app);
    let exe = exe_in(&data(app));
    let r: Result<String, String> = async {
        let net = |e: reqwest::Error| if e.is_timeout() || e.is_connect() { "GitHub can’t be reached. Check the internet connection.".to_string() } else { e.to_string() };
        let rel_res = github(RELEASE).send().await.map_err(net)?;
        if !rel_res.status().is_success() {
            return Err(format!("GitHub answered {}. Try again later.", rel_res.status().as_u16()));
        }
        let rel: Value = rel_res.json().await.map_err(|e| e.to_string())?;
        let assets = rel["assets"].as_array().cloned().unwrap_or_default();
        let Some(asset) = assets.iter().find(|a| a["name"] == ASSET) else { return Err("The Legendary release has no Windows download.".into()) };
        // GitHub's own SHA-256 of the file ("sha256:…").
        let Some(want) = asset["digest"].as_str().and_then(|d| d.strip_prefix("sha256:")).map(str::to_lowercase).filter(|d| d.len() == 64) else {
            return Err("The Legendary release has no checksum for its download.".into());
        };
        let dir = dirname(&exe.to_string_lossy());
        tokio::fs::create_dir_all(&dir).await.map_err(|e| e.to_string())?;
        let tmp = PathBuf::from(format!("{}.download", exe.display()));
        let mut res = crate::metadata::client().get(asset["browser_download_url"].as_str().unwrap_or("")).header("User-Agent", "PS5GameLauncher").timeout(Duration::from_secs(600)).send().await.map_err(net)?;
        if !res.status().is_success() {
            return Err(format!("The download failed ({}).", res.status().as_u16()));
        }
        let total = res.content_length().map(|n| n as f64).unwrap_or_else(|| crate::util::num(&asset["size"]));
        let mut hash = Sha256::new();
        let mut file = tokio::fs::File::create(&tmp).await.map_err(|e| e.to_string())?;
        let (mut done, mut shown) = (0f64, 0f64);
        while let Some(chunk) = res.chunk().await.map_err(net)? {
            hash.update(&chunk);
            tokio::io::AsyncWriteExt::write_all(&mut file, &chunk).await.map_err(|e| e.to_string())?;
            done += chunk.len() as f64;
            if total > 0.0 && done / total - shown >= 0.02 {
                shown = done / total;
                ST.lock().unwrap().tool_progress = shown;
                emit(app);
            }
        }
        tokio::io::AsyncWriteExt::flush(&mut file).await.map_err(|e| e.to_string())?;
        drop(file);
        let got: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
        if got != want {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err("The Legendary download doesn’t match its checksum. Try again.".into());
        }
        tokio::fs::rename(&tmp, &exe).await.map_err(|e| e.to_string())?;
        Ok(rel["tag_name"].as_str().unwrap_or("").trim_start_matches('v').to_string())
    }
    .await;
    {
        let mut s = ST.lock().unwrap();
        match &r {
            Ok(v) => s.version = (!v.is_empty()).then(|| v.clone()),
            Err(e) => s.tool_error = Some(e.clone()),
        }
        s.tool_busy = false;
        s.tool_progress = 0.0;
    }
    if r.is_ok() {
        launcher(app).settings.lock().unwrap().data["legendaryChecked"] = json!(now_ms());
        crate::store::save_soon(&launcher(app).settings, 400);
    }
    emit(app);
    r.map(|_| ())
}

/// Every week while signed in: a newer Legendary (Epic changes its services
/// now and then), when nothing is downloading.
async fn update_tool_if_due(app: &AppHandle) {
    let checked = crate::util::num(&crate::setting(app, "legendaryChecked")) as i64;
    if !tool_installed(app) || account(app).is_none() || now_ms() - checked < TOOL_CHECK_EVERY || busy() {
        return;
    }
    launcher(app).settings.lock().unwrap().data["legendaryChecked"] = json!(now_ms());
    crate::store::save_soon(&launcher(app).settings, 400);
    let Ok(res) = github(RELEASE).send().await else { return };
    let Ok(rel) = res.json::<Value>().await else { return };
    let have = ST.lock().unwrap().version.clone();
    let have = match have {
        Some(v) => Some(v),
        None => {
            let _ = state(app).await;
            ST.lock().unwrap().version.clone()
        }
    };
    if let (Some(tag), Some(have)) = (rel["tag_name"].as_str(), have) {
        if tag.trim_start_matches('v') != have && !busy() {
            let _ = install_tool(app).await;
        }
    }
}

fn busy() -> bool {
    ST.lock().unwrap().jobs.iter().any(|j| j.status == "running")
}

/* ---------------------------------------------------------------- */
/* Sign-in                                                           */
/* ---------------------------------------------------------------- */

/// Sign in with the authorization code Epic's page showed. The tool is fetched first if needed.
pub async fn login(app: &AppHandle, code: &str) -> Result<Value, String> {
    let code = code.trim().trim_matches('"').to_string();
    if code.is_empty() || !code.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("Epic didn’t give a sign-in code. Try again.".into());
    }
    if !tool_installed(app) {
        install_tool(app).await?;
    }
    ST.lock().unwrap().signing_in = true;
    emit(app);
    // An earlier account first (`auth` keeps a working sign-in otherwise).
    if account(app).is_some() {
        let _ = run(app, &["auth", "--delete"], 30).await;
    }
    let r = run(app, &["auth", "--code", &code], 90).await;
    ST.lock().unwrap().signing_in = false;
    let out = r?;
    let name = account(app);
    if name.is_none() {
        emit(app);
        let why = last_error(&out.stderr).unwrap_or_else(|| "Login attempt failed".into());
        eprintln!("[legendary] sign-in failed: {why}");
        return Err("Signing in to Epic Games didn’t work. Try again.".into());
    }
    emit(app);
    let a = app.clone();
    tauri::async_runtime::spawn(async move { refresh_library(&a).await });
    Ok(json!({ "account": name }))
}

/// Sign out: Legendary forgets the account and the library list goes. Games
/// installed here stay installed (they start offline where they can).
pub async fn logout(app: &AppHandle) -> Result<(), String> {
    if busy() {
        return Err("Wait for the Epic download to finish, or cancel it first.".into());
    }
    if tool_installed(app) {
        run(app, &["auth", "--delete"], 30).await?;
    }
    let data = data(app);
    let _ = std::fs::remove_file(library_file(&data));
    let _ = std::fs::remove_file(config_in(&data).join("user.json"));
    emit(app);
    crate::library::scan(app, true).await;
    Ok(())
}

/* ---------------------------------------------------------------- */
/* The account's library                                             */
/* ---------------------------------------------------------------- */

fn attr<'a>(meta: &'a Value, key: &str) -> Option<&'a str> {
    meta["customAttributes"][key]["value"].as_str()
}

/// Fetch the account's games (`legendary list`), keep a slim copy and rescan when it changed.
pub async fn refresh_library(app: &AppHandle) {
    if account(app).is_none() || !tool_installed(app) {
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
    let r = run(app, &["list", "--json"], 300).await;
    ST.lock().unwrap().refreshing = false;
    let out = match r {
        Ok(o) if o.ok => o,
        Ok(o) => {
            eprintln!("[legendary] list failed: {}", last_error(&o.stderr).unwrap_or_default());
            emit(app);
            return;
        }
        Err(e) => {
            eprintln!("[legendary] list failed: {e}");
            emit(app);
            return;
        }
    };
    let Ok(list) = serde_json::from_str::<Value>(out.stdout.trim()) else {
        emit(app);
        return;
    };
    let data = data(app);
    let mut games = Vec::new();
    for g in list.as_array().into_iter().flatten() {
        let app_name = g["app_name"].as_str().unwrap_or("");
        let meta = &g["metadata"];
        if app_name.is_empty() || meta.get("mainGameItem").is_some() {
            continue;
        }
        // Games that another store installs (EA app, Ubisoft Connect) aren't Legendary's to install.
        if attr(meta, "ThirdPartyManagedApp").or(attr(meta, "ThirdPartyManagedProvider")).is_some_and(|v| !v.is_empty()) {
            continue;
        }
        // Only what the catalog calls a game (not an app or a tool).
        if let Some(cats) = meta["categories"].as_array().filter(|c| !c.is_empty()) {
            if !cats.iter().any(|c| c["path"] == "games") {
                continue;
            }
        }
        // The newest build and local metadata, from Legendary's own copy of the game's data.
        let local_meta = read_json(&config_in(&data).join("metadata").join(format!("{app_name}.json")));
        let version = local_meta.as_ref().and_then(|m| m["asset_infos"]["Windows"]["build_version"].as_str().map(str::to_string)).unwrap_or_default();
        let title_str = g["app_title"].as_str().filter(|t| !t.is_empty()).unwrap_or(app_name);
        let desc = meta["description"]
            .as_str()
            .map(str::trim)
            .filter(|d| !d.is_empty() && !d.eq_ignore_ascii_case(title_str))
            .unwrap_or("");
        let developer = meta["developer"].as_str().unwrap_or("").trim();
        let released = meta["releaseInfo"]
            .as_array()
            .and_then(|a| a.first())
            .and_then(|r| r["dateAdded"].as_str())
            .and_then(crate::metadata::parse_date_ms);
        games.push(json!({
            "app": app_name,
            "title": title_str,
            "namespace": meta["namespace"],
            "item": meta["id"],
            "folder": attr(meta, "FolderName").filter(|f| !f.is_empty()).unwrap_or(app_name),
            "version": version,
            "offline": attr(meta, "CanRunOffline").is_none_or(|v| v.eq_ignore_ascii_case("true")),
            "slug": attr(meta, "com.epicgames.app.productSlug").map(|s| s.trim_end_matches("/home").to_string()),
            "description": desc,
            "developer": developer,
            "released": released,
        }));
    }
    let new = json!({ "account": account_in(&data), "at": now_ms(), "games": games });
    let old = read_json(&library_file(&data));
    let changed = old.as_ref().is_none_or(|o| o["games"] != new["games"] || o["account"] != new["account"]);
    let _ = crate::util::atomic_write(&library_file(&data), serde_json::to_vec(&new).unwrap_or_default());
    emit(app);
    if changed {
        crate::library::scan(app, true).await;
    }
    publish(app, true);
}

/// Build local fallback metadata for an Epic game from Legendary's catalog / metadata/<app>.json.
fn local_epic_meta(data: &Path, app_name: &str, title: &str, info: Option<&Value>) -> Value {
    let mut desc = info.and_then(|i| i["description"].as_str()).unwrap_or("").trim().to_string();
    let mut dev = info.and_then(|i| i["developer"].as_str()).unwrap_or("").trim().to_string();
    let mut released = info.and_then(|i| i["released"].as_i64());
    if desc.is_empty() || dev.is_empty() {
        if let Some(m) = read_json(&config_in(data).join("metadata").join(format!("{app_name}.json"))) {
            let meta = &m["metadata"];
            if desc.is_empty() {
                if let Some(d) = meta["description"].as_str().map(str::trim).filter(|d| !d.is_empty() && !d.eq_ignore_ascii_case(title)) {
                    desc = d.to_string();
                }
            }
            if dev.is_empty() {
                if let Some(d) = meta["developer"].as_str().map(str::trim).filter(|d| !d.is_empty()) {
                    dev = d.to_string();
                }
            }
            if released.is_none() {
                released = meta["releaseInfo"].as_array().and_then(|a| a.first()).and_then(|r| r["dateAdded"].as_str()).and_then(crate::metadata::parse_date_ms);
            }
        }
    }
    if desc.is_empty() && dev.is_empty() && released.is_none() {
        return Value::Null;
    }
    json!({
        "title": title,
        "description": desc,
        "developer": dev,
        "publisher": "",
        "franchise": "",
        "released": released,
    })
}

/// The Epic games for the library scan. egl: what scanner::scan_epic found
/// (the Epic Games Launcher's installs, and while not signed in here the
/// games its caches list as owned). Signed in, the owned games come from
/// Legendary instead and download through it.
pub fn scan(data: &Path, egl: Vec<Value>, owned: bool) -> Vec<Value> {
    let installed = installed_in(data);
    let library = read_json(&library_file(data)).filter(|l| l["account"].as_str().is_some() && l["account"].as_str() == account_in(data).as_deref());
    let by_app: HashMap<String, Value> = library.as_ref().and_then(|l| l["games"].as_array()).into_iter().flatten().filter_map(|g| g["app"].as_str().map(|a| (a.to_string(), g.clone()))).collect();
    let mut out: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    // Installed here.
    for (app_name, e) in &installed {
        let dir = e["install_path"].as_str().unwrap_or("");
        if e["is_dlc"] == true || dir.is_empty() || !exists(dir) {
            continue;
        }
        let exe = e["executable"].as_str().filter(|x| !x.is_empty()).map(|x| join(&[dir, x]));
        let direct = exe.as_ref().map(|x| {
            json!({
                "target": x,
                "args": format!("{} -epicapp={app_name} -epicenv=Prod -EpicPortal", e["launch_parameters"].as_str().unwrap_or("").trim()).trim().to_string(),
                "cwd": dirname(x),
            })
        });
        let info = by_app.get(app_name);
        let name = tidy_name(e["title"].as_str().filter(|t| !t.is_empty()).unwrap_or(app_name));
        out.push(json!({
            "id": format!("epic-{app_name}"),
            "name": name,
            "source": "epic",
            "installDir": dir,
            "exe": exe,
            "launch": { "type": "legendary", "app": app_name },
            "direct": direct,
            "directSafe": e["can_run_offline"] == true && e["requires_ot"] != true,
            "installed": true,
            "legendaryApp": app_name,
            "epicNamespace": info.and_then(|i| i["namespace"].as_str()).map(|n| json!(n)).unwrap_or(Value::Null),
            "epicAppName": app_name,
            "epicInstall": Value::Null,
            "epicSlug": info.map(|i| i["slug"].clone()).unwrap_or(Value::Null),
            "epicMeta": local_epic_meta(data, app_name, &name, info),
        }));
        seen.insert(app_name.clone());
    }
    let slug_of = |g: &Value| g["epicSlug"].clone();
    let egl_by_app: HashMap<String, Value> = egl.iter().filter_map(|g| g["id"].as_str().and_then(|i| i.strip_prefix("epic-")).map(|a| (a.to_string(), g.clone()))).collect();
    // Installed by the Epic Games Launcher (it keeps starting and updating them).
    for g in &egl {
        let Some(app_name) = g["id"].as_str().and_then(|i| i.strip_prefix("epic-")) else { continue };
        if g["installed"] == false || seen.contains(app_name) {
            continue;
        }
        let mut g = g.clone();
        let info = by_app.get(app_name);
        let name = g["name"].as_str().unwrap_or(app_name).to_string();
        if !crate::util::truthy(&g["epicSlug"]) {
            if let Some(slug) = info.and_then(|i| i["slug"].as_str()) {
                g["epicSlug"] = json!(slug);
            }
        }
        if !crate::util::truthy(&g["epicNamespace"]) {
            if let Some(ns) = info.and_then(|i| i["namespace"].as_str()) {
                g["epicNamespace"] = json!(ns);
            }
        }
        if !crate::util::truthy(&g["epicAppName"]) {
            g["epicAppName"] = json!(app_name);
        }
        g["epicMeta"] = local_epic_meta(data, app_name, &name, info);
        g["legendaryApp"] = Value::Null;
        out.push(g);
        seen.insert(app_name.to_string());
    }
    if !owned {
        return out;
    }
    if let Some(lib) = &library {
        // Owned, not installed: downloads through Legendary (preserve ordered array order).
        for info in lib["games"].as_array().into_iter().flatten() {
            let Some(app_name) = info["app"].as_str() else { continue };
            if seen.contains(app_name) {
                continue;
            }
            let egl_g = egl_by_app.get(app_name);
            let slug = info["slug"].as_str().map(|s| json!(s)).or_else(|| egl_g.map(slug_of)).unwrap_or(Value::Null);
            let ns = info["namespace"].as_str().unwrap_or("");
            let item = info["item"].as_str().unwrap_or("");
            let name = tidy_name(info["title"].as_str().unwrap_or(app_name));
            out.push(json!({
                "id": format!("epic-{app_name}"),
                "name": name,
                "source": "epic",
                "installDir": "",
                "sizeOnDisk": 0,
                "launch": { "type": "legendary", "app": app_name },
                "installed": false,
                "legendaryApp": app_name,
                "epicNamespace": if ns.is_empty() { Value::Null } else { json!(ns) },
                "epicAppName": app_name,
                "epicInstall": if ns.is_empty() || item.is_empty() { Value::Null } else { json!(crate::scanner::epic_install_uri(ns, item, app_name)) },
                "epicSlug": slug,
                "epicMeta": local_epic_meta(data, app_name, &name, Some(info)),
            }));
            seen.insert(app_name.to_string());
        }
    }
    // Owned per the Epic Games Launcher's caches (not signed in here, or
    // games Legendary can't install): its install dialog.
    for g in &egl {
        let Some(app_name) = g["id"].as_str().and_then(|i| i.strip_prefix("epic-")) else { continue };
        if g["installed"] != false || seen.contains(app_name) {
            continue;
        }
        let mut g = g.clone();
        g["legendaryApp"] = Value::Null;
        out.push(g);
        seen.insert(app_name.to_string());
    }
    out
}

/* ---------------------------------------------------------------- */
/* Installs and updates                                              */
/* ---------------------------------------------------------------- */

fn app_of(game: &Value) -> Result<String, String> {
    game["legendaryApp"].as_str().filter(|a| !a.is_empty()).map(str::to_string).ok_or_else(|| "This game can't be installed from here.".to_string())
}

/// The drives a game can go to (X:\Epic Games), with their free space, and the game's sizes.
pub async fn install_info(app: &AppHandle, game: &Value) -> Result<Value, String> {
    let app_name = app_of(game)?;
    if account(app).is_none() {
        return Err("Sign in to Epic Games first (Settings › Users and Accounts).".into());
    }
    const SIZE_TTL_MS: i64 = 30 * 60 * 1000;
    let cached_sizes = {
        let s = ST.lock().unwrap();
        s.sizes
            .get(&app_name)
            .filter(|(_, _, at)| now_ms() - *at < SIZE_TTL_MS)
            .map(|&(sz, dl, _)| (sz, dl))
    };

    let drives_fut = crate::storage::drives(app);
    let info_fut = async {
        if let Some(pair) = cached_sizes {
            return pair;
        }
        let (mut size, mut download) = (0.0, 0.0);
        if let Ok(o) = run(app, &["info", &app_name, "--json"], 60).await {
            if let Ok(v) = serde_json::from_str::<Value>(o.stdout.trim()) {
                size = crate::util::num(&v["manifest"]["disk_size"]);
                download = crate::util::num(&v["manifest"]["download_size"]);
                if size > 0.0 || download > 0.0 {
                    ST.lock().unwrap().sizes.insert(app_name.clone(), (size, download, now_ms()));
                }
            }
        }
        (size, download)
    };
    let (drives_val, (size, download)) = tokio::join!(drives_fut, info_fut);

    let mut libraries = Vec::new();
    for d in drives_val.as_array().into_iter().flatten() {
        let root = d["root"].as_str().unwrap_or("");
        if root.len() < 2 {
            continue;
        }
        let path = join(&[root, "Epic Games"]);
        libraries.push(json!({ "path": path, "drive": root.chars().take(2).collect::<String>().to_uppercase(), "free": d["free"], "total": d["total"] }));
    }
    Ok(json!({
        "libraries": libraries,
        "size": size,
        "download": download,
        "steamRunning": false,
        "gameRunning": false,
        "via": "legendary",
    }))
}

fn sanitize_folder(name: &str) -> String {
    let s: String = name.chars().map(|c| if r#"<>:"/\|?*"#.contains(c) || c.is_control() { '_' } else { c }).collect();
    let s = s.trim().trim_end_matches('.').trim().to_string();
    if s.is_empty() {
        "Game".into()
    } else {
        s
    }
}

/// Download and install a game the account owns, into base (X:\Epic Games).
pub async fn install(app: &AppHandle, game: &Value, base: &str) -> Result<Value, String> {
    let app_name = app_of(game)?;
    if account(app).is_none() {
        return Err("Sign in to Epic Games first (Settings › Users and Accounts).".into());
    }
    let base = base.trim_end_matches(['\\', '/']).to_string();
    let root_ok = base.len() >= 2 && base.as_bytes()[0].is_ascii_alphabetic() && base.as_bytes()[1] == b':' && exists(&format!("{}\\", &base[..2]));
    if !root_ok {
        return Err("That drive is gone.".into());
    }
    let data = data(app);
    let folder = read_json(&library_file(&data))
        .and_then(|l| l["games"].as_array().and_then(|a| a.iter().find(|g| g["app"] == app_name.as_str()).and_then(|g| g["folder"].as_str().map(str::to_string))))
        .unwrap_or_else(|| app_name.clone());
    let folder = sanitize_folder(&folder);
    // Already in the list: under way, or (stopped / failed) again, to where it's picked now.
    let old = {
        let mut s = ST.lock().unwrap();
        match s.jobs.iter().position(|j| j.app == app_name) {
            Some(i) if matches!(s.jobs[i].status.as_str(), "queued" | "running") => return Ok(json!(true)),
            Some(i) if s.jobs[i].base.eq_ignore_ascii_case(&base) => {
                s.jobs[i].status = "queued".into();
                s.jobs[i].error.clear();
                None
            }
            Some(i) => Some(s.jobs.remove(i)),
            None => None,
        }
    };
    if let Some(old) = &old {
        clean_up(app, old);
    } else if ST.lock().unwrap().jobs.iter().any(|j| j.app == app_name) {
        save_jobs(app);
        publish(app, true);
        pump(app);
        return Ok(json!(true));
    }
    let fresh = !Path::new(&base).join(&folder).exists();
    queue(app, Job { app: app_name, game_id: game["id"].clone(), name: game["name"].as_str().unwrap_or("").to_string(), install: true, base, folder, fresh, ..Default::default() });
    Ok(json!(true))
}

/// Update a game installed here (or try again / resume).
pub async fn update(app: &AppHandle, game: &Value) -> Result<Value, String> {
    let app_name = app_of(game)?;
    if account(app).is_none() {
        return Err("Sign in to Epic Games first (Settings › Users and Accounts).".into());
    }
    let existing = {
        let mut s = ST.lock().unwrap();
        match s.jobs.iter_mut().find(|j| j.app == app_name) {
            Some(j) if j.status == "paused" || j.status == "error" => {
                j.status = "queued".into();
                j.error.clear();
                true
            }
            Some(_) => return Ok(json!(true)),
            None => false,
        }
    };
    if existing {
        save_jobs(app);
        publish(app, true);
        pump(app);
        return Ok(json!(true));
    }
    if !installed_in(&data(app)).contains_key(&app_name) {
        return Err("This game isn’t installed.".into());
    }
    queue(app, Job { app: app_name, game_id: game["id"].clone(), name: game["name"].as_str().unwrap_or("").to_string(), install: false, ..Default::default() });
    Ok(json!(true))
}

fn queue(app: &AppHandle, mut job: Job) {
    {
        let mut s = ST.lock().unwrap();
        if s.jobs.iter().any(|j| j.app == job.app) {
            return;
        }
        job.status = "queued".into();
        job.since = now_ms();
        s.jobs.push(job);
    }
    save_jobs(app);
    publish(app, true);
    pump(app);
}

/// Pause, resume or cancel a download (the Downloads screen).
pub fn control(app: &AppHandle, app_name: &str, what: &str) -> Result<(), String> {
    let (kill, removed) = {
        let mut s = ST.lock().unwrap();
        let Some(i) = s.jobs.iter().position(|j| j.app == app_name) else { return Err("That download is gone.".into()) };
        let running = s.jobs[i].status == "running";
        match what {
            "pause" | "cancel" if running => {
                s.jobs[i].stopping = Some(if what == "pause" { "pause" } else { "cancel" });
                (s.jobs[i].pid, None)
            }
            "pause" => {
                if s.jobs[i].status == "queued" {
                    s.jobs[i].status = "paused".into();
                }
                (None, None)
            }
            "resume" => {
                if matches!(s.jobs[i].status.as_str(), "paused" | "error") {
                    s.jobs[i].status = "queued".into();
                    s.jobs[i].error.clear();
                }
                (None, None)
            }
            "cancel" => (None, Some(s.jobs.remove(i))),
            _ => (None, None),
        }
    };
    if let Some(j) = removed {
        clean_up(app, &j);
    }
    if let Some(pid) = kill {
        kill_tree(pid);
    }
    save_jobs(app);
    publish(app, true);
    pump(app);
    Ok(())
}

/// Legendary and the download processes it started.
fn kill_tree(pid: u32) {
    let _ = std::process::Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).no_window().stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
}

/// A cancelled install: its resume file and (if it made it) the game's folder.
/// Runs cleanup on a blocking thread so multi-GB directory removal never stalls Tokio.
fn clean_up(app: &AppHandle, j: &Job) {
    let data = data(app);
    let app_name = j.app.clone();
    let remove_game_dir = j.install && j.fresh && !j.base.is_empty() && !j.folder.is_empty();
    let dir = Path::new(&j.base).join(&j.folder);
    tauri::async_runtime::spawn_blocking(move || {
        let _ = std::fs::remove_file(config_in(&data).join("tmp").join(format!("{app_name}.resume")));
        if remove_game_dir && !installed_in(&data).contains_key(&app_name) && dir.is_dir() {
            let _ = std::fs::remove_dir_all(&dir);
        }
    });
}

fn save_jobs(app: &AppHandle) {
    let list: Vec<Value> = ST
        .lock()
        .unwrap()
        .jobs
        .iter()
        .map(|j| {
            json!({
                "app": j.app, "gameId": j.game_id, "name": j.name, "install": j.install, "base": j.base, "folder": j.folder, "fresh": j.fresh,
                "status": if j.status == "running" { "queued" } else { j.status.as_str() }, "error": j.error, "since": j.since,
            })
        })
        .collect();
    let file = jobs_file(&data(app));
    if list.is_empty() {
        let _ = std::fs::remove_file(file);
    } else {
        let _ = crate::util::atomic_write(&file, serde_json::to_vec(&list).unwrap_or_default());
    }
}

fn load_jobs(app: &AppHandle) {
    let Some(list) = read_json(&jobs_file(&data(app))) else { return };
    let mut s = ST.lock().unwrap();
    for v in list.as_array().into_iter().flatten() {
        let app_name = v["app"].as_str().unwrap_or("").to_string();
        if app_name.is_empty() || s.jobs.iter().any(|j| j.app == app_name) {
            continue;
        }
        let st = v["status"].as_str().unwrap_or("queued");
        s.jobs.push(Job {
            app: app_name,
            game_id: v["gameId"].clone(),
            name: v["name"].as_str().unwrap_or("").to_string(),
            install: v["install"] == true,
            base: v["base"].as_str().unwrap_or("").to_string(),
            folder: v["folder"].as_str().unwrap_or("").to_string(),
            fresh: v["fresh"] == true,
            status: if matches!(st, "paused" | "error") { st.to_string() } else { "queued".into() },
            error: v["error"].as_str().unwrap_or("").to_string(),
            since: v["since"].as_i64().unwrap_or_else(now_ms),
            ..Default::default()
        });
    }
}

/// Start the next queued download when none is running (one at a time, as Legendary allows).
fn pump(app: &AppHandle) {
    if STOPPED.load(Ordering::SeqCst) || account(app).is_none() || !tool_installed(app) {
        return;
    }
    let next = {
        let mut s = ST.lock().unwrap();
        if s.jobs.iter().any(|j| j.status == "running") {
            return;
        }
        s.jobs.iter_mut().find(|j| j.status == "queued").map(|j| {
            j.status = "running".into();
            j.total = 0.0;
            j.size = 0.0;
            j.pct = 0.0;
            j.speed = 0.0;
            j.eta = None;
            j.error.clear();
            j.pid = None;
            j.stopping = None;
            j.app.clone()
        })
    };
    if let Some(a) = next {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { run_job(&app, &a).await });
    }
}

async fn read_lines<R: AsyncRead + Unpin>(r: R, tx: tokio::sync::mpsc::UnboundedSender<String>) {
    let mut rd = BufReader::new(r);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match rd.read_until(b'\n', &mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                for part in String::from_utf8_lossy(&buf).split('\r') {
                    let line = part.trim_end_matches('\n').to_string();
                    if !line.trim().is_empty() && tx.send(line).is_err() {
                        return;
                    }
                }
            }
        }
    }
}

static PROGRESS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"= Progress: ([\d.]+)%.*?ETA: (\d+):(\d+):(\d+)").unwrap());
static SPEED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\+ Download\s*-\s*([\d.]+) MiB/s").unwrap());
static DL_SIZE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\] INFO: Download size: ([\d.]+) MiB").unwrap());
static INST_SIZE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\] INFO: Install size: ([\d.]+) MiB").unwrap());

/// One line of Legendary's output: what it says about the download.
fn parse(j: &mut Job, line: &str) {
    if let Some(c) = PROGRESS.captures(line) {
        j.pct = c[1].parse::<f64>().unwrap_or(0.0).clamp(0.0, 100.0);
        let secs = c[2].parse::<f64>().unwrap_or(0.0) * 3600.0 + c[3].parse::<f64>().unwrap_or(0.0) * 60.0 + c[4].parse::<f64>().unwrap_or(0.0);
        j.eta = (secs > 0.0).then_some(secs);
    } else if let Some(c) = SPEED.captures(line) {
        j.speed = c[1].parse::<f64>().unwrap_or(0.0) * MIB;
    } else if let Some(c) = DL_SIZE.captures(line) {
        j.total = c[1].parse::<f64>().unwrap_or(0.0) * MIB;
    } else if let Some(c) = INST_SIZE.captures(line) {
        j.size = c[1].parse::<f64>().unwrap_or(0.0) * MIB;
    }
}

/// What to tell the user about a failed download.
fn friendly(err: &str) -> String {
    let e = err.to_lowercase();
    if e.contains("disk space") {
        "Not enough space".into()
    } else if e.contains("login failed") || e.contains("log in failed") || e.contains("invalid credentials") {
        "Sign in to Epic Games again".into()
    } else if e.contains("lock") {
        "Another Epic download is running".into()
    } else if err.is_empty() {
        "Couldn't download".into()
    } else {
        err.to_string()
    }
}

async fn run_job(app: &AppHandle, app_name: &str) {
    let data = data(app);
    let Some(job) = ST.lock().unwrap().jobs.iter().find(|j| j.app == app_name).cloned() else { return };
    // Listed as installed here but its folder is gone (deleted by hand): forget it first.
    if job.install {
        if let Some(e) = installed_in(&data).get(app_name) {
            if e["install_path"].as_str().is_none_or(|d| !exists(d)) {
                let _ = run(app, &["-y", "uninstall", app_name, "--keep-files", "--skip-uninstaller"], 60).await;
            }
        }
    }
    let mut args: Vec<String> = vec!["-y".into(), "install".into(), app_name.into(), "--skip-sdl".into(), "--skip-dlcs".into()];
    if job.install && !installed_in(&data).contains_key(app_name) {
        args.extend(["--base-path".into(), job.base.clone(), "--game-folder".into(), job.folder.clone()]);
    }
    let mut child = match command(&data, &args).spawn() {
        Ok(c) => c,
        Err(e) => {
            finish(app, app_name, false, Some(e.to_string())).await;
            return;
        }
    };
    let pid = child.id();
    let stop_now = {
        let mut s = ST.lock().unwrap();
        match s.jobs.iter_mut().find(|j| j.app == app_name) {
            Some(j) => {
                j.pid = pid;
                j.stopping.is_some()
            }
            None => true,
        }
    };
    // Paused or cancelled while it was starting.
    if stop_now {
        if let Some(p) = pid {
            kill_tree(p);
        }
    }
    publish(app, true);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    if let Some(o) = child.stdout.take() {
        tokio::spawn(read_lines(o, tx.clone()));
    }
    if let Some(e) = child.stderr.take() {
        tokio::spawn(read_lines(e, tx.clone()));
    }
    drop(tx);
    let mut last_error_line: Option<String> = None;
    let mut log: Vec<String> = Vec::new();
    let mut finished = false;
    while let Some(line) = rx.recv().await {
        if let Some(e) = last_error(&line) {
            last_error_line = Some(e);
        }
        // Done, or nothing to do (already up to date).
        if line.contains("Finished installation process") || line.contains("Download size is 0") {
            finished = true;
        }
        if log.len() > 40 {
            log.remove(0);
        }
        log.push(line.clone());
        let announce = {
            let mut s = ST.lock().unwrap();
            match s.jobs.iter_mut().find(|j| j.app == app_name) {
                Some(j) => {
                    parse(j, &line);
                    let first = !j.announced && j.total > 0.0;
                    if first {
                        j.announced = true;
                    }
                    first.then(|| (j.install, j.name.clone(), j.game_id.clone(), j.total))
                }
                None => None,
            }
        };
        if let Some((install, name, game_id, total)) = announce {
            notify(app, json!({ "title": if install { "Downloading" } else { "Downloading update" }, "body": format!("{name} · {}", fmt_bytes(total)), "gameId": game_id }));
        }
        publish(app, false);
    }
    let status = child.wait().await.ok();
    // (Legendary also ends with 0 when it gives up early, so: did it finish, and is the game listed?)
    let ok = status.is_some_and(|s| s.success()) && finished && (!job.install || installed_in(&data).contains_key(app_name));
    if !ok {
        eprintln!("[legendary] {app_name} ended ({:?}): {}", status.and_then(|s| s.code()), log.iter().rev().take(6).rev().cloned().collect::<Vec<_>>().join(" | "));
    }
    finish(app, app_name, ok, last_error_line).await;
}

async fn finish(app: &AppHandle, app_name: &str, ok: bool, err: Option<String>) {
    let (job, stopping) = {
        let mut s = ST.lock().unwrap();
        let Some(i) = s.jobs.iter().position(|j| j.app == app_name) else { return };
        let stopping = s.jobs[i].stopping.take();
        s.jobs[i].pid = None;
        s.jobs[i].speed = 0.0;
        match stopping {
            Some("pause") => {
                s.jobs[i].status = "paused".into();
                (s.jobs[i].clone(), stopping)
            }
            Some(_) => (s.jobs.remove(i), stopping),
            None if ok => (s.jobs.remove(i), stopping),
            None => {
                s.jobs[i].status = "error".into();
                s.jobs[i].error = friendly(err.as_deref().unwrap_or(""));
                (s.jobs[i].clone(), stopping)
            }
        }
    };
    match stopping {
        Some("cancel") => clean_up(app, &job),
        Some(_) => {}
        None if ok => {
            notify(app, json!({ "completedDownload": format!("legendary:{}", job.app), "title": if job.install { "Download complete" } else { "Update complete" }, "body": job.name, "gameId": job.game_id }));
            crate::library::scan(app, true).await;
            // The newest builds again, so a game just brought up to date isn't listed as behind.
            let a = app.clone();
            tauri::async_runtime::spawn(async move { refresh_library(&a).await });
        }
        None => {
            notify(app, json!({ "error": true, "icon": "info", "title": if job.install { "Download failed" } else { "Update failed" }, "body": format!("{} · {}", job.name, job.error), "gameId": job.game_id }));
        }
    }
    save_jobs(app);
    emit(app);
    publish(app, true);
    pump(app);
}

/// After the game's folder was deleted (Settings › Storage): Legendary forgets the install.
pub async fn forget_install(app: &AppHandle, app_name: &str) {
    if installed_in(&data(app)).contains_key(app_name) {
        let _ = run(app, &["-y", "uninstall", app_name, "--keep-files", "--skip-uninstaller"], 60).await;
    }
}

// Only let Legendary remove its own installation. An EGL catalog ID alone
// doesn't establish ownership of a directory or an Epic manifest.
fn validate_install(installs: &serde_json::Map<String, Value>, app_name: &str, dir: &Path) -> Result<(), String> {
    let mismatch = "The Epic installation has changed. Scan your library again.";
    if app_name.is_empty() || app_name.starts_with('-') || app_name.contains(['/', '\\']) || !dir.is_absolute() || !dir.is_dir() {
        return Err(mismatch.into());
    }
    let entry = installs.get(app_name).ok_or(mismatch)?;
    let actual = Path::new(entry["install_path"].as_str().ok_or(mismatch)?);
    let canonical = std::fs::canonicalize(dir).map_err(|_| mismatch)?;
    if entry["is_dlc"] == true || !actual.is_absolute() || actual != dir || canonical.parent().is_none()
        || std::fs::canonicalize(actual).ok().as_ref() != Some(&canonical) {
        return Err(mismatch.into());
    }
    Ok(())
}

pub async fn uninstall(app: &AppHandle, app_name: &str, install_dir: &str) -> Result<(), String> {
    if !tool_installed(app) {
        return Err("Install Legendary in Settings to uninstall this game.".into());
    }
    if ST.lock().unwrap().jobs.iter().any(|j| j.app == app_name) {
        return Err("Finish or cancel the Epic download first.".into());
    }
    let data = data(app);
    validate_install(&installed_in(&data), app_name, Path::new(install_dir))?;
    let out = run(app, &["-y", "uninstall", app_name, "--skip-uninstaller"], 180).await?;
    let updated = read_json(&config_in(&data).join("installed.json"));
    if !out.ok || updated.as_ref().and_then(Value::as_object).is_none_or(|m| m.contains_key(app_name)) {
        return Err(last_error(&out.stderr).unwrap_or_else(|| "Legendary couldn't confirm the uninstall. Scan your library again.".into()));
    }
    publish(app, true);
    Ok(())
}

#[test]
fn uninstall_requires_matching_legendary_installation() {
    let here = std::env::current_dir().unwrap();
    let map = json!({"title":{"install_path":here}, "dlc":{"install_path":here,"is_dlc":true}});
    let installed = map.as_object().unwrap();
    assert!(validate_install(installed, "title", &here).is_ok());
    assert!(validate_install(installed, "other", &here).is_err());
    assert!(validate_install(installed, "title", here.parent().unwrap()).is_err());
    assert!(validate_install(installed, "dlc", &here).is_err());
}

/* ---------------------------------------------------------------- */
/* The Downloads list                                                */
/* ---------------------------------------------------------------- */

/// Downloads under way and updates available, shaped like steamdownloads' items.
pub fn items(app: &AppHandle) -> Vec<Value> {
    let data = data(app);
    let s = ST.lock().unwrap();
    let mut out = Vec::new();
    let mut listed: HashSet<String> = HashSet::new();
    for j in &s.jobs {
        let (status, phase) = match j.status.as_str() {
            "running" if j.total == 0.0 => ("downloading", "preparing"),
            "running" if j.pct >= 100.0 => ("installing", ""),
            "running" => ("downloading", ""),
            other => (other, ""),
        };
        let done = (j.total * j.pct / 100.0).min(j.total);
        out.push(json!({
            "appid": format!("legendary:{}", j.app),
            "source": "epic",
            "legendary": true,
            "gameId": j.game_id,
            "name": j.name,
            "status": status,
            "phase": phase,
            "install": j.install,
            "total": j.total,
            "done": done,
            "stageTotal": 0,
            "staged": 0,
            "speed": crate::util::js_round(if status == "downloading" { j.speed } else { 0.0 }),
            "eta": if status == "downloading" { j.eta.map(|e| json!(e)).unwrap_or(Value::Null) } else { Value::Null },
            "error": j.error,
            "scheduled": 0,
            "launcherRunning": true,
            "since": j.since,
        }));
        listed.insert(j.app.clone());
    }
    drop(s);
    // Updates: Epic has a newer build than the one installed here.
    // Cached by (library-file stamp, installed-file stamp) so 1s downloads:state
    // polls don't re-read & parse both JSON files from disk every second.
    type FileStamp = Option<(std::time::SystemTime, u64)>;
    type UpdCache = Option<(FileStamp, FileStamp, Vec<(String, String)>)>;
    static UPD_CACHE: LazyLock<Mutex<UpdCache>> = LazyLock::new(|| Mutex::new(None));
    let lib_f = library_file(&data);
    let inst_f = config_in(&data).join("installed.json");
    let stamp = |p: &Path| std::fs::metadata(p).ok().and_then(|m| Some((m.modified().ok()?, m.len())));
    let (ls, is) = (stamp(&lib_f), stamp(&inst_f));
    let updates: Vec<(String, String)> = {
        let cached = {
            let c = UPD_CACHE.lock().unwrap();
            c.as_ref().filter(|(a, b, _)| *a == ls && *b == is).map(|(_, _, u)| u.clone())
        };
        match cached {
            Some(u) => u,
            None => {
                let mut u = Vec::new();
                if let Some(lib) = read_json(&lib_f) {
                    let installed = installed_in(&data);
                    for g in lib["games"].as_array().into_iter().flatten() {
                        let Some(app_name) = g["app"].as_str() else { continue };
                        let Some(e) = installed.get(app_name) else { continue };
                        let latest = g["version"].as_str().unwrap_or("");
                        if latest.is_empty() || e["version"].as_str() == Some(latest) || !e["install_path"].as_str().is_some_and(exists) {
                            continue;
                        }
                        u.push((app_name.to_string(), tidy_name(e["title"].as_str().unwrap_or(app_name))));
                    }
                }
                *UPD_CACHE.lock().unwrap() = Some((ls, is, u.clone()));
                u
            }
        }
    };
    for (app_name, name) in updates {
        if listed.contains(&app_name) {
            continue;
        }
        out.push(json!({
            "appid": format!("legendary:{app_name}"),
            "source": "epic",
            "legendary": true,
            "gameId": format!("epic-{app_name}"),
            "name": name,
            "status": "available",
            "phase": "",
            "install": false,
            "total": 0, "done": 0, "stageTotal": 0, "staged": 0, "speed": 0,
            "eta": Value::Null,
            "error": "",
            "scheduled": 0,
            "launcherRunning": true,
            "since": 0,
        }));
    }
    out
}

fn publish(app: &AppHandle, now: bool) {
    {
        let mut s = ST.lock().unwrap();
        let t = now_ms();
        if !now && t - s.last_publish < 700 {
            return;
        }
        s.last_publish = t;
    }
    send(app, "downloads:state", crate::steamdownloads::public_state(app));
}

fn fmt_bytes(n: f64) -> String {
    let u = ["B", "KB", "MB", "GB", "TB"];
    let mut i = 0;
    let mut v = n;
    while v >= 1000.0 && i < u.len() - 1 {
        v /= 1000.0;
        i += 1;
    }
    if v >= 100.0 || i == 0 {
        format!("{} {}", crate::util::js_round(v), u[i])
    } else {
        format!("{:.1} {}", v, u[i])
    }
}

fn notify(app: &AppHandle, n: Value) {
    let mut out = json!({ "icon": "download", "kind": "downloads" });
    if let (Value::Object(o), Value::Object(m)) = (&mut out, n) {
        o.extend(m);
    }
    send(app, "notify", out);
}

/* ---------------------------------------------------------------- */
/* Starting a game                                                   */
/* ---------------------------------------------------------------- */

fn quote(arg: &str) -> String {
    if arg.is_empty() {
        return "\"\"".into();
    }
    if (arg.starts_with('"') && arg.ends_with('"') && arg.len() > 1) || !arg.contains([' ', '\t', '"']) {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut slashes = 0usize;
    for ch in arg.chars() {
        match ch {
            '\\' => slashes += 1,
            '"' => {
                for _ in 0..slashes * 2 + 1 {
                    out.push('\\');
                }
                out.push('"');
                slashes = 0;
            }
            other => {
                for _ in 0..slashes {
                    out.push('\\');
                }
                slashes = 0;
                out.push(other);
            }
        }
    }
    for _ in 0..slashes * 2 {
        out.push('\\');
    }
    out.push('"');
    out
}

/// How to start a game installed here: (exe, arguments, working folder), with
/// Epic's sign-in for the game when signed in (else offline).
pub async fn launch_params(app: &AppHandle, app_name: &str, extra: &str) -> Result<(String, String, String), String> {
    let mut tries: Vec<Vec<&str>> = Vec::new();
    if account(app).is_some() {
        tries.push(vec!["launch", app_name, "--json", "--skip-version-check"]);
    }
    tries.push(vec!["launch", app_name, "--json", "--offline"]);
    let mut last = String::new();
    for args in tries {
        let o = match run(app, &args, 60).await {
            Ok(o) => o,
            Err(e) => {
                last = e;
                continue;
            }
        };
        let Ok(p) = serde_json::from_str::<Value>(o.stdout.trim()) else {
            last = last_error(&o.stderr).unwrap_or_else(|| "Couldn't start the game.".into());
            continue;
        };
        let dir = p["game_directory"].as_str().unwrap_or("");
        let exe = join(&[dir, p["game_executable"].as_str().unwrap_or("")]);
        if !exists(&exe) {
            return Err(format!("Executable not found: {exe}"));
        }
        let mut parts: Vec<String> = Vec::new();
        for k in ["game_parameters", "user_parameters", "egl_parameters"] {
            for a in p[k].as_array().into_iter().flatten().filter_map(|a| a.as_str()) {
                parts.push(quote(a));
            }
        }
        let mut line = parts.join(" ");
        if !extra.trim().is_empty() {
            line = format!("{line} {}", extra.trim()).trim().to_string();
        }
        let cwd = p["working_directory"].as_str().filter(|c| !c.is_empty() && exists(c)).map(str::to_string).unwrap_or_else(|| dirname(&exe));
        return Ok((exe, line, cwd));
    }
    Err(if last.is_empty() { "Couldn't start the game.".into() } else { last })
}

/* ---------------------------------------------------------------- */
/* Start and stop                                                    */
/* ---------------------------------------------------------------- */

/// At start: downloads left from last time carry on, and while signed in the
/// library is fetched again now and then (with a newer Legendary weekly).
pub fn start(app: &AppHandle) {
    STOPPED.store(false, Ordering::SeqCst);
    load_jobs(app);
    // Resume any queued downloads right away instead of waiting for refresh_library.
    if account(app).is_some() {
        pump(app);
    }
    let gen = REFRESH_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(20)).await;
        loop {
            if REFRESH_GEN.load(Ordering::SeqCst) != gen || STOPPED.load(Ordering::SeqCst) {
                return;
            }
            // Don't spawn PyInstaller legendary.exe or a full library scan while gaming.
            if !crate::games::asleep(&app) && crate::launcher(&app).monitor.is_empty() && account(&app).is_some() {
                update_tool_if_due(&app).await;
                refresh_library(&app).await;
                pump(&app);
            }
            tokio::time::sleep(Duration::from_secs(REFRESH_EVERY)).await;
        }
    });
}

/// The launcher is closing: a download under way stops (it resumes next time).
pub fn stop() {
    STOPPED.store(true, Ordering::SeqCst);
    REFRESH_GEN.fetch_add(1, Ordering::SeqCst);
    let pids: Vec<u32> = ST.lock().unwrap().jobs.iter_mut().filter(|j| j.status == "running").filter_map(|j| {
        j.stopping = Some("pause");
        j.pid
    }).collect();
    for p in pids {
        kill_tree(p);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_progress() {
        let mut j = Job::default();
        parse(&mut j, "[cli] INFO: Install size: 1024.00 MiB");
        parse(&mut j, "[cli] INFO: Download size: 512.00 MiB (Compression savings: 50.0%)");
        parse(&mut j, "[DLManager] INFO: = Progress: 42.50% (425/1000), Running for 00:00:10, ETA: 00:01:05");
        parse(&mut j, "[DLManager] INFO:  + Download\t- 12.50 MiB/s (raw) / 25.00 MiB/s (decompressed)");
        assert_eq!(j.size, 1024.0 * MIB);
        assert_eq!(j.total, 512.0 * MIB);
        assert_eq!(j.pct, 42.5);
        assert_eq!(j.eta, Some(65.0));
        assert_eq!(j.speed, 12.5 * MIB);
    }

    #[test]
    fn finds_errors() {
        assert_eq!(last_error("[cli] INFO: x\n[cli] ERROR: Login failed! Cannot continue with download process.").as_deref(), Some("Login failed! Cannot continue with download process."));
        assert_eq!(last_error(" ! Failure: Not enough available disk space! 1.00 GiB < 2.00 GiB").as_deref(), Some("Not enough available disk space! 1.00 GiB < 2.00 GiB"));
        assert_eq!(last_error("[cli] INFO: fine"), None);
        assert_eq!(friendly("Not enough available disk space! 1.00 GiB < 2.00 GiB"), "Not enough space");
    }

    #[test]
    fn quotes_arguments() {
        assert_eq!(quote("-AUTH_TYPE=exchangecode"), "-AUTH_TYPE=exchangecode");
        assert_eq!(quote("-epicusername=Some One"), "\"-epicusername=Some One\"");
        assert_eq!(quote("\"already quoted\""), "\"already quoted\"");
    }
}
