// SPDX-License-Identifier: AGPL-3.0-only
//! Track only games the user launched. No global process polling while idle.
//! A URI opener is never the game and is never a target for Close.
use super::discovery::{argv, program};
use crate::{
    achievements, launcher, library,
    util::{now_ms, send},
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    path::Path,
    process::{Child, Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

#[derive(Default)]
pub struct Monitor(Mutex<HashMap<String, Session>>);
#[derive(Default, Clone)]
struct Session {
    pid: u32,
    start: u64,
    since: i64,
    direct: bool,
    cancelled: bool,
}
impl Monitor {
    pub fn list(&self) -> Value {
        Value::Array(
            self.0
                .lock()
                .unwrap()
                .iter()
                .filter(|(_, r)| r.pid != 0)
                .map(|(id, r)| json!({"id":id,"pid":r.pid,"since":r.since}))
                .collect(),
        )
    }
    fn get(&self, id: &str) -> Option<Session> {
        self.0.lock().unwrap().get(id).cloned()
    }
    pub fn cancel(&self) {
        for session in self.0.lock().unwrap().values_mut().filter(|s| s.pid == 0) {
            session.cancelled = true;
        }
    }
}

pub fn asleep(app: &AppHandle) -> bool {
    if launcher(app).monitor.0.lock().unwrap().is_empty() {
        return false;
    }
    #[cfg(feature = "linux-electron")]
    { super::electron::minimized() }
    #[cfg(not(feature = "linux-electron"))]
    { app.get_webview_window("main").is_some_and(|w| w.is_minimized().unwrap_or(false)) }
}

fn pids() -> impl Iterator<Item = u32> {
    fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().to_str()?.parse().ok())
}
pub fn program_running(name: &str) -> bool {
    !name.is_empty() && pids().any(|pid| fs::read_to_string(format!("/proc/{pid}/comm")).is_ok_and(|s| s.trim() == name))
}
fn start_time(pid: u32) -> Option<u64> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let fields = stat.rsplit_once(") ")?.1;
    if fields.starts_with("Z ") {
        return None;
    }
    fields.split_whitespace().nth(19)?.parse().ok()
}

// Pin the identity before checking the start time. A recycled PID must
// never redirect an exit notification or a close to a different process.
fn process_handle(pid: u32, start: u64) -> Option<OwnedFd> {
    // SAFETY: pidfd_open takes two integers and returns a fresh descriptor.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) } as i32;
    if fd < 0 { return None; }
    // SAFETY: this is the only owner of the newly created descriptor.
    let handle = unsafe { OwnedFd::from_raw_fd(fd) };
    (start_time(pid) == Some(start)).then_some(handle)
}

fn wait_for_exit(handle: &OwnedFd) {
    let mut event = libc::pollfd { fd: handle.as_raw_fd(), events: libc::POLLIN, revents: 0 };
    // SAFETY: event is one writable pollfd, and handle lives through poll.
    // Keep a timeout for reaping a separate store opener.
    if unsafe { libc::poll(&mut event, 1, 850) } < 0 {
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn detached(cmd: &mut Command) -> Result<(), String> {
    let mut child = cmd.stdin(Stdio::null()).spawn().map_err(|e| e.to_string())?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}
pub fn open_uri(uri: &str) -> Result<(), String> {
    if !uri.starts_with("discord://-/channels/") && !uri.starts_with("steam://") && !uri.starts_with("https://") {
        return Err("Unsupported link".into());
    }
    detached(Command::new("xdg-open").arg(uri))
}
pub fn open_emulator(app: &AppHandle, id: &str) -> Result<Value, String> {
    let emus = crate::setting(app, "emulators");
    let file = emus[id]["exe"]
        .as_str()
        .filter(|s| crate::emus::is_program(s))
        .ok_or("Select an emulator first.")?;
    detached(&mut Command::new(file))?;
    Ok(json!(true))
}

fn launch_command(g: &Value) -> Result<(Command, bool), String> {
    let l = &g["launch"];
    let target = l["target"].as_str().unwrap_or("");
    let extra = argv(g["launchArgs"].as_str().unwrap_or("")).ok_or("Check the quotation marks in the launch arguments.")?;
    let mut cmd = match l["type"].as_str().unwrap_or("") {
        "exe" | "desktop" => {
            if !super::emulators::is_program(target) {
                return Err("The program is missing or does not have execute permission.".into());
            }
            let mut cmd = Command::new(target);
            if l["type"] == "desktop" {
                cmd.args(l["argv"].as_array().into_iter().flatten().filter_map(Value::as_str));
            } else {
                cmd.args(argv(l["args"].as_str().unwrap_or("")).ok_or("Invalid launch arguments.")?);
            }
            if let Some(dir) = l["cwd"].as_str().filter(|d| Path::new(d).is_absolute() && Path::new(d).is_dir()) {
                cmd.current_dir(dir);
            }
            cmd.args(extra);
            return Ok((cmd, true));
        }
        "legendary" => {
            let tool = program("legendary").ok_or("Install Legendary on your PATH to play this game.")?;
            let name = l["app"]
                .as_str()
                .filter(|s| !s.is_empty() && !s.starts_with('-'))
                .ok_or("Missing Legendary app ID")?;
            let mut cmd = Command::new(tool);
            cmd.env("LEGENDARY_CONFIG_PATH", l["config"].as_str().ok_or("Missing Legendary profile")?)
                .args(["launch", name])
                .args(extra);
            return Ok((cmd, true));
        }
        "steam" if target.starts_with("steam://rungameid/") => {
            if !extra.is_empty() {
                let id = l["appid"].as_str().filter(|s| s.parse::<u32>().is_ok()).ok_or("Invalid Steam ID")?;
                let mut cmd = if let Some(exe) = program("steam") {
                    Command::new(exe)
                } else {
                    let mut cmd = Command::new("flatpak");
                    cmd.args(["run", "com.valvesoftware.Steam"]);
                    cmd
                };
                cmd.args(["-applaunch", id]).args(extra);
                return Ok((cmd, false));
            }
            Command::new("xdg-open")
        }
        "heroic" if target.starts_with("heroic://launch/") => Command::new("xdg-open"),
        "lutris" if target.starts_with("lutris:rungameid/") => {
            if let Some(exe) = program("lutris") {
                Command::new(exe)
            } else if super::discovery::flatpak("net.lutris.Lutris").is_dir() {
                let mut cmd = Command::new("flatpak");
                cmd.args(["run", "net.lutris.Lutris"]);
                cmd
            } else {
                Command::new("xdg-open")
            }
        }
        _ => return Err("This game has no Linux launch target.".into()),
    };
    cmd.arg(target);
    Ok((cmd, false))
}

fn matches_game(game: &Value, exe: &Path, args: &[u8]) -> bool {
    let dir = game["installDir"]
        .as_str()
        .map(Path::new)
        .filter(|p| p.is_absolute() && p.parent().is_some());
    if dir.is_some_and(|d| exe.starts_with(d)) {
        return true;
    }
    let id = game["launch"]["appid"].as_str();
    args.split(|&b| b == 0).filter_map(|b| std::str::from_utf8(b).ok()).any(|a| {
        if let Some(n) = a.strip_prefix("AppId=") {
            return Some(n) == id;
        }
        let p = Path::new(a);
        dir.is_some_and(|d| p.is_absolute() && p != d && p.starts_with(d))
    })
}

fn find_game(g: &Value, before: &HashSet<u32>) -> Option<(u32, u64)> {
    for pid in pids().filter(|p| !before.contains(p)) {
        let Ok(exe) = fs::read_link(format!("/proc/{pid}/exe")) else {
            continue;
        };
        let name = exe.file_name().unwrap_or_default().to_string_lossy().to_ascii_lowercase();
        if matches!(
            name.as_str(),
            "steam" | "steamwebhelper" | "xdg-open" | "heroic" | "lutris" | "flatpak"
        ) || name.contains("anticheat")
            || name.contains("battleye")
        {
            continue;
        }
        let Ok(args) = fs::read(format!("/proc/{pid}/cmdline")) else {
            continue;
        };
        if matches_game(g, &exe, &args) {
            if let Some(start) = start_time(pid) {
                return Some((pid, start));
            }
        }
    }
    None
}

fn publish(app: &AppHandle) {
    let list = launcher(app).monitor.list();
    send(app, "game:running", &list);
    achievements::on_running(app, &list);
}

fn watch(app: AppHandle, g: Value, id: String, before: HashSet<u32>, mut child: Child, direct: bool, routing: Option<super::virtual_pad::Guard>) {
    let mut reaped = false;
    let mut active = None;
    let mut handle = None;
    let began = Instant::now();
    let mut missing = 0;
    let mut failed = false;
    loop {
        if active.is_none() {
            std::thread::sleep(Duration::from_millis(300));
        } else if missing > 0 {
            // A store or wrapper may switch processes. Retain the handoff
            // window even when a pidfd reports the old exit immediately.
            std::thread::sleep(Duration::from_millis(850));
        } else if let Some(fd) = &handle {
            wait_for_exit(fd);
        } else {
            std::thread::sleep(Duration::from_millis(250));
        }
        if !reaped {
            if let Some(status) = child.try_wait().ok().flatten() {
                reaped = true;
                failed = !status.success();
            }
        }
        if let Some((pid, start)) = active {
            if start_time(pid) == Some(start) {
                continue;
            }
        }
        let own = direct && !reaped;
        let found = if own {
            start_time(child.id()).map(|t| (child.id(), t))
        } else {
            find_game(&g, &before)
        };
        if let Some((pid, start)) = found {
            missing = 0;
            let first = active.is_none();
            active = Some((pid, start));
            handle = process_handle(pid, start);
            let cancelled = {
                let l = launcher(&app);
                let mut map = l.monitor.0.lock().unwrap();
                let Some(session) = map.get_mut(&id) else { break };
                session.pid = pid;
                session.start = start;
                session.direct = own && g["launch"]["type"] == "exe";
                if first {
                    session.since = now_ms()
                }
                session.cancelled
            };
            if first {
                library::note_launch(&app, &id);
                send(&app, "game:started", json!({"id":id}));
                if !cancelled {
                    #[cfg(feature = "linux-electron")]
                    match crate::setting(&app, "onLaunch").as_str() {
                        Some("stay") => {}
                        Some("close") if routing.is_none() => super::electron::window("close"),
                        _ => super::electron::window("minimize"),
                    }
                    if let Some(w) = app.get_webview_window("main") {
                        match crate::setting(&app, "onLaunch").as_str() {
                            Some("stay") => {}
                            Some("close") if routing.is_none() => {
                                let _ = w.close();
                            }
                            _ => {
                                let _ = w.minimize();
                            }
                        }
                    }
                }
            }
            publish(&app);
        } else {
            missing += 1;
            // A direct executable with no matching metadata cannot hand
            // off to a process detected by find_game.
            let no_handoff = direct && g["launch"]["type"] == "exe"
                && g["installDir"].as_str().is_none_or(str::is_empty) && g["launch"]["appid"].is_null();
            if active.is_some() && (no_handoff || missing >= 2) {
                break;
            }
            if active.is_none()
                && (failed
                    || (direct && reaped && missing >= 5)
                    || began.elapsed().as_secs() >= 60
                    || launcher(&app).monitor.get(&id).is_none_or(|s| s.cancelled))
            {
                break;
            }
        }
    }
    drop(routing);
    let old = launcher(&app).monitor.0.lock().unwrap().remove(&id);
    if let Some(r) = old.as_ref().filter(|r| r.since > 0) {
        let minutes = (now_ms() - r.since).max(0) / 60000;
        library::add_playtime(&app, &id, minutes);
        publish(&app);
        let a = app.clone();
        tauri::async_runtime::spawn(async move {
            library::refresh_steam_playtime(&a).await;
        });
        if launcher(&app).monitor.0.lock().unwrap().is_empty() && !r.cancelled && crate::setting(&app, "restoreOnExit") != false {
            #[cfg(feature = "linux-electron")]
            super::electron::window("restore");
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }
        send(&app, "game:exited", json!({"id":id,"minutes":minutes,"shortLived":minutes<1}));
    } else {
        send(&app, "game:started", json!({"id":id,"gaveUp":true}));
        if old.is_some_and(|s| !s.cancelled) {
            send(
                &app,
                "notify",
                json!({"title":"Game not detected","body":"Check the game or its launcher.","icon":"gamepad","error":true}),
            );
        }
    }
    if !reaped {
        let _ = child.wait();
    }
}

// A user can hit Play between the compositor returning focus and the
// watcher publishing the exit. Only the watcher may retire the session.
// Wait only for a stale identity, never for a live or pending session.
async fn current(monitor: &Monitor, id: &str) -> Result<Option<Session>, String> {
    let until = Instant::now() + Duration::from_secs(3);
    loop {
        let Some(s) = monitor.get(id) else { return Ok(None) };
        if s.pid == 0 || start_time(s.pid) == Some(s.start) { return Ok(Some(s)); }
        if Instant::now() >= until { return Err("The previous game is still closing.".into()); }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

pub async fn launch(app: &AppHandle, id: &str) -> Result<Value, String> {
    let l = launcher(app);
    if let Some(session) = current(&l.monitor, id).await? {
        return Ok(switch_to(app, session).await);
    }
    let game = library::find(app, id).ok_or("Game not found")?;
    let (mut cmd, direct) = launch_command(&game)?;
    let needs_route = crate::setting(app,"linuxVirtualController")==true && game["controllerMode"]!="real" && game["category"]!="media";
    let existing = {
        let mut map = l.monitor.0.lock().unwrap();
        if let Some(session) = map.get(id).cloned() {
            Some(session)
        } else {
            if needs_route && !map.is_empty() {
                return Err("Close the current game before switching to virtual controllers.".into());
            }
            map.insert(id.to_owned(), Session::default());
            None
        }
    };
    if let Some(session) = existing { return Ok(switch_to(app, session).await); }
    let routing = match super::virtual_pad::start(app, id, &game) {
        Ok(route) => route,
        Err(msg) => {
            l.monitor.0.lock().unwrap().remove(id);
            return Err(msg);
        }
    };
    let before = pids().collect();
    let child = cmd.stdin(Stdio::null()).spawn().map_err(|e| {
        l.monitor.0.lock().unwrap().remove(id);
        format!("Could not start the game: {e}")
    })?;
    let (app, id) = (app.clone(), id.to_owned());
    std::thread::spawn(move || watch(app, game, id, before, child, direct, routing));
    Ok(json!({"launched":true}))
}

pub async fn resume(app: &AppHandle, id: &str) -> Result<Value, String> {
    Ok(match current(&launcher(app).monitor, id).await? {
        Some(session) => switch_to(app, session).await,
        None => json!({"exited":true}),
    })
}
async fn switch_to(_app: &AppHandle, r: Session) -> Value {
    if r.pid == 0 { return json!({"pending":true}); }
    let ok = start_time(r.pid) == Some(r.start) && super::windows::request(r.pid, false).await && start_time(r.pid) == Some(r.start);
    if ok {
        #[cfg(feature = "linux-electron")]
        super::electron::window("minimize");
        #[cfg(not(feature = "linux-electron"))]
        if let Some(w) = _app.get_webview_window("main") { let _ = w.minimize(); }
    }
    json!({"continued":ok})
}
// Pin the process before verifying its start time. A reaped child and a new
// process with the same numeric PID must never share a close request.
fn terminate_direct(r: &Session) -> bool {
    if !r.direct || r.pid == 0 {
        return false;
    }
    let Some(handle) = process_handle(r.pid, r.start) else { return false; };
    // SAFETY: the descriptor stays open for this call. No siginfo is supplied.
    unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            handle.as_raw_fd(),
            libc::SIGTERM,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        ) == 0
    }
}

pub async fn close(app: &AppHandle, id: &str) -> Result<Value, String> {
    let Some(r) = launcher(app).monitor.get(id) else {
        return Ok(json!(true));
    };
    if r.pid == 0 || start_time(r.pid) != Some(r.start) {
        return Ok(json!(false));
    }
    if !super::windows::request(r.pid, true).await {
        // Only a direct child still owned and reaped by our monitor can receive
        // SIGTERM. Store launchers and processes discovered by matching cannot.
        if !terminate_direct(&r) {
            return Err("Close this game from its own window.".into());
        }
    }
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if launcher(app).monitor.get(id).is_none() {
            return Ok(json!(true));
        }
    }
    Ok(json!(false))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn stale_session_waits_for_watcher_before_relaunch() {
        let monitor = Monitor::default();
        let pid = std::process::id();
        let start = start_time(pid).unwrap();
        monitor.0.lock().unwrap().insert("test".into(), Session {
            pid, start: start + 1, ..Default::default()
        });
        let (result, _) = tokio::join!(current(&monitor, "test"), async {
            tokio::time::sleep(Duration::from_millis(45)).await;
            assert!(monitor.0.lock().unwrap().remove("test").is_some());
        });
        assert!(result.unwrap().is_none());
    }

    #[tokio::test]
    async fn stale_session_follows_store_handoff_and_respects_pending_launch() {
        let monitor = Monitor::default();
        let pid = std::process::id();
        let start = start_time(pid).unwrap();
        monitor.0.lock().unwrap().insert("test".into(), Session::default());
        assert_eq!(current(&monitor, "test").await.unwrap().unwrap().pid, 0);
        monitor.0.lock().unwrap().insert("test".into(), Session {
            pid, start: start + 1, ..Default::default()
        });
        let (result, _) = tokio::join!(current(&monitor, "test"), async {
            tokio::time::sleep(Duration::from_millis(40)).await;
            monitor.0.lock().unwrap().get_mut("test").unwrap().start = start;
        });
        assert_eq!(result.unwrap().unwrap().start, start);
    }

    #[test]
    fn direct_process_and_stale_pid() {
        let g = json!({"launch":{"type":"exe","target":"/bin/sleep","args":"10"}});
        let (mut cmd, direct) = launch_command(&g).unwrap();
        let mut child = cmd.spawn().unwrap();
        let pid = child.id();
        let start = start_time(pid).unwrap();
        let mut r = Session {
            pid,
            start,
            ..Default::default()
        };
        assert!(!terminate_direct(&r));
        r.direct = direct;
        r.start += 1;
        assert!(!terminate_direct(&r));
        r.start = start;
        assert!(terminate_direct(&r));
        assert!(!child.wait().unwrap().success());
        assert_eq!(start_time(pid), None);
    }
    #[test]
    fn exact_proton_appid_and_path_boundaries() {
        let g = json!({"installDir":"/games/Thing","launch":{"appid":"123"}});
        assert!(matches_game(&g, Path::new("/usr/bin/reaper"), b"SteamLaunch\0AppId=123\0"));
        assert!(!matches_game(&g, Path::new("/usr/bin/reaper"), b"SteamLaunch\0AppId=1234\0"));
        assert!(matches_game(&g, Path::new("/usr/bin/wine"), b"wine\0/games/Thing/main.exe\0"));
        assert!(!matches_game(&g, Path::new("/games/Thing2/main"), b""));
    }
}
