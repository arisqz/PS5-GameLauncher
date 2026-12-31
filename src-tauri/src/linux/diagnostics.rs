// SPDX-License-Identifier: AGPL-3.0-only
//! Linux diagnostics are written only on explicit export. Use a typed allowlist:
//! renderer state can contain credentials, input sequences, file paths and URLs.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

// Only called on explicit export. Include WebKit subprocesses, never a game,
// desktop application or other helper that happens to be our child.
fn webkit_child(name: &str) -> bool {
    matches!(
        name.trim_end(),
        "WebKitWebProces" | "WebKitNetworkPr" | "WebKitGPUProces" | "bwrap" | "xdg-dbus-proxy"
    )
}

fn process_tree() -> Vec<u32> {
    let mut ids = vec![std::process::id()];
    let mut i = 0;
    while i < ids.len() {
        let tasks = fs::read_dir(format!("/proc/{}/task", ids[i]));
        i += 1;
        for task in tasks.into_iter().flatten().flatten() {
            let Ok(children) = fs::read_to_string(task.path().join("children")) else {
                continue;
            };
            for pid in children
                .split_whitespace()
                .filter_map(|s| s.parse::<u32>().ok())
            {
                if !ids.contains(&pid)
                    && fs::read_to_string(format!("/proc/{pid}/comm"))
                        .is_ok_and(|s| webkit_child(&s))
                {
                    ids.push(pid);
                }
            }
        }
    }
    ids
}

fn ticks(stat: &str) -> Option<(u64, u64)> {
    // comm can contain spaces and parentheses. Fields 14, 15 and 22.
    let mut fields = stat.rsplit_once(") ")?.1.split_whitespace();
    let user = fields.nth(11)?.parse::<u64>().ok()?;
    let system = fields.next()?.parse::<u64>().ok()?;
    Some((fields.nth(6)?.parse().ok()?, user.checked_add(system)?))
}

fn memory_kib(rollup: &str) -> Option<(u64, u64)> {
    let kib = |key| {
        rollup
            .lines()
            .find_map(|line| line.strip_prefix(key))?
            .split_whitespace()
            .next()?
            .parse()
            .ok()
    };
    Some((kib("Pss:")?, kib("Rss:")?))
}

fn resources() -> Value {
    let ids = process_tree();
    let read = |pid| ticks(&fs::read_to_string(format!("/proc/{pid}/stat")).ok()?);
    let start = Instant::now();
    let before: Vec<_> = ids.iter().map(&read).collect();
    std::thread::sleep(Duration::from_millis(250));
    let mut total = 0;
    let mut measured = 0;
    let mut pss = 0;
    let mut rss = 0;
    let mut readable = 0;
    for (pid, old) in ids.iter().zip(before) {
        if let (Some((birth, a)), Some((still, b))) = (old, read(pid)) {
            if birth == still && b >= a {
                total += b - a;
                measured += 1;
            }
        }
    }
    let elapsed = start.elapsed();
    let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
    let cpu = (hz > 0 && measured > 0)
        .then(|| (total as f64 * 1000. / hz as f64 / elapsed.as_secs_f64()).round() / 10.);
    for pid in &ids {
        if let Some((p, r)) = fs::read_to_string(format!("/proc/{pid}/smaps_rollup"))
            .ok()
            .and_then(|s| memory_kib(&s))
        {
            pss += p;
            rss += r;
            readable += 1;
        }
    }
    json!({"processes":ids.len(), "cpuProcesses":measured, "memoryProcesses":readable,
        "intervalMs":elapsed.as_millis(), "cpuPercent":cpu,
        "pssKiB":(readable > 0).then_some(pss), "rssKiB":(readable > 0).then_some(rss)})
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum View {
    Boot, Home, Library, Settings, QuickMenu, Setup, Dialog,
    #[serde(other)]
    Other,
}
#[derive(Deserialize, Serialize)]
struct Tick {
    view: Option<View>,
    t: f64,
    fps: u32,
    worst: f64,
    p99: f64,
    late: u32,
    anims: u32,
    focused: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Failure {
    AudioInitFailure,
    AudioLoadFailure,
    AudioPlayFailure,
    Javascript,
    Promise,
    Resource,
    #[serde(rename = "webglcontextlost")]
    ContextLost,
    #[serde(other)]
    Other,
}

#[derive(Deserialize, Serialize)]
struct Sample {
    frames: Vec<(f64, f64)>,
    ticks: Vec<Tick>,
    errors: Vec<Failure>,
    gamepads: u32,
    width: u32,
    height: u32,
    dpr: f64,
}

fn sample(value: Value) -> Result<Sample, String> {
    for (key, max) in [("frames", 32768), ("ticks", 32), ("errors", 1024)] {
        if !value[key].as_array().is_some_and(|a| a.len() <= max) {
            return Err("Invalid diagnostic sample size.".into());
        }
    }
    serde_json::from_value(value).map_err(|_| "Invalid diagnostic sample.".into())
}

fn desktop() -> &'static str {
    let name = std::env::var("XDG_CURRENT_DESKTOP")
        .unwrap_or_default()
        .to_ascii_lowercase();
    name.split(':')
        .find_map(|part| match part {
            "kde" => Some("KDE"),
            "hyprland" => Some("Hyprland"),
            "gnome" => Some("GNOME"),
            "xfce" => Some("Xfce"),
            "gamescope" => Some("Gamescope"),
            _ => None,
        })
        .unwrap_or("other")
}

fn write_report(dir: &Path, report: &Value) -> Result<Value, String> {
    let bytes = serde_json::to_vec(report).map_err(|e| e.to_string())?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let path = dir.join(format!("linux-{time}.json"));
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&path)
        .map_err(|e| e.to_string())?;
    file.write_all(&bytes).map_err(|e| e.to_string())?;
    Ok(json!({"file": path, "directory": dir}))
}

pub async fn export(app: tauri::AppHandle, input: Value) -> Result<Value, String> {
    let sample = sample(input)?;
    let launcher = crate::launcher(&app);
    let prefs = {
        let store = launcher.settings.lock().unwrap();
        let s = &store.data;
        if s["debugMode"] != true {
            return Err("Enable Debug Mode before saving a report.".into());
        }
        json!({"ambient":s["ambient"] == true, "uiSounds":s["uiSounds"] == true,
            "reduceMotion":s["reduceMotion"] == true, "hud":s["debugHud"] == true})
    };
    let session = if std::env::var_os("WAYLAND_DISPLAY").is_some() {
        "wayland"
    } else if std::env::var_os("DISPLAY").is_some() {
        "x11"
    } else {
        "unknown"
    };
    let features = super::system::capabilities();
    let stats = tauri::async_runtime::spawn_blocking(resources);
    let audio = if features["audio"] == true {
        match tokio::time::timeout(
            Duration::from_secs(1),
            super::system::dispatch("sys:volume", &[]),
        )
        .await
        {
            Ok(Ok(v)) => {
                json!({"status":"ok", "volume":v["volume"].as_f64(), "muted":v["muted"].as_bool()})
            }
            Ok(Err(_)) => json!({"status":"unavailable"}),
            Err(_) => json!({"status":"timeout"}),
        }
    } else {
        json!({"status":"missingTool"})
    };
    let stats = stats.await.map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let launcher = crate::launcher(&app);
        if launcher.settings.lock().unwrap().data["debugMode"] != true {
            return Err("Debug Mode was disabled.".into());
        }
        let report = json!({
            "schema": 1, "platform": "linux", "version": app.package_info().version.to_string(),
            "webkit": if cfg!(feature="linux-electron") { None } else { tauri::webview_version().ok() },
            "resourceScope": if cfg!(feature="linux-electron") { "rust-backend-only" } else { "launcher-and-webkit" },
            "desktop": desktop(), "session": session,
            "features": features, "settings": prefs, "resources":stats, "audio":audio,
            "displayCadenceRequested": super::DISPLAY_CADENCE.get(),
            "missingAudioPlugins": super::system::PLAYBACK.get(),
            "readablePads": super::controller::info().as_array().map(Vec::len),
            "renderer": sample
        });
        write_report(&launcher.dirs.data.join("debug"), &report)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn process_samples_exclude_games_and_do_not_confuse_shared_pages_with_rss() {
        assert!(webkit_child("WebKitWebProces\n"));
        assert!(webkit_child("WebKitNetworkPr"));
        assert!(!webkit_child("game"));
        assert_eq!(
            ticks("42 (name ) test) S 4 5 6 7 8 9 10 11 12 13 40 2 16 17 18 19 20 21 777"),
            Some((777, 42))
        );
        assert_eq!(ticks("42 (missing) S"), None);
        assert_eq!(
            memory_kib("Rss: 100 kB\nPss: 68 kB\nPss_Anon: 41 kB"),
            Some((68, 100))
        );
        assert_eq!(memory_kib("Rss: 42 kB"), None);
    }

    #[test]
    fn report_filters_private_fields_and_limits_size() {
        let mut input = json!({"frames":[[1,16.7]], "ticks":[{"t":1,"fps":60,"worst":19,"p99":17,
            "late":0,"anims":2,"focused":true,"screen":"private"}], "errors":["audioInitFailure","private"],
            "gamepads":1,"width":1280,"height":720,"dpr":1,"events":["private"],"passcode":"private"});
        let filtered = serde_json::to_value(sample(input.clone()).unwrap()).unwrap();
        assert!(!filtered.to_string().contains("private"));
        assert_eq!(filtered["errors"], json!(["audioInitFailure", "other"]));
        input["ticks"] = json!(vec![filtered["ticks"][0].clone(); 33]);
        assert!(sample(input).is_err());
    }

    #[test]
    fn saved_report_is_private_and_readable() {
        let dir = std::env::temp_dir().join(format!(
            "ps5gl-report-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let report = json!({"frames":[[1,12]]});
        let result = write_report(&dir, &report).unwrap();
        let path = Path::new(result["file"].as_str().unwrap());
        assert_eq!(path.parent(), Some(dir.as_path()));
        assert_eq!(
            fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(path).unwrap()).unwrap(),
            report
        );
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
