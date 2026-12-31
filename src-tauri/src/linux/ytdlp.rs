// SPDX-License-Identifier: AGPL-3.0-only
//! Use the distribution-managed program. Never update or delete it.
use crate::launcher;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tauri::AppHandle;
pub struct YtDlp {
    exe: PathBuf,
    dir: PathBuf,
}
impl YtDlp {
    pub fn new(data: &Path) -> Self {
        Self {
            exe: super::discovery::program("yt-dlp").unwrap_or_default(),
            dir: data.join("tools"),
        }
    }
    pub fn installed(&self) -> bool {
        super::discovery::executable(&self.exe)
    }
}
pub async fn state(app: &AppHandle) -> Value {
    let installed = launcher(app).ytdlp.installed();
    let version = if installed {
        run(app, &["--version".into()], 5000, None).await.ok().map(|s| s.trim().to_owned())
    } else {
        None
    };
    json!({"installed":installed,"version":version,"installing":false,"system":true})
}
pub async fn run(app: &AppHandle, args: &[String], timeout_ms: u64, cancel: Option<std::sync::Arc<AtomicBool>>) -> Result<String, String> {
    let me = &launcher(app).inner().ytdlp;
    if !me.installed() {
        return Err("yt-dlp isn’t installed.".into());
    }
    let mut all: Vec<String> = vec![
        "--ignore-config".into(),
        "--no-warnings".into(),
        "--cache-dir".into(),
        me.dir.join("cache").to_string_lossy().into_owned(),
    ];
    all.extend(args.iter().cloned());
    let mut cmd = tokio::process::Command::new(&me.exe);
    cmd.args(&all)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = cmd.spawn().map_err(|e| e.to_string())?;
    let wait = child.wait_with_output();
    tokio::pin!(wait);
    let deadline = tokio::time::sleep(Duration::from_millis(timeout_ms));
    tokio::pin!(deadline);
    let out = loop {
        tokio::select! {
            r = &mut wait => break r.map_err(|e| e.to_string())?,
            _ = &mut deadline => return Err(format!("yt-dlp ended with code {}", "null")),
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
    let msg = if last.is_empty() {
        format!(
            "yt-dlp ended with code {}",
            out.status.code().map(|c| c.to_string()).unwrap_or("null".into())
        )
    } else {
        last
    };
    Err(msg.strip_prefix("ERROR:").map(|s| s.trim_start().to_string()).unwrap_or(msg))
}
