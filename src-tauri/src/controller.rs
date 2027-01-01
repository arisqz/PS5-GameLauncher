//! The controller side: the Guide / PS button (from the helper) and its
//! keyboard shortcut, the Create button (capture menu), controller buttons
//! for the overlay, controller passthrough (HidHide + libVIIPER), DualSense
//! info, and the Switch emulator's players.

use crate::util::{now_ms, send, send_to, truthy};
use crate::{emulators, emus, games, launcher, library, obs, overlay, setting};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicI64, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::AppHandle;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};

#[derive(Default)]
pub struct ControllerState {
    /// Games get a virtual DualSense the launcher feeds from the real one.
    pub enabled: AtomicBool,
    pub state: Mutex<Value>,
    /// Passthrough just went off and the launcher window doesn't see the
    /// controller again yet, so it keeps getting it through the helper.
    pub fallback: AtomicBool,
    /// It is being switched on at startup; the launcher window reads the
    /// controller through the helper meanwhile.
    pub starting: AtomicBool,
    want: Mutex<Option<bool>>,
    last_mute: tokio::sync::Mutex<Option<bool>>,
    applied_emulation: Mutex<Option<Value>>,
    launching_pad: Mutex<Option<(String, i64)>>,
    last_guide: AtomicI64,
    guide_down: AtomicI64,
    last_share: AtomicI64,
    last_mute_btn: AtomicI64,
    dualsense: Mutex<Value>,
}

fn reads_pad(app: &AppHandle) -> bool {
    let c = &launcher(app).controller;
    c.enabled.load(Ordering::SeqCst) || c.fallback.load(Ordering::SeqCst) || c.starting.load(Ordering::SeqCst)
}

fn main_active(app: &AppHandle) -> bool {
    games::main_focused(app) && !games::main_minimized(app)
}

/// Unsolicited helper events.
pub fn on_helper_event(app: &AppHandle, event: &str, msg: Value) {
    match event {
        "guide" => on_guide(app, true),
        "guideDown" => guide_down(app),
        "guideUp" => {
            if launcher(app).controller.guide_down.swap(0, Ordering::SeqCst) != 0 {
                on_guide(app, true);
            }
        }
        "mute" => on_mute(app),
        "share" => {
            if setting(app, "captureCreateButton") != false {
                on_share(app);
            }
        }
        "pad" => {
            let Some(action) = msg.get("action").filter(|a| truthy(a)) else { return };
            let payload = json!({ "action": action, "repeat": truthy(&msg["repeat"]), "kind": msg["kind"], "hd": truthy(&msg["hd"]), "analog": truthy(&msg["analog"]) });
            // (Its window going, playing the wave back to Home: the launcher's.)
            if overlay::visible(app) && !overlay::leaving(app) {
                send_to(app, "overlay", "pad:action", payload);
            } else if reads_pad(app) && main_active(app) {
                // With controller passthrough the launcher reads the real
                // controller through the helper too (the virtual one is muted
                // while it is in front).
                send_to(app, "main", "pad:action", payload);
            }
        }
        // The right stick (the pointer on the setup's SteamGridDB page), the same way.
        "stick" => {
            if overlay::visible(app) && !overlay::leaving(app) {
                return;
            }
            if reads_pad(app) && main_active(app) {
                send_to(app, "main", "pad:stick", json!({ "x": msg["x"], "y": msg["y"] }));
            }
        }
        "passthrough" => {
            let next = msg["state"].clone();
            // Slot changes are visible in Accessories. Keep automatic reclaim silent.
            *launcher(app).controller.state.lock().unwrap() = next.clone();
            send(app, "passthrough:state", next);
        }
        "dualsense" => {
            let pads = if msg["pads"].is_array() { msg["pads"].clone() } else { json!([]) };
            *launcher(app).controller.dualsense.lock().unwrap() = pads.clone();
            send(app, "dualsense:state", pads);
        }
        _ => {}
    }
}

/// DualSense dedicated Mute button: toggles Discord microphone mute.
pub fn on_mute(app: &AppHandle) {
    let c = &launcher(app).controller;
    let now = now_ms();
    if now - c.last_mute_btn.load(Ordering::SeqCst) < 250 {
        return;
    }
    c.last_mute_btn.store(now, Ordering::SeqCst);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        crate::discord::toggle_mute(&app).await;
    });
}

/// Sync the DualSense's physical orange Mute LED with Discord's mute state.
pub fn set_mute_led(app: &AppHandle, muted: bool) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let sys = launcher(&app).system.clone();
        let _ = sys.request("padMuteLed", json!({ "value": muted }), 1500).await;
    });
}

// On Home the browser can see the same press, so keep immediate dispatch.
// In a game exactly one of release and the hold deadline consumes the token.
fn guide_down(app: &AppHandle) {
    let l = launcher(app);
    l.controller.guide_down.store(0, Ordering::SeqCst);
    if games::launcher_in_front(app) || overlay::visible(app) || l.monitor.is_empty() || setting(app, "overlay") == false {
        return on_guide(app, true);
    }
    if setting(app, "guideFocusLauncher") == false { return; }
    let token = now_ms();
    let front = crate::winapi::foreground_hwnd();
    l.controller.guide_down.store(token, Ordering::SeqCst);
    let started = tokio::time::Instant::now();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Both tap and hold need the renderers. Wake them while input and
        // focus still belong to the game. Keep the deadline tied to the edge.
        use tokio::time::sleep_until;
        let deadline = started + Duration::from_millis(420);
        let l = launcher(&app);
        if l.controller.guide_down.load(Ordering::SeqCst) != token { return; }
        overlay::prepare_guide(&app);
        sleep_until(started + Duration::from_millis(130)).await;
        if l.controller.guide_down.load(Ordering::SeqCst) != token || overlay::visible(&app) { return; }
        if crate::winapi::foreground_hwnd() == front {
            let sys = l.system.clone();
            tauri::async_runtime::spawn(async move {
                let _ = sys.request("captureWarm", json!({}), 3000).await;
            });
        }
        // Take the picture late enough that it still resembles the live
        // game. A slow capture cannot postpone the actual hold decision.
        sleep_until(deadline - Duration::from_millis(125)).await;
        if l.controller.guide_down.load(Ordering::SeqCst) != token { return; }
        let pid = crate::winapi::window_pid(front);
        let shot = if pid != 0 && crate::winapi::foreground_hwnd() == front
            && l.monitor.list().as_array().is_some_and(|games| games.iter().any(|g| g["pid"] == pid)) {
            let sys = l.system.clone();
            let app = app.clone();
            Some(tauri::async_runtime::spawn(async move {
                let v = sys.request("captureWindow", json!({ "hwnd": front, "width": 1920 }), 300).await.ok()?;
                let frame = format!("data:image/jpeg;base64,{}", v["data"].as_str()?);
                // Decode offscreen while the game is still live. The hold owns
                // this image only if the foreground window still matches.
                let prepared = launcher(&app).controller.guide_down.load(Ordering::SeqCst) == token
                    && crate::winapi::foreground_hwnd() == front && !overlay::visible(&app);
                if prepared {
                    send_to(&app, "overlay", "overlay:prepare", json!({ "token": token, "frame": frame }));
                }
                Some((frame, prepared.then_some(token)))
            }))
        } else { None };
        sleep_until(deadline).await;
        if l.controller.guide_down.compare_exchange(token, 0, Ordering::SeqCst, Ordering::SeqCst).is_err()
            || games::launcher_in_front(&app) || overlay::visible(&app)
            || crate::winapi::foreground_hwnd() != front || crate::winapi::window_pid(front) != pid { return; }
        crate::monitor::follow_window(&app, front).await;
        l.monitor.activate(&app, pid);
        let Some((id, session)) = l.monitor.current() else { return };
        if session.pid != pid { return; }
        let frame = match shot {
            Some(job) => tokio::time::timeout_at(deadline + Duration::from_millis(35), job).await.ok().and_then(Result::ok).flatten(),
            None => None,
        };
        if crate::debug::on() {
            crate::debug::note("guideHold", json!({"elapsedMs":started.elapsed().as_millis(), "captured":frame.is_some(), "prepared":frame.as_ref().is_some_and(|(_,token)| token.is_some())}));
        }
        overlay::home_from_game(&app, front, pid, id, frame).await;
    });
}

/// Guide / PS button (`from_gamepad = true`) and Ctrl+Alt+Home (`from_gamepad = false`).
pub fn on_guide(app: &AppHandle, from_gamepad: bool) {
    let c = &launcher(app).controller;
    let now = now_ms();
    if now - c.last_guide.load(Ordering::SeqCst) < 250 {
        return;
    }
    c.last_guide.store(now, Ordering::SeqCst);
    if overlay::visible(app) {
        overlay::request_close(app);
        return;
    }
    if games::launcher_in_front(app) {
        send_to(app, "main", "pad:action", "guide");
        return;
    }
    if from_gamepad && setting(app, "guideFocusLauncher") == false {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if setting(&app, "overlay") == false {
            games::show_launcher(&app, None).await;
        } else {
            let running = launcher(&app).monitor.list();
            overlay::show(&app, json!({ "running": running })).await;
        }
    });
}

/// Captures: the Create button opens the capture menu, a bar over the game
/// (Save Recent Gameplay, Take Screenshot, Start Recording…). Unlike the
/// quick menu it never pauses the game.
pub fn on_share(app: &AppHandle) {
    let c = &launcher(app).controller;
    let now = now_ms();
    if now - c.last_share.load(Ordering::SeqCst) < 300 {
        return;
    }
    c.last_share.store(now, Ordering::SeqCst);
    if !truthy(&setting(app, "captureEnabled")) {
        return;
    }
    if overlay::visible(app) {
        if overlay::mode(app) == "capture" {
            overlay::request_close(app);
        }
        return;
    }
    let l = launcher(app);
    if l.monitor.is_empty() {
        return; // only games are captured
    }
    let info = json!({ "mode": "capture", "running": l.monitor.list(), "capture": obs::public_state(app) });
    let app = app.clone();
    tauri::async_runtime::spawn(async move { overlay::show(&app, info).await });
}

/// While captures are enabled, the Create button belongs to the capture menu (the
/// virtual controller of controller passthrough doesn't pass it on).
pub fn apply_capture_button(app: &AppHandle) {
    let l = launcher(app);
    // Remembered so a restarted helper gets it again.
    let on = truthy(&setting(app, "captureEnabled")) && setting(app, "captureCreateButton") != false;
    l.system.capture_button.store(on, Ordering::SeqCst);
    let sys = l.system.clone();
    tauri::async_runtime::spawn(async move {
        let _ = sys.request("captureButton", json!({ "value": on }), 8000).await;
    });
}

pub fn guide_hotkey() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::Home)
}

pub fn share_hotkey() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::End)
}

/// Ctrl+Alt+Home opens the quick menu, Ctrl+Alt+End the capture menu.
pub fn apply_hotkey(app: &AppHandle) {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    if setting(app, "overlayHotkey") != false {
        let _ = gs.register(guide_hotkey());
        let _ = gs.register(share_hotkey());
    }
}

// Games get a virtual DualSense that the launcher feeds from the real one (the
// helper makes it with libVIIPER, see main/native/syshelper.cs). Whenever the
// launcher or the quick menu is in front it is muted, so the game can't react
// to the menu's button presses.

/// A running game set to use the real controller (DualSense features):
/// passthrough is off meanwhile.
fn real_controller_game(app: &AppHandle) -> Option<Value> {
    controller_game(app).filter(|g| g["controllerMode"] == "real")
}

/// What the virtual controller is: the running game's own choice (Options ›
/// Emulated Controller), else Settings › Controllers. A game being started
/// counts already, so its controller is in place before it looks for one.
fn controller_game(app: &AppHandle) -> Option<Value> {
    let l = launcher(app);
    let launching = l.controller.launching_pad.lock().unwrap().clone();
    if let Some((id, until)) = launching {
        if now_ms() < until && l.monitor.get(&id).is_none() {
            return library::find(app, &id);
        }
    }
    l.monitor.current().and_then(|(id, _)| library::find(app, &id))
}

fn mode_for(app: &AppHandle, game: &Value) -> String {
    game["padEmulation"].as_str().filter(|m| ["dualsense", "dualshock4", "xbox360"].contains(m)).map(str::to_string)
        .unwrap_or_else(|| setting(app, "passthroughEmulation").as_str().filter(|s| !s.is_empty()).unwrap_or("dualsense").to_string())
}

pub fn emulation_for(app: &AppHandle) -> String {
    mode_for(app, &controller_game(app).unwrap_or_default())
}

fn active_layouts(all: &Value, id: Option<&str>) -> Value {
    let game = id.and_then(|key| all["games"].get(key));
    let family = |key: &str| game.and_then(|g| g.get(key)).filter(|v| v.is_object()).unwrap_or(&all[key]);
    json!({ "ps": family("ps"), "xbox": family("xbox") })
}

fn pad_config(app: &AppHandle) -> Value {
    let g = controller_game(app).unwrap_or_default();
    let layouts = active_layouts(&setting(app, "padLayouts"), g["id"].as_str());
    json!({ "mode": mode_for(app, &g), "layouts": layouts })
}

pub fn diagnostic_layouts(app: &AppHandle) -> Value {
    let game = controller_game(app).unwrap_or_default();
    let all = setting(app, "padLayouts");
    let id = game["id"].as_str();
    let mut layouts = active_layouts(&all, id);
    for family in ["ps", "xbox"] {
        if layouts[family].is_object() {
            layouts[family]["perGame"] = json!(id.is_some_and(|k| all["games"][k][family].is_object()));
        }
    }
    json!({ "layouts": layouts, "realOverride": real_controller_game(app).is_some(), "requestedMode": mode_for(app, &game) })
}

#[test]
fn controller_layouts_follow_game_and_physical_family() {
    let all = json!({
        "ps": { "left": { "inner": 3 } },
        "xbox": { "left": { "inner": 6 } },
        "games": { "a": { "ps": { "disabled": true } }, "b": { "xbox": {} } }
    });
    let defaults = active_layouts(&all, None);
    assert_eq!(defaults, active_layouts(&all, Some("other")));
    assert_eq!(active_layouts(&all, Some("a")), json!({"ps":{"disabled":true}, "xbox":all["xbox"]}));
    assert_eq!(active_layouts(&all, Some("b")), json!({"ps":all["ps"], "xbox":{}}));
    assert_eq!(active_layouts(&Value::Null, Some("a")), json!({"ps":null,"xbox":null}));
}

/// A game is being started: its controller choice counts for 90 s.
pub fn note_launching(app: &AppHandle, id: &str) {
    *launcher(app).controller.launching_pad.lock().unwrap() = Some((id.to_string(), now_ms() + 90000));
}

/// Drop a failed or finished game's override during the 90 s startup grace period.
pub fn clear_launching(app: &AppHandle, id: &str) {
    let l = launcher(app);
    let mut pad = l.controller.launching_pad.lock().unwrap();
    if pad.as_ref().is_some_and(|(game, _)| game == id) {
        *pad = None;
        drop(pad);
        apply_emulation(app);
    }
}

pub fn apply_emulation(app: &AppHandle) {
    let l = launcher(app);
    let config = pad_config(app);
    if let Some(a) = l.system.passthrough_args.lock().unwrap().as_mut() {
        a["mode"] = config["mode"].clone();
        a["layouts"] = config["layouts"].clone();
    }
    if !l.controller.enabled.load(Ordering::SeqCst) {
        return;
    }
    {
        let mut applied = l.controller.applied_emulation.lock().unwrap();
        if applied.as_ref() == Some(&config) {
            return;
        }
        *applied = Some(config.clone());
    }
    let sys = l.system.clone();
    tauri::async_runtime::spawn(async move {
        let _ = sys.request("passthroughConfig", config, 8000).await;
    });
}

/// At startup, right away (see main.rs).
pub fn start_passthrough(app: &AppHandle) {
    let l = launcher(app);
    if truthy(&setting(app, "controllerPassthrough")) {
        l.controller.starting.store(true, Ordering::SeqCst);
        let sys = l.system.clone();
        tauri::async_runtime::spawn(async move { if let Err(e) = sys.keep_pad_forward(true).await { eprintln!("[controller] {e}"); } });
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        apply_passthrough(&app, true).await;
    });
}

pub async fn apply_passthrough(app: &AppHandle, force: bool) -> Value {
    let l = launcher(app);
    let on = truthy(&setting(app, "controllerPassthrough"));
    let real = if on { real_controller_game(app) } else { None };
    let want = on && real.is_none();
    {
        let mut prev = l.controller.want.lock().unwrap();
        if !force && *prev == Some(want) {
            drop(prev);
            apply_emulation(app);
            return l.controller.state.lock().unwrap().clone();
        }
        *prev = Some(want);
    }
    let rate = |k: &str| crate::util::num(&setting(app, k)) as i64;
    let config = pad_config(app);
    let args = json!({ "value": want, "muted": overlay::visible(app) || main_active(app), "mode": config["mode"], "layouts": config["layouts"], "rateUsb": rate("padRateUsb"), "rateBt": rate("padRateBt"), "gain": vibration_gain(app) });
    *l.controller.applied_emulation.lock().unwrap() = Some(config);
    *l.system.passthrough_args.lock().unwrap() = want.then(|| args.clone());
    let mut st = l.system.request("passthrough", args, 15000).await.unwrap_or_else(|e| json!({ "enabled": false, "error": e }));
    if let Some(g) = real {
        if let Value::Object(m) = &mut st {
            m.insert("realGame".into(), g["name"].clone());
        }
    }
    let enabled = truthy(&st["enabled"]);
    l.controller.enabled.store(enabled, Ordering::SeqCst);
    if enabled { apply_emulation(app); }
    *l.controller.state.lock().unwrap() = st.clone();
    l.controller.starting.store(false, Ordering::SeqCst);
    if let Err(e) = l.system.keep_pad_forward(enabled || l.controller.fallback.load(Ordering::SeqCst)).await {
        report_input_error(app, &e);
    }
    send(app, "passthrough:state", st.clone());
    *l.controller.last_mute.lock().await = None;
    if let Err(e) = sync_mute(app).await {
        report_input_error(app, &e);
    }
    st
}

pub fn report_input_error(app: &AppHandle, error: &str) {
    eprintln!("[controller] {error}");
    send(app, "notify", json!({"title":"Controller input","body":error,"icon":"gamepad","kind":"controller","error":true}));
}

pub fn update_passthrough_mute(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = sync_mute(&app).await {
            report_input_error(&app, &e);
        }
    });
}

/// A new menu may already own the controller by the time the helper replies.
/// Recompute ownership on both attempts instead of forcing an unmute.
pub async fn restore_input(app: &AppHandle) {
    if let Err(e) = sync_mute(app).await {
        report_input_error(app, &e);
        update_passthrough_mute(app);
    }
}

// A pending write is not an acknowledgement. Serialize focus changes with
// menu transitions and sample the latest desired state inside the lock.
pub async fn sync_mute(app: &AppHandle) -> Result<(), String> {
    let l = launcher(app);
    let mut last = l.controller.last_mute.lock().await;
    if !l.controller.enabled.load(Ordering::SeqCst) {
        *last = None;
        return Ok(());
    }
    let muted = overlay::visible(app) || main_active(app);
    // The bridge replays these settings if syshelper restarts mid-menu.
    if let Some(args) = l.system.passthrough_args.lock().unwrap().as_mut() {
        args["muted"] = Value::Bool(muted);
    }
    if *last == Some(muted) {
        return Ok(());
    }
    *last = None;
    let action = if muted { "block game input" } else { "restore game input" };
    let result = l.system.request("passthroughMute", json!({ "value": muted }), 2000).await;
    if crate::debug::on() {
        crate::debug::note("controller", json!({ "operation": "passthroughMute", "muted": muted, "confirmed": matches!(result, Ok(Value::Bool(true))) }));
    }
    match result {
        Ok(Value::Bool(true)) => {
            *last = Some(muted);
            Ok(())
        }
        Ok(_) => Err(format!("The virtual controller did not confirm it could {action}.")),
        Err(e) => Err(format!("Couldn't {action}: {e}")),
    }
}

/// Settings › Accessories › Controllers › Vibration Intensity, as a gain (the
/// PS5's Strong / Medium / Weak). The launcher's menus scale their own
/// haptics and rumble by it; with controller passthrough the helper scales
/// the games' haptics and rumble on the real pad too.
pub fn vibration_gain(app: &AppHandle) -> f64 {
    match setting(app, "vibrationIntensity").as_str() {
        Some("strong") => 1.0,
        Some("medium") => 0.6,
        _ => 0.3,
    }
}

pub fn apply_gain(app: &AppHandle) {
    let l = launcher(app);
    let gain = vibration_gain(app);
    if let Some(a) = l.system.passthrough_args.lock().unwrap().as_mut() {
        a["gain"] = json!(gain);
    }
    let sys = l.system.clone();
    tauri::async_runtime::spawn(async move {
        let _ = sys.request("padGain", json!({ "value": gain }), 8000).await;
    });
}

/// HidHide and VIIPER's driver (usbip-win2) are both installed: what Block
/// Controller in Games needs.
pub fn blocking_drivers_installed() -> bool {
    let hklm = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE);
    ["HidHide", "usbip2_ude"].iter().all(|s| hklm.open_subkey(format!(r"SYSTEM\CurrentControlSet\Services\{s}")).is_ok())
}

pub fn apply_rates(app: &AppHandle) {
    let l = launcher(app);
    let usb = crate::util::num(&setting(app, "padRateUsb")) as i64;
    let bt = crate::util::num(&setting(app, "padRateBt")) as i64;
    if let Some(a) = l.system.passthrough_args.lock().unwrap().as_mut() {
        a["rateUsb"] = json!(usb);
        a["rateBt"] = json!(bt);
    }
    let sys = l.system.clone();
    tauri::async_runtime::spawn(async move {
        let _ = sys.request("passthroughRate", json!({ "usb": usb, "bt": bt }), 8000).await;
    });
}

/// live: straight from the helper (its output counters), not the last state it announced.
pub async fn status(app: &AppHandle, live: bool) -> Value {
    let st = launcher(app).controller.state.lock().unwrap().clone();
    if !live && truthy(&st) {
        return st;
    }
    launcher(app).system.request("passthroughStatus", json!({}), 3000).await.unwrap_or(Value::Null)
}

pub async fn set_fallback(app: &AppHandle, on: bool) -> Result<(), String> {
    let l = launcher(app);
    l.controller.fallback.store(on, Ordering::SeqCst);
    let keep = l.controller.enabled.load(Ordering::SeqCst) || on;
    l.system.keep_pad_forward(keep).await
}

/// refresh: read firmware and MAC from the controllers again.
pub async fn dualsense_info(app: &AppHandle, refresh: bool) -> Value {
    let l = launcher(app);
    let cur = l.controller.dualsense.lock().unwrap().clone();
    if !refresh && cur.as_array().is_some_and(|a| !a.is_empty()) {
        return cur;
    }
    let got = l.system.request("dualsenseInfo", json!({ "refresh": refresh }), 5000).await.ok().filter(truthy);
    let v = got.unwrap_or(if cur.is_null() { json!([]) } else { cur });
    *l.controller.dualsense.lock().unwrap() = v.clone();
    v
}

/// Right before a Switch game starts: the players get the controllers chosen
/// in Settings › Library › Emulators, as the emulator will see them (with
/// controller passthrough, the launcher's virtual pads). Returns a note for
/// players whose controller isn't there.
pub async fn apply_switch_players(app: &AppHandle, g: &Value) -> Result<Option<String>, String> {
    let platform = g["platform"].as_str().unwrap_or("");
    let conf = setting(app, "emulators")[platform].clone();
    let exe = conf["exe"].as_str().unwrap_or("").to_string();
    if exe.is_empty() {
        return Ok(None);
    }
    let wanted = conf["players"].as_array().cloned().unwrap_or_default();
    if !wanted.iter().any(truthy) {
        return Ok(None);
    }
    let info = emulators::detect_switch(&exe).await;
    let Some(user_dir) = info["userDir"].as_str().filter(|d| !d.is_empty()).map(str::to_string) else { return Ok(None) };
    // Running already: it would write its own settings back over these when it closes.
    let base = crate::util::basename(&exe);
    if crate::winapi::processes().iter().any(|(_, _, n)| n.eq_ignore_ascii_case(&base)) {
        return Ok(Some("The emulator was already open, so its players weren’t changed.".into()));
    }
    let l = launcher(app);
    let pads = emulators::describe_pads(&l.system.request("gamepads", json!({}), 4000).await.unwrap_or(json!([])));
    let pass = (truthy(&setting(app, "controllerPassthrough")) && l.controller.enabled.load(Ordering::SeqCst) && g["controllerMode"] != "real").then(|| emulation_for(app));
    let mut players = serde_json::Map::new();
    let mut ports: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    let mut missing = 0;
    for (n, w) in wanted.iter().enumerate() {
        if !truthy(w) {
            continue;
        }
        if w == "off" {
            players.insert(n.to_string(), json!("off"));
            continue;
        }
        let Some(pad) = pads.as_array().and_then(|a| a.iter().find(|p| p["id"] == w["id"])) else {
            missing += 1;
            continue;
        };
        let guid = emulators::eden_guid(pad, pass.as_deref());
        let port = ports.get(&guid).copied().unwrap_or(0);
        ports.insert(guid.clone(), port + 1);
        players.insert(n.to_string(), json!({ "guid": guid, "port": port }));
    }
    emulators::write_switch_players(&user_dir, &Value::Object(players)).await?;
    Ok((missing > 0).then(|| "A player’s controller isn’t connected, so the emulator’s own setting is used for that player.".to_string()))
}

/// Right before a game of one of the other emulators (emus.rs) starts: Kyty
/// gets its start script, and the players get the controllers chosen in the
/// emulator's page, as the emulator will see them (XInput slots, PlayStation
/// pads by number, SDL's order). Returns a note to show, if any.
pub async fn prepare_emu_launch(app: &AppHandle, g: &Value) -> Result<Option<String>, String> {
    let id = g["emu"].as_str().unwrap_or("").to_string();
    let conf = setting(app, "emulators")[&id].clone();
    let exe = conf["exe"].as_str().unwrap_or("").to_string();
    if exe.is_empty() {
        return Ok(None);
    }
    if id == "kyty" {
        let dir = g["path"].as_str().unwrap_or("").to_string();
        let (e, c) = (exe.clone(), conf.clone());
        tauri::async_runtime::spawn_blocking(move || emus::write_kyty_script(&e, &c, &dir)).await.map_err(|e| e.to_string())??;
    }
    let max = emus::max_players(&id);
    let wanted = conf["players"].as_array().cloned().unwrap_or_default();
    if max == 0 || !wanted.iter().take(max).any(truthy) {
        return Ok(None);
    }
    let info = emus::detect(&id, &exe).await;
    let Some(user_dir) = info["userDir"].as_str().filter(|d| !d.is_empty()).map(str::to_string) else { return Ok(None) };
    let base = crate::util::basename(&exe);
    if crate::winapi::processes().iter().any(|(_, _, n)| n.eq_ignore_ascii_case(&base)) {
        return Ok(Some("The emulator was already open, so its players weren’t changed.".into()));
    }
    let l = launcher(app);
    let pads = emulators::describe_pads(&l.system.request("gamepads", json!({}), 4000).await.unwrap_or(json!([])));
    let pads = pads.as_array().cloned().unwrap_or_default();
    let pass = (truthy(&setting(app, "controllerPassthrough")) && l.controller.enabled.load(Ordering::SeqCst) && g["controllerMode"] != "real").then(|| emulation_for(app));
    // A DualShock 4 output uses HID even for a physical XInput controller.
    let seat_of = |i: usize| -> emus::Seat {
        let is_x = |p: &Value| match pass.as_deref() {
            Some("dualshock4") => false,
            Some("xbox360") => true,
            _ => p["kind"] != "ps",
        };
        let ps_kind = |p: &Value| -> &'static str {
            match pass.as_deref() {
                Some("dualshock4") => "dualshock4",
                Some(_) => "dualsense",
                None if matches!(crate::util::num(&p["pid"]) as u64, 0x0ce6 | 0x0df2) => "dualsense",
                None => "dualshock4",
            }
        };
        let p = &pads[i];
        let xinput = is_x(p);
        let kind = if xinput { "" } else { ps_kind(p) };
        let index = pads[..i].iter().filter(|q| is_x(q) == xinput && (xinput || ps_kind(q) == kind)).count();
        emus::Seat { xinput, ps: kind, index, sdl: i }
    };
    let mut players = Vec::new();
    let mut missing = 0;
    for (n, w) in wanted.iter().enumerate().take(max) {
        if !truthy(w) {
            continue;
        }
        if w == "off" {
            players.push((n, None));
            continue;
        }
        match pads.iter().position(|p| p["id"] == w["id"]) {
            Some(i) => players.push((n, Some(seat_of(i)))),
            None => missing += 1,
        }
    }
    let id2 = id.clone();
    tauri::async_runtime::spawn_blocking(move || emus::write_players(&id2, &user_dir, &players)).await.map_err(|e| e.to_string())??;
    Ok((missing > 0).then(|| "A player’s controller isn’t connected, so the emulator’s own setting is used for that player.".to_string()))
}

#[allow(dead_code)]
pub async fn sleep_ms(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}
