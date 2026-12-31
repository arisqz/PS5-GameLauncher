// SPDX-License-Identifier: AGPL-3.0-only
//! Desktop tools run as the logged-in user. No shell, sudo or permission changes.
use super::discovery::{config, program};
use serde_json::{json, Value};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::AsyncWriteExt,
    process::{Child, Command},
    sync::Mutex,
};
pub type Answer = Result<Value, String>;
pub fn has(bin: &str) -> bool {
    program(bin).is_some()
}
pub async fn input(bin: &str, args: &[&str], secret: Option<&str>, secs: u64) -> Result<String, String> {
    let mut child = Command::new(bin)
        .env("LC_ALL", "C")
        .env("NO_COLOR", "1")
        .args(args)
        .stdin(if secret.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| format!("{bin} is unavailable."))?;
    if let Some(s) = secret {
        if s.len() > 256 || s.contains(['\n', '\r', '\0']) {
            return Err("Invalid Wi-Fi password.".into());
        }
        let mut pipe = child.stdin.take().unwrap();
        pipe.write_all(format!("{s}\n").as_bytes())
            .await
            .map_err(|_| "Could not supply Wi-Fi password.")?;
    }
    let result = tokio::time::timeout(Duration::from_secs(secs), child.wait_with_output())
        .await
        .map_err(|_| format!("{bin} timed out."))?
        .map_err(|e| e.to_string())?;
    if !result.status.success() {
        if secret.is_some() {
            return Err("Could not connect. Check the Wi-Fi password and signal.".into());
        }
        let err = String::from_utf8_lossy(&result.stderr);
        return Err(if err.trim().is_empty() {
            format!("{bin} could not complete this action.")
        } else {
            err.trim().chars().take(240).collect()
        });
    }
    Ok(String::from_utf8_lossy(&result.stdout).trim().to_string())
}
pub async fn run(bin: &str, args: &[&str]) -> Result<String, String> {
    input(bin, args, None, 8).await
}
// Volume control can work even if WebKit cannot decode or output any audio.
// One registry listing per launch, outside the startup critical path.
pub(super) static PLAYBACK: tokio::sync::OnceCell<Value> = tokio::sync::OnceCell::const_new();

fn playback_plugins(registry: &str) -> Value {
    let mut missing = vec![];
    for name in ["autoaudiosink", "wavparse", "oggdemux", "vorbisdec"] {
        if !registry.lines().any(|line| line.split(':').nth(1).is_some_and(|s| s.trim() == name)) {
            missing.push(name);
        }
    }
    json!(missing)
}

pub async fn playback() -> Value {
    PLAYBACK.get_or_init(|| async {
        match input("gst-inspect-1.0", &[], None, 4).await {
            Ok(registry) => playback_plugins(&registry),
            Err(_) => Value::Null,
        }
    }).await.clone()
}

pub fn capabilities() -> Value {
    json!({"media":has("playerctl"),"audio":has("wpctl")||has("pactl"),"devices":has("pactl"),"bluetooth":has("bluetoothctl"),
 "brightness":has("ddcutil")||!backlights().is_empty(),"network":has("nmcli"),"power":has("systemctl")&&std::path::Path::new("/run/systemd/system").is_dir()})
}
fn desktop(exe: &str, portable: bool) -> Result<String, String> {
    if exe.contains(['\r', '\n']) {
        return Err("Invalid executable path.".into());
    }
    let exe = exe
        .replace('\\', r"\\\\")
        .replace('%', "%%")
        .replace('"', "\\\\\"")
        .replace('$', "\\\\$")
        .replace('\x60', "\\\\\x60");
    let flag = if portable { " --portable" } else { "" };
    Ok(format!(
        "[Desktop Entry]\nType=Application\nName=PS5 Game Launcher\nExec=\"{exe}\" --autostart{flag}\nTerminal=false\n"
    ))
}
pub fn startup(enabled: bool) -> Result<(), String> {
    let dir = config().join("autostart");
    let file = dir.join("ps5-game-launcher.desktop");
    if !enabled {
        return match std::fs::remove_file(file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        };
    }
    let text = desktop(
        super::executable().to_str().ok_or("Unsupported executable path")?,
        std::env::args().any(|a| a == "--portable"),
    )?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = file.with_extension(format!("{}.tmp", std::process::id()));
    let mut out = std::fs::File::create_new(&tmp).map_err(|e| e.to_string())?;
    std::io::Write::write_all(&mut out, text.as_bytes())
        .and_then(|_| std::fs::rename(&tmp, file))
        .map_err(|e| e.to_string())
}
fn volume(text: &str) -> Answer {
    let n = text
        .split_whitespace()
        .nth(1)
        .and_then(|n| n.parse::<f64>().ok())
        .ok_or("Invalid volume response.")?;
    Ok(json!({"volume":(n*100.).round().clamp(0.,100.),"muted":text.contains("MUTED")}))
}
async fn audio(op: &str, value: &Value) -> Answer {
    let wp = has("wpctl");
    let v = value.as_f64().unwrap_or_default().round().clamp(0., 100.);
    let setting = if op == "sys:setMute" {
        if value == true {
            "1".into()
        } else {
            "0".into()
        }
    } else {
        format!("{v}%")
    };
    match op {
        "sys:volume" if wp => volume(&run("wpctl", &["get-volume", "@DEFAULT_AUDIO_SINK@"]).await?),
        "sys:volume" => {
            let text = run("pactl", &["get-sink-volume", "@DEFAULT_SINK@"]).await?;
            let pct = text
                .split_whitespace()
                .find_map(|s| s.strip_suffix('%')?.parse::<u32>().ok())
                .ok_or("No audio output.")?;
            Ok(json!({"volume":pct.min(100),"muted":run("pactl",&["get-sink-mute","@DEFAULT_SINK@"]).await?.ends_with("yes")}))
        }
        "sys:setVolume" | "sys:setMute" => {
            let mute = op == "sys:setMute";
            if wp {
                run(
                    "wpctl",
                    &[if mute { "set-mute" } else { "set-volume" }, "@DEFAULT_AUDIO_SINK@", &setting],
                )
                .await?;
            } else {
                run(
                    "pactl",
                    &[if mute { "set-sink-mute" } else { "set-sink-volume" }, "@DEFAULT_SINK@", &setting],
                )
                .await?;
            }
            Ok(json!(true))
        }
        _ => {
            let source = op.contains("Input");
            let kind = if source { "source" } else { "sink" };
            let devices: Vec<Value> = serde_json::from_str(&run("pactl", &["--format=json", "list", &format!("{kind}s")]).await?)
                .map_err(|_| "Invalid audio device list.")?;
            if op.starts_with("sys:set") {
                let id = value.as_str().ok_or("Choose a device.")?;
                if !devices.iter().any(|d| d["name"] == id) || id.starts_with('-') {
                    return Err("Device no longer present.".into());
                }
                run("pactl", &[&format!("set-default-{kind}"), id]).await?;
                return Ok(json!(true));
            }
            let current = run("pactl", &[&format!("get-default-{kind}")]).await?;
            Ok(Value::Array(
                devices
                    .iter()
                    .filter(|d| !d["name"].as_str().unwrap_or("").ends_with(".monitor"))
                    .map(|d| json!({"id":d["name"],"name":d["description"],"desc":d["description"],"default":d["name"]==current}))
                    .collect(),
            ))
        }
    }
}
fn backlights() -> Vec<PathBuf> {
    let mut v: Vec<_> = std::fs::read_dir("/sys/class/backlight")
        .into_iter()
        .flatten()
        .flatten()
        .map(|d| d.path())
        .collect();
    v.sort();
    v
}
#[derive(Clone)]
enum Display {
    Internal(PathBuf),
    External(String),
}
static DISPLAYS: Mutex<Vec<(Display, u32)>> = Mutex::const_new(Vec::new());
fn vcp(text: &str) -> Option<(u32, u32)> {
    let mut fields = text.split_whitespace().rev();
    let max = fields.next()?.parse().ok()?;
    let cur = fields.next()?.parse().ok()?;
    (max > 0 && cur <= max).then_some((cur, max))
}
async fn brightness(value: &Value, index: i64) -> Answer {
    // A held D-pad can generate many writes before one I2C transaction
    // completes. Keep only the newest queued value per display.
    use std::sync::atomic::{AtomicU64, Ordering};
    static VERSIONS: [AtomicU64; 33] = [const { AtomicU64::new(0) }; 33];
    let write = if value.is_null() {
        None
    } else {
        if !(-1..32).contains(&index) || value.as_u64().is_none() {
            return Err("Invalid brightness.".into());
        }
        let counter = &VERSIONS[(index + 1) as usize];
        Some((counter, counter.fetch_add(1, Ordering::Relaxed) + 1))
    };
    let mut displays = DISPLAYS.lock().await;
    if write.is_some_and(|(counter, version)| counter.load(Ordering::Relaxed) != version) {
        return Ok(json!(true));
    }
    if let Some(pct) = value.as_u64() {
        if pct > 100 || displays.is_empty() || index < -1 || index >= displays.len() as i64 {
            return Err("Invalid display or brightness.".into());
        }
        for (i, (display, max)) in displays.iter().enumerate() {
            if index >= 0 && i != index as usize {
                continue;
            }
            let level = ((pct * (*max as u64) + 50) / 100).to_string();
            match display {
                Display::Internal(p) => {
                    if has("brightnessctl") {
                        run(
                            "brightnessctl",
                            &["-d", p.file_name().unwrap().to_str().unwrap_or(""), "set", &level],
                        )
                        .await?;
                    } else {
                        std::fs::write(p.join("brightness"), level).map_err(|_| "Install brightnessctl or enable backlight access.")?;
                    }
                }
                Display::External(bus) => {
                    run("ddcutil", &["--bus", bus, "setvcp", "10", &level]).await?;
                }
            }
        }
        return Ok(json!(true));
    }
    let mut list = vec![];
    displays.clear();
    for p in backlights() {
        let number = |k: &str| std::fs::read_to_string(p.join(k)).ok()?.trim().parse::<u32>().ok();
        if let (Some(cur), Some(max)) = (number("brightness"), number("max_brightness")) {
            if max > 0 {
                list.push(json!({"name":"Built-in display","percent":cur*100/max}));
                displays.push((Display::Internal(p), max))
            }
        }
    }
    if has("ddcutil") {
        let info = input("ddcutil", &["detect", "--brief"], None, 15).await.unwrap_or_default();
        for bus in info
            .lines()
            .filter_map(|l| l.split_once("/dev/i2c-")?.1.trim().parse::<u32>().ok())
            .take(8)
        {
            let bus = bus.to_string();
            if let Some((cur, max)) = run("ddcutil", &["--bus", &bus, "getvcp", "10", "--terse"])
                .await
                .ok()
                .and_then(|s| vcp(&s))
            {
                list.push(json!({"name":format!("Monitor {}",list.len()+1),"percent":cur*100/max}));
                displays.push((Display::External(bus), max))
            }
        }
    }
    Ok(json!(list))
}
static SCAN: Mutex<Option<Child>> = Mutex::const_new(None);
fn devices(text: &str) -> Vec<Value> {
    text.lines()
        .filter_map(|l| {
            let (mac, name) = l.strip_prefix("Device ")?.split_once(' ')?;
            valid_mac(mac).then(|| json!({"name":name,"id":mac,"address":mac}))
        })
        .collect()
}
pub fn valid_mac(mac: &str) -> bool {
    mac.len() == 17 && mac.split(':').count() == 6 && mac.split(':').all(|s| s.len() == 2 && s.bytes().all(|c| c.is_ascii_hexdigit()))
}
async fn bt(op: &str, v: &Value, next: &Value) -> Answer {
    let id = v.as_str().unwrap_or("");
    if op == "bt:scan" {
        let mut scan = SCAN.lock().await;
        if id == "stop" || id == "start" {
            if let Some(mut c) = scan.take() {
                let _ = c.kill().await;
            }
        }
        if id == "start" {
            *scan = Some(
                Command::new("bluetoothctl")
                    .args(["--timeout", "55", "scan", "on"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .kill_on_drop(true)
                    .spawn()
                    .map_err(|e| e.to_string())?,
            );
        }
        if id != "results" {
            return Ok(Value::Null);
        }
        let scanning = scan.as_mut().is_some_and(|c| matches!(c.try_wait(), Ok(None)));
        let mut found = devices(&run("bluetoothctl", &["devices"]).await?);
        let known = devices(&run("bluetoothctl", &["devices", "Paired"]).await?);
        found.retain(|d| !known.iter().any(|k| k["id"] == d["id"]));
        return Ok(json!({"scanning":scanning,"devices":found}));
    }
    if op == "bt:state" {
        let info = run("bluetoothctl", &["show"]).await?;
        let on = info.contains("Powered: yes");
        let mut list = vec![];
        if on {
            list = devices(&run("bluetoothctl", &["devices", "Paired"]).await?);
            let active = devices(&run("bluetoothctl", &["devices", "Connected"]).await?);
            for d in &mut list {
                d["connected"] = json!(active.iter().any(|a| a["id"] == d["id"]));
            }
        }
        return Ok(json!({"available":info.contains("Powered:"),"on":on,"devices":list}));
    }
    if op == "bt:radio" {
        run("bluetoothctl", &["power", if v == true { "on" } else { "off" }]).await?;
        return Ok(json!("Allowed"));
    }
    if !valid_mac(id) {
        return Err("Invalid Bluetooth address.".into());
    }
    let (cmd, result) = match op {
        "bt:connect" => (if next == false { "disconnect" } else { "connect" }, json!(true)),
        "bt:pair" => ("pair", json!("Paired")),
        "bt:unpair" => ("remove", json!("Unpaired")),
        _ => return Err("Unknown Bluetooth request.".into()),
    };
    let out = input("bluetoothctl", &[cmd, id], None, 60).await?;
    if out.contains("Failed") || out.contains("not available") {
        return Err("Bluetooth request failed. Check pairing mode or use desktop settings.".into());
    }
    Ok(result)
}
// Query the desktop MPRIS players only while the UI requests media state.
async fn media(op: &str, args: &[Value]) -> Answer {
    let empty = json!({"active":false,"sessions":[]});
    if op == "sys:mediaPlaying" {
        return Ok(json!(run("playerctl", &["--all-players", "status"])
            .await
            .is_ok_and(|s| s.lines().any(|l| l == "Playing"))));
    }
    let wanted = args.first().and_then(Value::as_str).unwrap_or("");
    if op == "sys:mediaCmd" {
        if wanted.is_empty() || !wanted.chars().all(|c| c.is_ascii_alphanumeric() || ".-_".contains(c)) {
            return Err("Invalid media player.".into());
        }
        let n = args.get(2).and_then(Value::as_f64).unwrap_or_default();
        let pos = n.max(0.).to_string();
        let mut cmd = vec!["--player", wanted];
        match args.get(1).and_then(Value::as_str).unwrap_or("") {
            "next" => cmd.push("next"),
            "prev" => cmd.push("previous"),
            "play" => cmd.push("play"),
            "pause" => cmd.push("pause"),
            "seek" => cmd.extend(["position", &pos]),
            "shuffle" => cmd.extend(["shuffle", if n > 0. { "On" } else { "Off" }]),
            "repeat" => cmd.extend([
                "loop",
                match n as i32 {
                    1 => "Track",
                    2 => "Playlist",
                    _ => "None",
                },
            ]),
            _ => return Err("Unknown media control.".into()),
        }
        run("playerctl", &cmd).await?;
        return Ok(json!(true));
    }
    let fmt = "{{playerInstance}}\t{{status}}\t{{position}}\t{{mpris:length}}\t{{artist}}\t{{title}}";
    let Ok(out) = run("playerctl", &["--all-players", "metadata", "--format", fmt]).await else {
        return Ok(empty);
    };
    let mut sessions = vec![];
    for row in out.lines() {
        let parts: Vec<_> = row.splitn(6, '\t').collect();
        let [app, status, pos, len, artist, title] = parts.as_slice() else {
            continue;
        };
        let seconds = |n: &str| n.parse::<f64>().unwrap_or_default() / 1e6;
        sessions.push(json!({"active":true,"app":app,"status":status,"artist":artist,"title":title,"position":seconds(pos),"duration":seconds(len),"key":format!("{artist}-{title}")}))
    }
    let mut current = sessions
        .iter()
        .find(|s| s["app"] == wanted)
        .or_else(|| sessions.iter().find(|s| s["status"] == "Playing"))
        .or_else(|| sessions.first())
        .cloned()
        .unwrap_or(empty);
    current["sessions"] = Value::Array(sessions);
    Ok(current)
}

pub async fn dispatch(op: &str, args: &[Value]) -> Answer {
    let v = args.first().unwrap_or(&Value::Null);
    let next = args.get(1).unwrap_or(&Value::Null);
    match op {
        "sys:available" => Ok(json!(true)),
        "sys:mediaPlaying" | "sys:media" | "sys:mediaCmd" => media(op, args).await,
        "sys:nightLight" => Ok(Value::Null),
        "sys:hdr" => Ok(json!([])),
        "sys:volume" | "sys:setVolume" | "sys:setMute" | "sys:audioOutputs" | "sys:audioInputs" | "sys:setAudioOutput"
        | "sys:setAudioInput" => audio(op, v).await,
        "sys:brightness" => brightness(&Value::Null, 0).await,
        "sys:setBrightness" => brightness(v, next.as_i64().unwrap_or(-1)).await,
        "power:action" => {
            let cmd = match v.as_str() {
                Some("shutdown") => "poweroff",
                Some("restart") => "reboot",
                Some("sleep") => "suspend",
                _ => return Err("Unsupported power action.".into()),
            };
            run("systemctl", &[cmd]).await?;
            Ok(json!(true))
        }
        _ if op.starts_with("bt:") => bt(op, v, next).await,
        _ => Err("This control is unavailable on this desktop.".into()),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn playback_is_separate_from_volume_control() {
        assert_eq!(playback_plugins("audio:  audioconvert: Audio"), json!(["autoaudiosink","wavparse","oggdemux","vorbisdec"]));
        assert_eq!(playback_plugins("auto: autoaudiosink: sink\nwav: wavparse: WAV\nogg: oggdemux: Ogg\nvorbis: vorbisdec: decoder"), json!([]));
    }
    #[test]
    fn desktop_fields() {
        let line = desktop("/a game/100% ready", true).unwrap();
        assert!(line.contains("Exec=\"/a game/100%% ready\" --autostart --portable"));
        assert!(desktop("/bad\npath", false).is_err());
    }
    #[test]
    fn desktop_responses() {
        assert_eq!(volume("Volume: 0.63 [MUTED]").unwrap(), json!({"volume":63.0,"muted":true}));
        assert_eq!(vcp("VCP 10 C 12 100"), Some((12, 100)));
        assert_eq!(devices("Device 11:22:aa:bb:00:FF Test Pad")[0]["name"], "Test Pad");
        assert!(!valid_mac("--help"));
    }
}
