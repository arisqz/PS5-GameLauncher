//! Launcher updates from the GitHub Releases page (port of main/updater.js;
//! Settings › System › Software Update). The newest published release
//! (pre-releases too, no drafts) is compared with this version.
//! - Installed with the setup: its "…Setup….exe" is downloaded, checked
//!   against the SHA-512 in the release's latest.yml, and run silently once
//!   the launcher has closed: Setup.exe /S --updated --force-run.
//! - Portable (run from the zip): the release's "…-win-x64.zip" is
//!   downloaded, checked the same way and unpacked; once the launcher has
//!   closed, the new files are copied over its folder and it starts again.
//!   (The data lives in %APPDATA%, not in that folder.)
//! Without a matching file in the release, it only opens the download page.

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
    // Testing (--remote-debug): a stand-in for GitHub's list.
    if std::env::args().any(|x| x == "--remote-debug") {
        if let Ok(u) = std::env::var("PS5GL_UPDATE_URL") {
            return u;
        }
    }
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
                "installable": kind() != Kind::None,
                "kind": match kind() { Kind::Setup => "setup", Kind::Portable => "portable", Kind::None => "none" },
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

#[derive(PartialEq, Clone, Copy)]
enum Kind {
    /// Installed with the setup (it left its uninstaller next to the launcher).
    Setup,
    /// A copy from the zip, in a folder it can write to.
    Portable,
    /// A development build, or a folder it can't change.
    None,
}

fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.to_path_buf()))
}

fn kind() -> Kind {
    static KIND: std::sync::OnceLock<Kind> = std::sync::OnceLock::new();
    *KIND.get_or_init(find_kind)
}

pub fn installation() -> &'static str {
    match kind() {
        Kind::Setup => "setup",
        Kind::Portable => "portable",
        Kind::None if cfg!(debug_assertions) => "development",
        Kind::None => "unknown or read-only",
    }
}

fn find_kind() -> Kind {
    if cfg!(debug_assertions) {
        return Kind::None;
    }
    let Some(dir) = exe_dir() else { return Kind::None };
    let setup = std::fs::read_dir(&dir).map(|rd| rd.flatten().any(|e| e.file_name().to_string_lossy().to_lowercase().starts_with("uninstall") && e.file_name().to_string_lossy().to_lowercase().ends_with(".exe"))).unwrap_or(false);
    if setup {
        return Kind::Setup;
    }
    // Can the new files go there? (Not in Program Files without rights, say.)
    let probe = dir.join(".update-check");
    let writable = std::fs::write(&probe, b"").is_ok();
    let _ = std::fs::remove_file(&probe);
    if writable {
        Kind::Portable
    } else {
        Kind::None
    }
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
                    send(&app, "notify", json!({ "title": "Update available", "body": format!("PS5 Game Launcher {}", crate::util::js_str(&st["latest"]["version"])), "icon": "download", "kind": "system", "template": "A" }));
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
                    // The setup for an installed copy, the zip for a portable one.
                    let re = regex::Regex::new(if kind() == Kind::Portable { r"(?i)win.*\.zip$" } else { r"(?i)setup.*\.exe$" }).unwrap();
                    let asset = assets.iter().find(|a| re.is_match(a["name"].as_str().unwrap_or("")));
                    let yml = assets.iter().find(|a| a["name"].as_str().is_some_and(|n| n.eq_ignore_ascii_case("latest.yml")));
                    let tag = r["tag_name"].as_str().unwrap_or("");
                    set(
                        app,
                        json!({
                            "status": "available",
                            "checked": now_ms(),
                            "installable": kind() != Kind::None && asset.is_some(),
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
    let raw = l["asset"]["name"].as_str().unwrap_or("");
    let name = regex::escape(raw);
    // The entry under files: whose url is this file, else (for the setup) the
    // top-level sha512 (electron-builder's own latest.yml lists only the setup).
    let entry = regex::Regex::new(&format!(r"url:\s*{name}\s*\n\s*sha512:\s*(\S+)")).ok()?.captures(&text).map(|c| c[1].to_string());
    if entry.is_some() || raw.to_lowercase().ends_with(".zip") {
        return entry;
    }
    regex::Regex::new(r"(?m)^sha512:\s*(\S+)").unwrap().captures(&text).map(|c| c[1].to_string())
}

/// Unpack the portable zip next to it (Windows' tar, else PowerShell).
async fn unpack(zip: &std::path::Path, to: &std::path::Path) -> Result<(), String> {
    let _ = tokio::fs::remove_dir_all(to).await;
    tokio::fs::create_dir_all(to).await.map_err(|e| e.to_string())?;
    let windir = PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into()));
    let tar = windir.join("System32").join("tar.exe");
    let ok = if tar.exists() {
        tokio::process::Command::new(tar).arg("-xf").arg(zip).arg("-C").arg(to).creation_flags(0x0800_0000).status().await.is_ok_and(|s| s.success())
    } else {
        let q = |p: &std::path::Path| format!("'{}'", p.to_string_lossy().replace('\'', "''"));
        tokio::process::Command::new(windir.join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe"))
            .args(["-NoProfile", "-NonInteractive", "-Command", &format!("Expand-Archive -LiteralPath {} -DestinationPath {} -Force", q(zip), q(to))])
            .creation_flags(0x0800_0000)
            .status()
            .await
            .is_ok_and(|s| s.success())
    };
    if !ok || !to.join(EXE).exists() {
        return Err("The update couldn’t be unpacked. Try again.".into());
    }
    Ok(())
}

/// The launcher's file name in the zip.
const EXE: &str = "PS5 Game Launcher.exe";

/// Download the setup (with progress) and check it.
pub async fn download(app: &AppHandle) -> Result<Value, String> {
    let _guard = match up(app).busy.try_lock() {
        Ok(g) => g,
        Err(_) => return Ok(public_state(app)),
    };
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
    let raw_name = l["asset"]["name"].as_str().unwrap_or("setup.exe");
    let safe_name = crate::util::basename(raw_name);
    let file = dir.join(if safe_name.is_empty() { "setup.exe" } else { &safe_name });
    set(app, json!({ "status": "downloading", "progress": 0, "error": null }));
    let r: Result<bool, String> = async {
        tokio::fs::create_dir_all(&dir).await.map_err(|e| e.to_string())?;
        let mut res = crate::metadata::client().get(l["asset"]["url"].as_str().unwrap_or("")).timeout(Duration::from_secs(600)).send().await.map_err(|e| e.to_string())?;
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
            // Portable: unpacked now, so installing is only the copy.
            let ready = if kind() == Kind::Portable {
                let to = dir.join("portable");
                match unpack(&file, &to).await {
                    Ok(()) => {
                        let _ = tokio::fs::remove_file(&file).await;
                        Ok(to)
                    }
                    Err(e) => Err(e),
                }
            } else {
                Ok(file)
            };
            match ready {
                Ok(path) => {
                    *up(app).file.lock().unwrap() = Some(path);
                    set(app, json!({ "status": "ready", "progress": 1, "verified": verified }));
                }
                Err(e) => set(app, json!({ "status": "error", "error": e })),
            }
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
    let mut script = vec![
        format!("Wait-Process -Id {} -Timeout 60 -ErrorAction SilentlyContinue", std::process::id()),
        "Wait-Process -Name syshelper -Timeout 15 -ErrorAction SilentlyContinue".into(),
        "Start-Sleep -Milliseconds 500".into(),
    ];
    if kind() == Kind::Portable {
        // The new files over this folder (robocopy retries a file that is
        // still in use for a moment), the old layout's loose files out, and
        // the new launcher started.
        let dir = exe_dir().ok_or("The launcher's folder isn't known.")?;
        let d = dir.to_string_lossy().to_string();
        script.push(format!("robocopy {} {} /E /R:20 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null", q(&file.to_string_lossy()), q(&d)));
        script.push(format!("Remove-Item -LiteralPath {}, {}, {} -ErrorAction SilentlyContinue", q(&dir.join("libVIIPER-licenses.txt").to_string_lossy()), q(&dir.join("Concentus-license.txt").to_string_lossy()), q(&dir.join("icon.ico").to_string_lossy())));
        // Started as it was (e.g. with --user-data-dir). Start-Process doesn't
        // quote arguments itself.
        let args: Vec<String> = std::env::args().skip(1).map(|a| q(&if a.contains(' ') { format!("\"{a}\"") } else { a })).collect();
        let with = if args.is_empty() { String::new() } else { format!(" -ArgumentList {}", args.join(",")) };
        script.push(format!("Start-Process -FilePath {} -WorkingDirectory {}{with}", q(&dir.join(EXE).to_string_lossy()), q(&d)));
    } else {
        script.push(format!("Start-Process -FilePath {} -ArgumentList '/S','--updated','--force-run'", q(&file.to_string_lossy())));
    }
    // As a script file next to the download, with a log of its run
    // (install.log there) for when an update doesn't come through.
    let work = std::env::temp_dir().join("PS5GameLauncher-update");
    let ps1 = work.join("install.ps1");
    let log = work.join("install.log");
    let body = format!("Start-Transcript -Path {} -Force | Out-Null\r\n{}\r\nStop-Transcript | Out-Null\r\n", q(&log.to_string_lossy()), script.join("\r\n"));
    // (UTF-8 with a BOM, so Windows PowerShell reads non-English folder names right.)
    std::fs::write(&ps1, [b"\xEF\xBB\xBF".as_slice(), body.as_bytes()].concat()).map_err(|e| e.to_string())?;
    let ps = PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into())).join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    // A hidden console of its own (CREATE_NO_WINDOW), its own process group,
    // and out of any job the launcher is in (it must outlive the launcher).
    // Not DETACHED_PROCESS: PowerShell started without a console exited
    // without running a line on Windows 11 26200 (main/updater.js did that).
    use std::os::windows::process::CommandExt;
    const NO_WINDOW: u32 = 0x0800_0000;
    const NEW_GROUP: u32 = 0x0000_0200;
    const BREAKAWAY: u32 = 0x0100_0000;
    let start = |flags: u32| {
        std::process::Command::new(&ps)
            .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File"])
            .arg(&ps1)
            .creation_flags(flags)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
    };
    // (A job that doesn't allow breaking away refuses the first.)
    start(NO_WINDOW | NEW_GROUP | BREAKAWAY).or_else(|_| start(NO_WINDOW | NEW_GROUP)).map_err(|e| e.to_string())?;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        crate::games::quit(&app);
    });
    Ok(json!(true))
}
