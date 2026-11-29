//! Launcher updates from the GitHub Releases page (port of main/updater.js;
//! Settings › System › Software Update). The newest published release
//! (pre-releases too, no drafts) is compared with this version; its
//! "…Setup….exe" is downloaded, checked against the SHA-512 in the release's
//! latest.yml, and run silently once the launcher has closed:
//!   Setup.exe /S --updated --force-run
//! A copy that wasn't installed with the setup only learns of the update and
//! opens the download page.

use crate::util::{now_ms, send};
use crate::{launcher, setting};
use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha512};
use std::{path::PathBuf, sync::Mutex, time::Duration};
use tauri::AppHandle;

const REPO: &str = "arisqz/PS5-GameLauncher";
const AUTO_EVERY: u64 = 6 * 60 * 60 * 1000;

fn releases_url() -> String {
    format!("https://api.github.com/repos/{REPO}/releases?per_page=10")
}
fn page() -> String {
    format!("https://github.com/{REPO}/releases/latest")
}

/// "v1.2.0-beta" -> (1, 2, 0, "beta"); None when it isn't a version.
fn parse_version(v: &str) -> Option<(u64, u64, u64, String)> {
    let re = regex::Regex::new(r"^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$").unwrap();
    let c = re.captures(v.trim())?;
    Some((c[1].parse().ok()?, c[2].parse().ok()?, c.get(3).map(|m| m.as_str().parse().unwrap_or(0)).unwrap_or(0), c.get(4).map(|m| m.as_str().to_string()).unwrap_or_default()))
}

/// Semver order: 1.1.0 > 1.1.0-beta > 1.0.0.
pub fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering::*;
    let (Some(x), Some(y)) = (parse_version(a), parse_version(b)) else { return Equal };
    let o = (x.0, x.1, x.2).cmp(&(y.0, y.1, y.2));
    if o != Equal {
        return o;
    }
    match (x.3.is_empty(), y.3.is_empty()) {
        (true, true) => Equal,
        (true, false) => Greater,
        (false, true) => Less,
        _ => crate::files::natural_cmp(&x.3, &y.3),
    }
}

/// Markdown of the release notes as plain lines for the UI.
fn plain_notes(md: &str) -> String {
    let s = md.replace('\r', "");
    let s = regex::Regex::new(r"(?m)^#+\s*").unwrap().replace_all(&s, "");
    let s = regex::Regex::new(r"\*\*|__|`").unwrap().replace_all(&s, "");
    let s = regex::Regex::new(r"\[([^\]]+)\]\([^)]+\)").unwrap().replace_all(&s, "$1");
    let s = regex::Regex::new(r"(?m)^\s*[-*]\s+").unwrap().replace_all(&s, "• ");
    s.trim().to_string()
}

pub struct Updater {
    state: Mutex<Value>,
    file: Mutex<Option<PathBuf>>,
    busy: tokio::sync::Mutex<()>,
    timer: std::sync::atomic::AtomicU64,
}

impl Default for Updater {
    fn default() -> Self {
        Self {
            state: Mutex::new(json!({
                "current": env!("CARGO_PKG_VERSION"),
                "installable": installable(),
                "status": "idle", // idle | checking | none | available | downloading | ready | installing | error
                "latest": null,
                "progress": 0,
                "checked": 0,
                "error": null,
            })),
            file: Mutex::new(None),
            busy: tokio::sync::Mutex::new(()),
            timer: std::sync::atomic::AtomicU64::new(0),
        }
    }
}

/// Installed with the setup (it left its uninstaller next to the launcher), not a loose copy.
fn installable() -> bool {
    if cfg!(debug_assertions) {
        return false;
    }
    let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.to_path_buf())) else { return false };
    std::fs::read_dir(dir).map(|rd| rd.flatten().any(|e| e.file_name().to_string_lossy().to_lowercase().starts_with("uninstall") && e.file_name().to_string_lossy().to_lowercase().ends_with(".exe"))).unwrap_or(false)
}

fn up(app: &AppHandle) -> &Updater {
    &launcher(app).inner().updater
}

pub fn public_state(app: &AppHandle) -> Value {
    up(app).state.lock().unwrap().clone()
}

fn set(app: &AppHandle, patch: Value) {
    {
        let mut st = up(app).state.lock().unwrap();
        if let (Value::Object(s), Value::Object(p)) = (&mut *st, patch) {
            for (k, v) in p {
                s.insert(k, v);
            }
        }
    }
    send(app, "update:state", public_state(app));
}

/// Check at startup and every few hours when Settings › System › Check Automatically is on.
pub fn start(app: &AppHandle) {
    let gen = up(app).timer.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(15000)).await;
        loop {
            if up(&app).timer.load(std::sync::atomic::Ordering::SeqCst) != gen {
                return;
            }
            let status = public_state(&app)["status"].as_str().unwrap_or("").to_string();
            if setting(&app, "autoUpdateCheck") != false && status != "downloading" && status != "ready" {
                let before = public_state(&app)["latest"]["version"].clone();
                check(&app).await;
                let st = public_state(&app);
                if st["status"] == "available" && st["latest"]["version"] != before {
                    send(&app, "notify", json!({ "title": "Update available", "body": format!("PS5 Game Launcher {}", crate::util::js_str(&st["latest"]["version"])), "icon": "download", "kind": "system" }));
                }
            }
            tokio::time::sleep(Duration::from_millis(AUTO_EVERY)).await;
        }
    });
}

async fn fetch_json(url: &str) -> Result<Value, String> {
    let res = crate::metadata::client()
        .get(url)
        .header("User-Agent", "PS5GameLauncher")
        .header("Accept", "application/vnd.github+json")
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| "GitHub can’t be reached. Check the internet connection.".to_string())?;
    match res.status().as_u16() {
        403 | 429 => return Err("GitHub asked to wait a moment. Try again later.".into()),
        s if !(200..300).contains(&s) => return Err(format!("GitHub answered {s}.")),
        _ => {}
    }
    res.json().await.map_err(|e| e.to_string())
}

/// Is there a newer release than this version?
pub async fn check(app: &AppHandle) -> Value {
    let Ok(_one) = up(app).busy.try_lock() else {
        let _wait = up(app).busy.lock().await;
        return public_state(app);
    };
    set(app, json!({ "status": "checking", "error": null }));
    match fetch_json(&releases_url()).await {
        Ok(list) => {
            let mut releases: Vec<Value> = list.as_array().cloned().unwrap_or_default().into_iter().filter(|r| r["draft"] != true && parse_version(r["tag_name"].as_str().unwrap_or("")).is_some()).collect();
            releases.sort_by(|a, b| compare_versions(b["tag_name"].as_str().unwrap_or(""), a["tag_name"].as_str().unwrap_or("")));
            let current = public_state(app)["current"].as_str().unwrap_or("").to_string();
            match releases.first().filter(|r| compare_versions(r["tag_name"].as_str().unwrap_or(""), &current) == std::cmp::Ordering::Greater) {
                None => set(app, json!({ "status": "none", "latest": null, "checked": now_ms() })),
                Some(r) => {
                    let assets = r["assets"].as_array().cloned().unwrap_or_default();
                    let re = regex::Regex::new(r"(?i)setup.*\.exe$").unwrap();
                    let asset = assets.iter().find(|a| re.is_match(a["name"].as_str().unwrap_or("")));
                    let yml = assets.iter().find(|a| a["name"].as_str().is_some_and(|n| n.eq_ignore_ascii_case("latest.yml")));
                    let tag = r["tag_name"].as_str().unwrap_or("");
                    set(
                        app,
                        json!({
                            "status": "available",
                            "checked": now_ms(),
                            "latest": {
                                "version": tag.strip_prefix('v').unwrap_or(tag),
                                "tag": tag,
                                "name": r["name"].as_str().filter(|n| !n.is_empty()).unwrap_or(tag),
                                "notes": plain_notes(r["body"].as_str().unwrap_or("")),
                                "url": r["html_url"].as_str().map(str::to_string).unwrap_or_else(page),
                                "published": r["published_at"],
                                "size": asset.map(|a| a["size"].clone()).unwrap_or(json!(0)),
                                "asset": asset.map(|a| json!({ "name": a["name"], "url": a["browser_download_url"], "size": a["size"] })),
                                "yml": yml.map(|y| y["browser_download_url"].clone()),
                            },
                        }),
                    );
                }
            }
        }
        Err(e) => set(app, json!({ "status": "error", "error": e })),
    }
    public_state(app)
}

/// The SHA-512 (base64) latest.yml gives for the setup, if the release has it.
async fn expected_hash(l: &Value) -> Option<String> {
    let url = l["yml"].as_str()?;
    let res = crate::metadata::client().get(url).timeout(Duration::from_secs(15)).send().await.ok()?;
    if !res.status().is_success() {
        return None;
    }
    let text = res.text().await.ok()?;
    let name = regex::escape(l["asset"]["name"].as_str().unwrap_or(""));
    // The entry under files: whose url is this setup, else the top-level sha512.
    let entry = regex::Regex::new(&format!(r"url:\s*{name}\s*\n\s*sha512:\s*(\S+)")).ok()?.captures(&text).map(|c| c[1].to_string());
    entry.or_else(|| regex::Regex::new(r"(?m)^sha512:\s*(\S+)").unwrap().captures(&text).map(|c| c[1].to_string()))
}

/// Download the setup (with progress) and check it.
pub async fn download(app: &AppHandle) -> Result<Value, String> {
    let st = public_state(app);
    let l = st["latest"].clone();
    if l.is_null() {
        return Err("Check for updates first.".into());
    }
    if st["installable"] != true || l["asset"].is_null() {
        crate::winapi::open_external(l["url"].as_str().map(str::to_string).unwrap_or_else(page).as_str());
        return Ok(public_state(app));
    }
    if st["status"] == "downloading" || st["status"] == "ready" {
        return Ok(public_state(app));
    }
    let dir = std::env::temp_dir().join("PS5GameLauncher-update");
    let file = dir.join(l["asset"]["name"].as_str().unwrap_or("setup.exe"));
    set(app, json!({ "status": "downloading", "progress": 0, "error": null }));
    let r: Result<bool, String> = async {
        tokio::fs::create_dir_all(&dir).await.map_err(|e| e.to_string())?;
        let mut res = crate::metadata::client().get(l["asset"]["url"].as_str().unwrap_or("")).send().await.map_err(|e| e.to_string())?;
        if !res.status().is_success() {
            return Err(format!("The download failed ({}).", res.status().as_u16()));
        }
        let total = res.content_length().map(|n| n as f64).unwrap_or_else(|| crate::util::num(&l["asset"]["size"]));
        let mut hash = Sha512::new();
        let mut out = tokio::fs::File::create(&file).await.map_err(|e| e.to_string())?;
        let (mut done, mut shown) = (0f64, 0f64);
        while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
            hash.update(&chunk);
            tokio::io::AsyncWriteExt::write_all(&mut out, &chunk).await.map_err(|e| e.to_string())?;
            done += chunk.len() as f64;
            let p = if total > 0.0 { done / total } else { 0.0 };
            if p - shown >= 0.01 {
                shown = p;
                set(app, json!({ "progress": p }));
            }
        }
        tokio::io::AsyncWriteExt::flush(&mut out).await.map_err(|e| e.to_string())?;
        drop(out);
        let want = expected_hash(&l).await;
        if let Some(w) = &want {
            if base64::engine::general_purpose::STANDARD.encode(hash.finalize()) != *w {
                let _ = tokio::fs::remove_file(&file).await;
                return Err("The download doesn’t match the release (its checksum differs). Try again.".into());
            }
        }
        Ok(want.is_some())
    }
    .await;
    match r {
        Ok(verified) => {
            *up(app).file.lock().unwrap() = Some(file);
            set(app, json!({ "status": "ready", "progress": 1, "verified": verified }));
        }
        Err(e) => set(app, json!({ "status": "error", "error": e })),
    }
    Ok(public_state(app))
}

/// Close the launcher and install: a hidden PowerShell waits for the launcher
/// and its helper to exit (the helper's files are being replaced), then runs
/// the setup silently, which starts the new launcher at the end.
pub fn install(app: &AppHandle) -> Result<Value, String> {
    let file = up(app).file.lock().unwrap().clone().filter(|f| f.exists());
    let Some(file) = file.filter(|_| public_state(app)["status"] == "ready") else { return Err("Download the update first.".into()) };
    set(app, json!({ "status": "installing" }));
    let q = |s: &str| format!("'{}'", s.replace('\'', "''"));
    let script = [
        format!("Wait-Process -Id {} -Timeout 60 -ErrorAction SilentlyContinue", std::process::id()),
        "Wait-Process -Name syshelper -Timeout 15 -ErrorAction SilentlyContinue".into(),
        "Start-Sleep -Milliseconds 500".into(),
        format!("Start-Process -FilePath {} -ArgumentList '/S','--updated','--force-run'", q(&file.to_string_lossy())),
    ]
    .join("; ");
    let ps = PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into())).join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    use std::os::windows::process::CommandExt;
    std::process::Command::new(ps)
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &script])
        .creation_flags(0x0000_0008 | 0x0000_0200 | 0x0800_0000)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        crate::games::quit(&app);
    });
    Ok(json!(true))
}
