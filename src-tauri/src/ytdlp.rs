//! yt-dlp, for game theme music from YouTube (port of main/ytdlp.js; optional:
//! setup's Extras page or Settings › Sound › Game Theme Music downloads it).
//! It lives in the data folder (tools\yt-dlp.exe), comes from its official
//! GitHub releases and is checked against the release's SHA2-256SUMS.

use crate::util::{now_ms, send};
use crate::{launcher, setting};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::AppHandle;

const RELEASE: &str = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest";
const UPDATE_EVERY: i64 = 2 * 24 * 60 * 60 * 1000; // YouTube changes often; so does yt-dlp
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub struct YtDlp {
    dir: PathBuf,
    exe: PathBuf,
    version: Mutex<Option<String>>,
    installing: AtomicBool,
    job: tokio::sync::Mutex<()>,
    progress: Mutex<f64>,
    error: Mutex<Option<String>>,
}

impl YtDlp {
    pub fn new(data_dir: &Path) -> Self {
        let dir = data_dir.join("tools");
        Self {
            exe: dir.join("yt-dlp.exe"),
            dir,
            version: Mutex::new(None),
            installing: AtomicBool::new(false),
            job: tokio::sync::Mutex::new(()),
            progress: Mutex::new(0.0),
            error: Mutex::new(None),
        }
    }

    pub fn installed(&self) -> bool {
        self.exe.exists()
    }
}

fn y(app: &AppHandle) -> &YtDlp {
    &launcher(app).inner().ytdlp
}

async fn read_version(exe: &Path) -> Option<String> {
    let out = tokio::time::timeout(Duration::from_secs(20), tokio::process::Command::new(exe).arg("--version").creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null()).output()).await.ok()?.ok()?;
    if !out.status.success() {
        return None;
    }
    let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!v.is_empty()).then_some(v)
}

pub async fn state(app: &AppHandle) -> Value {
    let me = y(app);
    if me.installed() && me.version.lock().unwrap().is_none() {
        let v = read_version(&me.exe).await;
        *me.version.lock().unwrap() = v;
    }
    json!({
        "installed": me.installed(),
        "version": *me.version.lock().unwrap(),
        "installing": me.installing.load(Ordering::SeqCst),
        "progress": *me.progress.lock().unwrap(),
        "error": *me.error.lock().unwrap(),
    })
}

fn emit(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let st = state(&app).await;
        send(&app, "ytdlp:state", st);
    });
}

fn github() -> reqwest::RequestBuilder {
    crate::metadata::client().get(RELEASE).header("User-Agent", "PS5GameLauncher").header("Accept", "application/vnd.github+json").timeout(Duration::from_secs(15))
}

/// Download (or replace) yt-dlp.exe from the latest release.
pub async fn install(app: &AppHandle) -> Result<(), String> {
    let me = y(app);
    if me.installing.swap(true, Ordering::SeqCst) {
        // One at a time: wait for the one under way.
        let _wait = me.job.lock().await;
        return match me.error.lock().unwrap().clone() {
            Some(e) => Err(e),
            None => Ok(()),
        };
    }
    let _job = me.job.lock().await;
    *me.error.lock().unwrap() = None;
    *me.progress.lock().unwrap() = 0.0;
    emit(app);
    let r: Result<(), String> = async {
        let timeout = |e: reqwest::Error| if e.is_timeout() || e.is_connect() { "GitHub can’t be reached. Check the internet connection.".to_string() } else { e.to_string() };
        let rel: Value = github().send().await.map_err(timeout)?.json().await.map_err(|e| e.to_string())?;
        let assets = rel["assets"].as_array().cloned().unwrap_or_default();
        let exe = assets.iter().find(|a| a["name"] == "yt-dlp.exe");
        let sums = assets.iter().find(|a| a["name"] == "SHA2-256SUMS");
        let (Some(exe), Some(sums)) = (exe, sums) else { return Err("The yt-dlp release has no Windows download.".into()) };
        let list = crate::metadata::client().get(sums["browser_download_url"].as_str().unwrap_or("")).timeout(Duration::from_secs(15)).send().await.map_err(timeout)?.text().await.map_err(|e| e.to_string())?;
        let re = regex::Regex::new(r"(?im)^([0-9a-f]{64})\s+\*?yt-dlp\.exe$").unwrap();
        let Some(want) = re.captures(&list).map(|c| c[1].to_lowercase()) else { return Err("The yt-dlp release has no checksum for its download.".into()) };
        tokio::fs::create_dir_all(&me.dir).await.map_err(|e| e.to_string())?;
        let tmp = PathBuf::from(format!("{}.download", me.exe.display()));
        let mut res = crate::metadata::client().get(exe["browser_download_url"].as_str().unwrap_or("")).timeout(Duration::from_secs(600)).send().await.map_err(timeout)?;
        if !res.status().is_success() {
            return Err(format!("The download failed ({}).", res.status().as_u16()));
        }
        let total = res.content_length().map(|n| n as f64).unwrap_or_else(|| crate::util::num(&exe["size"]));
        let mut hash = Sha256::new();
        let mut file = tokio::fs::File::create(&tmp).await.map_err(|e| e.to_string())?;
        let (mut done, mut shown) = (0f64, 0f64);
        while let Some(chunk) = res.chunk().await.map_err(timeout)? {
            hash.update(&chunk);
            tokio::io::AsyncWriteExt::write_all(&mut file, &chunk).await.map_err(|e| e.to_string())?;
            done += chunk.len() as f64;
            if total > 0.0 && done / total - shown >= 0.02 {
                shown = done / total;
                *me.progress.lock().unwrap() = shown;
                emit(app);
            }
        }
        tokio::io::AsyncWriteExt::flush(&mut file).await.map_err(|e| e.to_string())?;
        drop(file);
        let got: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
        if got != want {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err("The yt-dlp download doesn’t match its checksum. Try again.".into());
        }
        tokio::fs::rename(&tmp, &me.exe).await.map_err(|e| e.to_string())?;
        let v = read_version(&me.exe).await;
        *me.version.lock().unwrap() = v;
        launcher(app).settings.lock().unwrap().data["ytdlpChecked"] = json!(now_ms());
        crate::store::save_soon(&launcher(app).settings, 400);
        Ok(())
    }
    .await;
    if let Err(e) = &r {
        *me.error.lock().unwrap() = Some(e.clone());
    }
    *me.progress.lock().unwrap() = 0.0;
    me.installing.store(false, Ordering::SeqCst);
    emit(app);
    r
}

pub async fn remove(app: &AppHandle) {
    let me = y(app);
    let _ = tokio::fs::remove_file(&me.exe).await;
    let _ = tokio::fs::remove_dir_all(me.dir.join("cache")).await;
    *me.version.lock().unwrap() = None;
    emit(app);
}

/// Every couple of days (while theme music is on): a newer yt-dlp, quietly.
pub async fn update_if_due(app: &AppHandle) {
    let me = y(app);
    if setting(app, "themeMusic") != true {
        return;
    }
    let checked = crate::util::num(&setting(app, "ytdlpChecked")) as i64;
    if !me.installed() || me.installing.load(Ordering::SeqCst) || now_ms() - checked < UPDATE_EVERY {
        return;
    }
    launcher(app).settings.lock().unwrap().data["ytdlpChecked"] = json!(now_ms());
    crate::store::save_soon(&launcher(app).settings, 400);
    let Ok(res) = github().send().await else { return };
    let Ok(rel) = res.json::<Value>().await else { return };
    let have = match me.version.lock().unwrap().clone() {
        Some(v) => Some(v),
        None => None,
    };
    let have = match have {
        Some(v) => Some(v),
        None => read_version(&me.exe).await,
    };
    if let (Some(tag), Some(have)) = (rel["tag_name"].as_str(), have) {
        if tag != have {
            let _ = install(app).await;
        }
    }
}

/// A newer yt-dlp every couple of days, quietly (YouTube changes break old ones):
/// a minute after start, then every 6 hours.
pub fn start_updates(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(60)).await;
        loop {
            update_if_due(&app).await;
            tokio::time::sleep(Duration::from_secs(6 * 60 * 60)).await;
        }
    });
}

/// The JavaScript runtime yt-dlp uses for YouTube's challenges.
fn js_runtime_args() -> Vec<String> {
    crate::jsruntime::ytdlp_args()
}

/// Run yt-dlp; its output. `cancel`: set to stop it.
pub async fn run(app: &AppHandle, args: &[String], timeout_ms: u64, cancel: Option<std::sync::Arc<AtomicBool>>) -> Result<String, String> {
    run_progress(app,args,timeout_ms,cancel,None).await
}

pub async fn run_progress(app: &AppHandle, args: &[String], timeout_ms: u64, cancel: Option<std::sync::Arc<AtomicBool>>, progress: Option<&(dyn Fn(&str) + Send + Sync)>) -> Result<String,String> {
    let me = y(app);
    if !me.installed() {
        return Err("yt-dlp isn’t installed.".into());
    }
    let mut all: Vec<String> = vec!["--ignore-config".into(), "--no-warnings".into(), "--cache-dir".into(), me.dir.join("cache").to_string_lossy().into_owned()];
    all.extend(js_runtime_args());
    all.extend(args.iter().cloned());
    let mut cmd = tokio::process::Command::new(&me.exe);
    cmd.args(&all).creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    crate::jsruntime::ytdlp_env(app, &mut cmd);
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
    let stdout = child.stdout.take().ok_or("Missing stdout")?;
    let mut stderr = child.stderr.take().ok_or("Missing stderr")?;
    let wait = async {
        let read_stdout = async {
            let mut lines = BufReader::new(stdout).lines();
            let mut out = String::new();
            while let Some(line) = lines.next_line().await? {
                if let Some(cb) = progress { cb(&line); }
                if !line.starts_with("PS5GL_PROGRESS:") { out.push_str(&line); out.push('\n'); }
            }
            Ok::<_,std::io::Error>(out)
        };
        let read_stderr = async { let mut out=Vec::new(); stderr.read_to_end(&mut out).await?; Ok::<_,std::io::Error>(out) };
        let (status, stdout, stderr) = tokio::try_join!(child.wait(),read_stdout,read_stderr)?;
        Ok::<_,std::io::Error>(std::process::Output{status,stdout:stdout.into_bytes(),stderr})
    };
    tokio::pin!(wait);
    let deadline = tokio::time::sleep(Duration::from_millis(timeout_ms));
    tokio::pin!(deadline);
    let out = loop {
        tokio::select! {
            r = &mut wait => break r.map_err(|e| e.to_string())?,
            _ = &mut deadline => return Err("yt-dlp timed out.".into()),
            _ = tokio::time::sleep(Duration::from_millis(200)), if cancel.is_some() => {
                if cancel.as_ref().is_some_and(|c| c.load(Ordering::SeqCst)) {
                    return Err("Stopped.".into());
                }
            }
        }
    };
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
    }
    let err = String::from_utf8_lossy(&out.stderr);
    let last = err.trim().split('\n').next_back().unwrap_or("").trim().to_string();
    let msg = if last.is_empty() { format!("yt-dlp ended with code {}", out.status.code().map(|c| c.to_string()).unwrap_or("null".into())) } else { last };
    Err(msg.strip_prefix("ERROR:").map(|s| s.trim_start().to_string()).unwrap_or(msg))
}
