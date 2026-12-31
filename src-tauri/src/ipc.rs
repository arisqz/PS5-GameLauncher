//! One entry point for every `window.api` call (see renderer/js/bridge.js).
//! Channels keep the Electron names from main/main.js, so each handler there
//! has its counterpart here.

use crate::ipc_common::{arg, arg_str, s_or_empty, save_settings, settings_changed};
use crate::util::NoWindow;
use crate::util::{now_ms, send, truthy};
use crate::{controller, emulators, files, games, launcher, library, obs, overlay, setting, sgdb, steamdownloads, steamfriends, storage, updater, winapi, ytdlp};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;
use tauri::{AppHandle, Manager};

fn info(app: &AppHandle) -> Value {
    let i = library::info(app);
    json!({
        "sgdb": sgdb::access(setting(app, "sgdbKey").as_str().unwrap_or("")).is_some(),
        "sgdbBuiltin": sgdb::proxy().is_some(),
        "steam": i.steam,
        "epic": i.epic,
        "xbox": i.xbox,
        "ubisoft": i.ubisoft,
        "gog": i.gog,
        "excluded": library::excluded_count(app),
    })
}

fn capture_length(s: &Value) -> String {
    let n = crate::util::js_round(crate::util::num(s));
    let m = n / 60;
    if m != 0 {
        if n % 60 != 0 {
            format!("{m} min {} s", n % 60)
        } else {
            format!("{m} min")
        }
    } else {
        format!("{n} s")
    }
}

fn capture_note(app: &AppHandle, n: Value) {
    let mut out = json!({ "icon": "camera", "kind": "capture" });
    if let (Value::Object(o), Value::Object(m)) = (&mut out, n) {
        for (k, v) in m {
            o.insert(k, v);
        }
    }
    send(app, "notify", out);
}

/// The newest capture, for the quick menu's card (both windows).
fn capture_saved(app: &AppHandle, mut n: Value) {
    n["time"] = json!(now_ms());
    *launcher(app).last_capture.lock().unwrap() = n.clone();
    send(app, "capture:saved", n);
}

pub async fn dispatch(app: AppHandle, from: String, channel: &str, args: Vec<Value>) -> Result<Value, String> {
    let l = launcher(&app);
    match channel {
        /* ---------------- State and settings ---------------- */
        "state:get" => {
            let mut i = info(&app);
            for (k, v) in [
                ("version", json!(app.package_info().version.to_string())),
                ("webview", json!(tauri::webview_version().unwrap_or_default())),
                ("platform", json!(format!("win32 {}", winapi::os_version()))),
                ("dataDir", json!(l.dirs.data.to_string_lossy())),
                // Started by Windows at sign-in (Settings › System › Startup).
                ("autostart", json!(crate::startup::launched_by_windows())),
            ] {
                i[k] = v;
            }
            let window = if app.get_webview_window("main").is_some() { games::window_state(&app) } else { Value::Null };
            Ok(json!({
                "window": window,
                "settings": l.settings.lock().unwrap().data.clone(),
                "games": library::games_value(&app),
                "running": l.monitor.list(),
                "info": i,
            }))
        }
        "profile:steamOpen" => { winapi::open_external("steam://open/main"); Ok(Value::Null) }
        "info:get" => Ok(info(&app)),
        "gpu:getPreference" => crate::gpu::gpu_preference(None),
        "gpu:setPreference" => crate::gpu::gpu_preference(Some(&arg(&args, 0))),
        "settings:set" => {
            let patch = arg(&args, 0);
            let (prev, saved) = {
                let mut s = l.settings.lock().unwrap();
                let prev = s.data.clone();
                s.merge(&patch);
                let startup = ["launchAtStartup", "xboxModeStartup"].iter().any(|k| prev[*k] != s.data[*k]);
                if startup {
                    if s.data["xboxModeStartup"] == true && prev["xboxModeStartup"] != true {
                        if let Err(e) = crate::gaming::listen(true) {
                            s.data = prev;
                            return Err(e);
                        }
                    }
                    if let Err(e) = crate::startup::set(&s.data) {
                        if prev["xboxModeStartup"] != true { let _ = crate::gaming::listen(false); }
                        s.data = prev;
                        return Err(format!("Couldn't update Windows startup: {e}"));
                    }
                }
                if let Err(e) = s.save() {
                    if startup {
                        let _ = crate::startup::set(&prev);
                        let _ = crate::gaming::listen(prev["xboxModeStartup"] == true);
                        s.data = prev;
                        return Err(format!("Couldn't save startup settings: {e}"));
                    }
                    if patch.get("profiles").is_some() {
                        s.data = prev;
                        return Err(format!("Could not save your profile. {e}"));
                    }
                }
                (prev, s.data.clone())
            };
            if prev["profileSteamId64"] != saved["profileSteamId64"] {
                steamfriends::profile_changed(&app);
            }
            // Keep the other window (launcher <-> overlay) in sync.
            for label in ["main", "overlay"] {
                if label != from {
                    crate::util::send_to(&app, label, "settings:changed", &saved);
                }
            }
            let has = |k: &str| patch.get(k).is_some();
            if has("captureDir") {
                crate::protocol::remap_folders(&app);
            }
            if has("debugMode") || has("debugHud") || has("debugTrace") {
                crate::debug::apply(&app);
            }
            if has("overlayHotkey") {
                controller::apply_hotkey(&app);
            }
            if has("pauseGames") {
                games::schedule_pause(&app);
            }
            if patch.as_object().is_some_and(|p| p.keys().any(|k| k.starts_with("capture"))) {
                let a = app.clone();
                tauri::async_runtime::spawn(async move { obs::on_settings(&a).await });
                controller::apply_capture_button(&app);
            }
            if has("controllerPassthrough") {
                let a = app.clone();
                tauri::async_runtime::spawn(async move {
                    controller::apply_passthrough(&a, true).await;
                });
            } else if has("passthroughEmulation") || has("padLayouts") {
                controller::apply_emulation(&app);
            }
            if has("padRateUsb") || has("padRateBt") {
                controller::apply_rates(&app);
            }
            if has("vibrationIntensity") {
                controller::apply_gain(&app);
            }
            if let Some(fs) = patch.get("fullscreen") {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.set_fullscreen(truthy(fs));
                    send(&app, "window:state", json!({ "fullscreen": truthy(fs), "focused": games::main_focused(&app) }));
                }
            }
            if prev["xboxModeStartup"] != saved["xboxModeStartup"] {
                if saved["xboxModeStartup"] != true { crate::gaming::listen(false)?; }
                crate::gaming::refresh_window(&app);
            }
            if ["scanSteam", "scanEpic", "scanXbox", "scanUbisoft", "scanGog", "steamOwned", "epicOwned"].iter().any(|k| patch.get(*k).is_some_and(|v| Some(v) != prev.get(*k))) {
                let a = app.clone();
                tauri::async_runtime::spawn(async move {
                    library::scan(&a, true).await;
                });
            }
            Ok(saved)
        }

        // Epic Games through Legendary (legendary.rs): Settings › Users and Accounts.
        "legendary:state" => Ok(crate::legendary::state(&app).await),
        "legendary:install" => {
            crate::legendary::install_tool(&app).await?;
            Ok(crate::legendary::state(&app).await)
        }
        "legendary:login" => crate::legendary::login(&app, &s_or_empty(&arg(&args, 0))).await,
        "legendary:logout" => {
            crate::legendary::logout(&app).await?;
            Ok(crate::legendary::state(&app).await)
        }
        "legendary:refresh" => {
            let a = app.clone();
            tauri::async_runtime::spawn(async move { crate::legendary::refresh_library(&a).await });
            Ok(Value::Null)
        }
        // The Xbox library through Microsoft sign-in (xboxlive.rs).
        "xbox:state" => Ok(crate::xboxlive::state(&app).await),
        "xbox:loginUrl" => crate::xboxlive::login_url(&app),
        "xbox:login" => crate::xboxlive::login(&app, &s_or_empty(&arg(&args, 0)), &s_or_empty(&arg(&args, 1))).await,
        "xbox:deviceStart" => crate::xboxlive::device_start(&app).await,
        "xbox:deviceCancel" => {
            crate::xboxlive::device_cancel(&app);
            Ok(Value::Null)
        }
        "xbox:logout" => {
            crate::xboxlive::logout(&app).await?;
            Ok(crate::xboxlive::state(&app).await)
        }
        "xbox:refresh" => {
            let a = app.clone();
            tauri::async_runtime::spawn(async move { crate::xboxlive::refresh_library(&a).await });
            Ok(Value::Null)
        }
        "ytdlp:state" => Ok(ytdlp::state(&app).await),
        "ytdlp:install" => {
            ytdlp::install(&app).await?;
            Ok(ytdlp::state(&app).await)
        }
        "ytdlp:remove" => {
            ytdlp::remove(&app).await;
            Ok(ytdlp::state(&app).await)
        }
        /* ---------------- The launcher's file browser ---------------- */
        "fs:places" => {
            let drives = storage::drives(&app).await;
            Ok(files::places(&drives))
        }
        "fs:icon" => {
            let f = s_or_empty(&arg(&args, 0));
            Ok(tauri::async_runtime::spawn_blocking(move || files::icon_of(&f)).await.ok().flatten().map(Value::String).unwrap_or(Value::Null))
        }
        "fs:showInExplorer" => {
            let p = s_or_empty(&arg(&args, 0));
            match files::kind(&p) {
                Some("file") => winapi::show_in_folder(&crate::util::resolve(&p)),
                Some("dir") => winapi::open_path(&crate::util::resolve(&p)),
                _ => {}
            }
            Ok(Value::Null)
        }
        "fs:open" => {
            let p = s_or_empty(&arg(&args, 0));
            Ok(if files::kind(&p) == Some("file") {
                winapi::open_path(&crate::util::resolve(&p));
                json!("")
            } else {
                json!("not a file")
            })
        }

        /* ---------------- Emulators ---------------- */
        "emulators:pads" => Ok(emulators::describe_pads(&l.system.request("gamepads", json!({}), 4000).await.unwrap_or(json!([])))),
        // The emulator's own window (its settings, its own game list).
        "emulators:open" => {
            let id = arg_str(&args, 0);
            let mut exe = setting(&app, "emulators")[&id]["exe"].as_str().unwrap_or("").to_string();
            if id == "kyty" {
                let gui = crate::util::join(&[&crate::util::dirname(&exe), "launcher.exe"]);
                if std::path::Path::new(&gui).is_file() {
                    exe = gui;
                }
            }
            if exe.is_empty() {
                return Err("No emulator set up".into());
            }
            std::process::Command::new(&exe).current_dir(crate::util::dirname(&exe)).spawn().map_err(|e| e.to_string())?;
            Ok(json!(true))
        }
        /* ---------------- Running games ---------------- */
        "game:launch" => games::launch(&app, &arg_str(&args, 0)).await,
        "game:launchCancel" => {
            games::stop_watch(&app);
            Ok(Value::Null)
        }
        "games:running" => Ok(l.monitor.list()),
        "game:continue" => Ok(games::continue_game(&app, &arg_str(&args, 0)).await),
        "game:frame" => Ok(games::frame(&app, &arg_str(&args, 0)).await),
        "game:close" => Ok(json!(games::close(&app, &arg_str(&args, 0), from == "overlay").await)),

        /* ---------------- In-game overlay ---------------- */
        "tv:state" if from == "main" => {
            crate::tv::OPEN.store(arg(&args, 0) == true, std::sync::atomic::Ordering::Release);
            Ok(Value::Null)
        }
        "tv:close" if from == "overlay" => {
            crate::util::send_to(&app, "main", "tv:close", Value::Null);
            Ok(Value::Null)
        }
        "overlay:closed" => {
            // (Its menu closed because something opens in the launcher: that hides it.)
            if !overlay::leaving(&app) {
                overlay::hide_now(&app, true).await;
            }
            Ok(Value::Null)
        }
        "overlay:navigate" => {
            let nav = arg(&args, 0);
            if nav.is_object() {
                overlay::navigate(&app, nav).await;
            }
            Ok(Value::Null)
        }
        "overlay:left" => {
            overlay::done(&app, arg(&args, 0).as_u64()).await;
            Ok(Value::Null)
        }
        "overlay:covered" => {
            overlay::set_covered(&app, arg(&args, 0).as_u64());
            Ok(Value::Null)
        }
        "overlay:backdrop" => {
            overlay::set_backdrop_up(&app);
            Ok(Value::Null)
        }
        // The launcher has drawn what came from the menu: the menu can go.
        "launcher:drawn" => {
            overlay::left(&app, arg(&args, 0).as_u64()).await;
            Ok(Value::Null)
        }
        "overlay:toggle" => {
            overlay::toggle(&app, json!({ "running": l.monitor.list() })).await;
            Ok(Value::Null)
        }
        "notify:popup" => {
            let n = arg(&args, 0);
            if !n.is_object() {
                return Ok(Value::Null);
            }
            let s = |k: &str, d: &str| if truthy(&n[k]) { crate::util::js_str(&n[k]) } else { d.to_string() };
            let dur = crate::util::num(&n["duration"]);
            let payload = json!({
                "title": s("title", ""), "body": s("body", ""), "icon": s("icon", "bell"),
                "image": if truthy(&n["image"]) { json!(crate::util::js_str(&n["image"])) } else { Value::Null },
                "art": if truthy(&n["art"]) { json!(crate::util::js_str(&n["art"])) } else { Value::Null },
                "template": match n["template"].as_str() { Some(t @ ("A" | "B")) => json!(t), _ => Value::Null },
                "interactive": n["interactive"].as_bool().map(Value::Bool).unwrap_or(Value::Null),
                "error": n["error"].as_bool() == Some(true),
                "duration": (if dur != 0.0 { dur } else { 5000.0 }).min(20000.0),
                "kind": s("kind", "system"),
            });
            overlay::popup(&app, payload).await;
            Ok(Value::Null)
        }

        /* ---------------- Controller ---------------- */
        "pad:fallback" => {
            controller::set_fallback(&app, truthy(&arg(&args, 0))).await?;
            Ok(Value::Null)
        }
        // live: straight from the helper (its output counters), not the last state it announced.
        "passthrough:status" => Ok(controller::status(&app, truthy(&arg(&args, 0))).await),
        "pad:preview" => Ok(l.system.request("padPreview", json!({ "family": arg(&args, 0), "layouts": arg(&args, 1) }), 1500).await.unwrap_or(Value::Null)),
        "dualsense:info" => Ok(controller::dualsense_info(&app, truthy(&arg(&args, 0))).await),
        // The PS5's menu haptics on the DualSense pressed last ({ name, pcm?, gain? }; see renderer/js/haptics.js).
        "pad:haptic" => Ok(l.system.request("padHaptic", arg(&args, 0), 3000).await.unwrap_or(Value::Null)),

        /* ---------------- Captures (OBS) ---------------- */
        "capture:last" => Ok(l.last_capture.lock().unwrap().clone()),
        "capture:state" => Ok(obs::public_state(&app)),
        "capture:encoders" => Ok(obs::encoder_info(&app).await),
        "capture:list" => Ok(obs::list(&app).await),
        // One file, or several (Media Gallery › Select Media).
        "capture:delete" => {
            let f = arg(&args, 0);
            match f.as_array() {
                None => obs::remove(&app, &f).await.map(Value::Bool),
                Some(list) => {
                    let mut n = 0;
                    for x in list {
                        if obs::remove(&app, x).await.unwrap_or(false) {
                            n += 1;
                        }
                    }
                    Ok(json!(n))
                }
            }
        }
        "capture:favorite" => Ok(json!(obs::set_favorite(&app, &arg(&args, 0), truthy(&arg(&args, 1))))),
        // The captures folder (made if needed), for the file browser.
        "capture:dir" => {
            let d = obs::dir(&app);
            let _ = tokio::fs::create_dir_all(&d).await;
            Ok(json!(d.to_string_lossy()))
        }
        "capture:pickDir" => {
            let d = arg_str(&args, 0);
            if files::kind(&d) != Some("dir") {
                return Ok(Value::Null);
            }
            let d = crate::util::resolve(&d);
            save_settings(&app, |s| s["captureDir"] = json!(d));
            crate::protocol::remap_folders(&app);
            settings_changed(&app);
            let a = app.clone();
            tauri::async_runtime::spawn(async move { obs::on_settings(&a).await });
            Ok(json!(d))
        }
        "capture:open" => {
            controller::on_share(&app);
            Ok(Value::Null)
        }
        "capture:action" => {
            let kind = arg_str(&args, 0);
            let game = obs::public_state(&app)["game"].as_str().unwrap_or("").to_string();
            let r: Result<Value, String> = match kind.as_str() {
                "clip" => obs::save_clip(&app).await.inspect(|c| {
                    let body = if truthy(&c["seconds"]) { format!("{game} · {}", capture_length(&c["seconds"])) } else { game.clone() };
                    capture_note(&app, json!({ "title": "Recent gameplay saved", "body": body, "image": c["thumbUrl"], "icon": "clipRecent" }));
                    capture_saved(&app, json!({ "kind": "clip", "title": "Recent gameplay saved", "game": game, "image": c["thumbUrl"], "url": c["url"] }));
                }),
                "screenshot" => obs::screenshot(&app).await.inspect(|c| {
                    capture_note(&app, json!({ "title": "Screenshot saved", "body": game, "image": c["url"], "icon": "camera" }));
                    capture_saved(&app, json!({ "kind": "screenshot", "title": "Screenshot saved", "game": game, "image": c["url"], "url": c["url"] }));
                }),
                "record" => obs::toggle_recording(&app).await.inspect(|r| {
                    if r["started"] == true {
                        capture_note(&app, json!({ "title": "Recording started", "body": game, "icon": "record" }));
                    } else {
                        let c = &r["capture"];
                        let body = if truthy(&c["seconds"]) { format!("{game} · {}", capture_length(&c["seconds"])) } else { game.clone() };
                        capture_note(&app, json!({ "title": "Recording saved", "body": body, "image": c["thumbUrl"], "icon": "record" }));
                        capture_saved(&app, json!({ "kind": "recording", "title": "Recording saved", "game": game, "image": c["thumbUrl"], "url": c["url"] }));
                    }
                }),
                _ => return Ok(Value::Null),
            };
            if let Err(e) = &r {
                let title = match kind.as_str() {
                    "clip" => "Couldn't save the clip",
                    "screenshot" => "Couldn't take the screenshot",
                    _ => "Couldn't record",
                };
                capture_note(&app, json!({ "title": title, "body": e, "icon": "info", "error": true }));
            }
            r
        }

        /* ---------------- Media, volume, displays, Bluetooth (helper) ---------------- */
        "sys:available" => Ok(json!(l.system.available())),
        "sys:media" => l.system.media(&s_or_empty(&arg(&args, 0)), &arg_str(&args, 1)).await,
        "sys:mediaPlaying" => Ok(l.system.request("mediaPlaying", json!({}), 3000).await.unwrap_or(json!(false))),
        "sys:mediaCmd" => {
            let v = arg(&args, 2);
            l.system.request("mediaCmd", json!({ "app": s_or_empty(&arg(&args, 0)), "action": arg(&args, 1), "value": if truthy(&v) { v } else { json!(0) } }), 8000).await
        }
        "sys:volume" => l.system.request("volume", json!({}), 8000).await,
        "sys:setVolume" => Ok(l.system.set_volume(crate::util::num(&arg(&args, 0))).await),
        "sys:setMute" => l.system.request("setMute", json!({ "value": truthy(&arg(&args, 0)) }), 8000).await,
        "sys:setAppVolume" => Ok(l.system.set_app_volume(&s_or_empty(&arg(&args, 0)), crate::util::num(&arg(&args, 1))).await),
        "sys:setAppMute" => l.system.request("setAppMute", json!({ "app": s_or_empty(&arg(&args, 0)), "value": truthy(&arg(&args, 1)) }), 8000).await,
        "sys:audioOutputs" => l.system.request("audioOutputs", json!({}), 8000).await,
        "sys:setAudioOutput" => l.system.request("setAudioOutput", json!({ "device": s_or_empty(&arg(&args, 0)) }), 8000).await,
        "sys:audioInputs" => l.system.request("audioInputs", json!({}), 8000).await,
        "sys:setAudioInput" => l.system.request("setAudioInput", json!({ "device": s_or_empty(&arg(&args, 0)) }), 8000).await,
        "sys:brightness" => l.system.request("brightness", json!({}), 15000).await,
        "sys:setBrightness" => {
            let index = match arg(&args, 1) {
                Value::Number(n) => n.as_i64().unwrap_or(-1),
                _ => -1,
            };
            Ok(l.system.set_brightness(crate::util::num(&arg(&args, 0)), index).await)
        }
        "network:status" => Ok(crate::network::status()),
        "network:wifi" => {
            let request = args.into_iter().next().unwrap_or_default();
            tauri::async_runtime::spawn_blocking(move || crate::network::wifi(request)).await.map_err(|_| "Wi-Fi request failed.")?
        }
        "sys:guide" => {
            let disable = arg_str(&args, 0);
            tauri::async_runtime::spawn_blocking(move || crate::guide::check(&disable)).await.map_err(|_| "Could not check the Guide button.")?
        }
        "sys:nightLight" => l.system.request("readWindowsNightLight", json!({}), 8000).await,
        "sys:setNightLight" => l.system.request("setWindowsNightLight", json!({ "value": arg(&args, 0) }), 8000).await,
        "sys:hdr" => l.system.request("hdr", json!({}), 8000).await,
        "sys:setHdr" => {
            let index = match arg(&args, 1) {
                Value::Number(n) if n.is_i64() => n.as_i64().unwrap(),
                _ => -1,
            };
            l.system.request("setHdr", json!({ "value": truthy(&arg(&args, 0)), "index": index }), 15000).await
        }
        "bt:state" => l.system.request("bt", json!({}), 20000).await,
        "bt:radio" => l.system.request("btRadio", json!({ "value": truthy(&arg(&args, 0)) }), 20000).await,
        "bt:connect" => {
            let cmd = if truthy(&arg(&args, 1)) { "btConnect" } else { "btDisconnect" };
            l.system.request(cmd, json!({ "address": arg(&args, 0) }), 15000).await
        }
        "bt:pair" => l.system.request("btPair", json!({ "device": arg(&args, 0) }), 70000).await,
        "bt:unpair" => l.system.request("btUnpair", json!({ "device": arg(&args, 0) }), 35000).await,
        "bt:scan" => {
            let cmd = match arg_str(&args, 0).as_str() {
                "start" => "btScanStart",
                "stop" => "btScanStop",
                _ => "btScan",
            };
            l.system.request(cmd, json!({}), 10000).await
        }

        /* ---------------- Updates, friends, Discord ---------------- */
        "update:state" => Ok(updater::public_state(&app)),
        "update:check" => Ok(updater::check(&app).await),
        "update:download" => updater::download(&app).await,
        "update:install" => updater::install(&app),
        "steamfriends:get" => Ok(steamfriends::get(&app, &arg(&args, 0)).await),
        "steamfriends:setKey" => steamfriends::set_key(&app, &arg(&args, 0)).await,
        "steamfriends:forget" => Ok(steamfriends::forget(&app)),
        "steamfriends:open" => steamfriends::open(&app, &arg_str(&args, 0), &arg(&args, 1)).await,
        "spotify:state" => Ok(l.spotify.public_state()),
        "spotify:setup" => crate::spotify::setup(&app, &arg(&args, 0)),
        "spotify:connect" => Ok(crate::spotify::connect(&app).await),
        "spotify:disconnect" => Ok(crate::spotify::disconnect(&app)),
        "spotify:forget" => Ok(crate::spotify::forget(&app)),
        "spotify:playlists" => crate::spotify::playlists(&app, arg(&args, 0).as_u64().unwrap_or(0).min(1_000_000)).await,
        "spotify:tracks" => crate::spotify::tracks(&app, &arg_str(&args, 0), arg(&args, 1).as_u64().unwrap_or(0).min(1_000_000)).await,
        "spotify:play" => crate::spotify::play(&app, &arg(&args, 0)).await,

        /* ---------------- Steam downloads and storage ---------------- */
        // Update a Steam game now (by library id or Steam app id).
        "downloads:update" => {
            let id = s_or_empty(&arg(&args, 0));
            // An Epic game installed through Legendary: its update runs here.
            if let Some(g) = library::find(&app, &id).filter(|g| g["source"] == "epic" && truthy(&g["legendaryApp"])) {
                return crate::legendary::update(&app, &g).await;
            }
            let appid = match library::find(&app, &id) {
                Some(g) => s_or_empty(&g["steamAppId"]),
                None => id,
            };
            if appid.is_empty() {
                return Err("This game has no Steam app id.".into());
            }
            steamdownloads::update(&app, &appid).await
        }
        // Install a Steam game the account owns. library: the Steam library folder
        // picked in the launcher (no Steam dialog); without it Steam's own dialog opens.
        "downloads:install" => {
            let id_arg = s_or_empty(&arg(&args, 0));
            // An Xbox / Game Pass product started straight from the Store (not in the library yet):
            // id is "xbox:<12-char Store ID>", target drive is arg 1, display name is arg 2.
            if let Some(product) = id_arg.strip_prefix("xbox:") {
                let target = s_or_empty(&arg(&args, 1));
                let name = s_or_empty(&arg(&args, 2));
                let product_up = product.trim().to_uppercase();
                match crate::xboxinstalls::install_product(&app, &product_up, &name, "", &target).await {
                    Ok(st) => return Ok(st),
                    Err(e) => eprintln!("[xbox] store install {product_up}: {e}"),
                }
                let uri = crate::xboxlive::install_uri(&product_up);
                winapi::open_external(&uri);
                crate::xboxlive::watch_install(&app, format!("xbox-store-{}", product_up.to_lowercase()));
                return Ok(json!({ "handedOff": if uri.starts_with("msxbox:") { "xbox" } else { "store" } }));
            }
            // An Xbox game that isn't installed: the Microsoft Store's install service
            // downloads it in the background (xboxinstalls.rs); if that can't start it,
            // its page in the Xbox app (where it installs).
            if let Some(g) = library::find(&app, &id_arg).filter(|g| g["source"] == "xbox") {
                match crate::xboxinstalls::install(&app, &g, &s_or_empty(&arg(&args, 1))).await {
                    Ok(st) => return Ok(st),
                    Err(e) => eprintln!("[xbox] install {}: {e}", s_or_empty(&g["storeId"])),
                }
                let uri = s_or_empty(&g["xboxInstall"]);
                if !(uri.starts_with("msxbox://game/?productId=") || uri.starts_with("ms-windows-store://pdp/?productid=")) {
                    return Err("This game can't be installed from here.".into());
                }
                winapi::open_external(&uri);
                crate::xboxlive::watch_install(&app, s_or_empty(&g["id"]));
                return Ok(json!({ "handedOff": if uri.starts_with("msxbox:") { "xbox" } else { "store" } }));
            }
            // An Epic game the account owns: Epic's own install dialog (where to,
            // then its download); the library picks it up once Epic has it.
            if let Some(g) = library::find(&app, &s_or_empty(&arg(&args, 0))).filter(|g| g["source"] == "epic") {
                // Signed in to Epic here: Legendary downloads it to the drive picked in the launcher.
                if truthy(&g["legendaryApp"]) && crate::legendary::account(&app).is_some() {
                    let base = s_or_empty(&arg(&args, 1));
                    if base.is_empty() {
                        return Err("Choose where to install it.".into());
                    }
                    return crate::legendary::install(&app, &g, &base).await;
                }
                let uri = s_or_empty(&g["epicInstall"]);
                if !uri.starts_with("com.epicgames.launcher://apps/") {
                    return Err("This game can't be installed from here.".into());
                }
                winapi::open_external(&uri);
                crate::scanner::watch_epic_installs(app.clone());
                return Ok(json!({ "handedOff": "epic" }));
            }
            let g = steam_game(&app, &arg(&args, 0))?;
            let appid = crate::util::js_str(&g["steamAppId"]);
            let name = g["name"].as_str().unwrap_or("").to_string();
            let lib = arg(&args, 1);
            if truthy(&lib) {
                steamdownloads::install_to(&app, &appid, &crate::util::js_str(&lib), &name, g["id"].clone()).await
            } else {
                steamdownloads::install(&app, &appid, &name, g["id"].clone()).await
            }
        }
        "downloads:installInfo" => {
            let id_arg = s_or_empty(&arg(&args, 0));
            if let Some(product) = id_arg.strip_prefix("xbox:") {
                return crate::xboxinstalls::install_info_product(&app, product).await;
            }
            if let Some(g) = library::find(&app, &id_arg).filter(|g| g["source"] == "epic" && truthy(&g["legendaryApp"])) {
                return crate::legendary::install_info(&app, &g).await;
            }
            if let Some(g) = library::find(&app, &id_arg).filter(|g| g["source"] == "xbox") {
                return crate::xboxinstalls::install_info(&app, &g).await;
            }
            let g = steam_game(&app, &arg(&args, 0))?;
            steamdownloads::install_info(&app, &crate::util::js_str(&g["steamAppId"])).await
        }
        // Pause, resume or cancel an Epic download running through Legendary (appid "legendary:<app>"),
        // or an Xbox game in the Microsoft Store's install queue ("xbox:<Store ID>").
        "downloads:control" => {
            let appid = s_or_empty(&arg(&args, 0));
            if let Some(product) = appid.strip_prefix("xbox:") {
                crate::xboxinstalls::control(&app, product, &s_or_empty(&arg(&args, 1))).await?;
                return Ok(steamdownloads::public_state(&app));
            }
            let Some(app_name) = appid.strip_prefix("legendary:") else { return Err("That download can't be changed here.".into()) };
            crate::legendary::control(&app, app_name, &s_or_empty(&arg(&args, 1)))?;
            Ok(steamdownloads::public_state(&app))
        }
        "downloads:openSteam" => {
            winapi::open_external("steam://open/downloads");
            Ok(Value::Null)
        }
        // An Xbox game's page in the Xbox app (or in the Microsoft Store without it), by Store ID.
        "downloads:openXbox" => {
            let product = s_or_empty(&arg(&args, 0)).trim_start_matches("xbox:").to_uppercase();
            if product.len() == 12 && product.chars().all(|c| c.is_ascii_alphanumeric()) {
                winapi::open_external(&crate::xboxlive::install_uri(&product));
            }
            Ok(Value::Null)
        }
        // The Epic Games Launcher's window (it comes forward if it's running).
        "downloads:openEpic" => {
            let candidates = [
                crate::util::join(&[&std::env::var("LOCALAPPDATA").unwrap_or_default(), "Epic Games", "Launcher", "EpicGamesLauncher.exe"]),
                r"C:\Program Files (x86)\Epic Games\Launcher\Portal\Binaries\Win32\EpicGamesLauncher.exe".to_string(),
                r"C:\Program Files (x86)\Epic Games\Launcher\Portal\Binaries\Win64\EpicGamesLauncher.exe".to_string(),
                r"C:\Program Files\Epic Games\Launcher\Portal\Binaries\Win64\EpicGamesLauncher.exe".to_string(),
            ];
            if let Some(exe) = candidates.into_iter().find(|p| crate::util::exists(p)) {
                winapi::open_external(&exe);
            } else {
                winapi::open_external("com.epicgames.launcher://store");
            }
            Ok(Value::Null)
        }
        "storage:info" => Ok(storage::info(&app).await),
        "storage:delete" => {
            let ids = match arg(&args, 0) {
                Value::Array(a) => a,
                v => vec![v],
            };
            storage::remove(&app, ids).await
        }
        // PC Game Pass public catalog (gamepass.rs): zero login required.
        "gamepass:shelves" => crate::gamepass::shelves(&app, &s_or_empty(&arg(&args, 0))).await,
        "gamepass:browse" => {
            let q = arg(&args, 0);
            let start = q["start"].as_u64().unwrap_or(0) as usize;
            let count = q["count"].as_u64().unwrap_or(24) as usize;
            let cat = q["category"].as_str().unwrap_or("");
            crate::gamepass::browse(&app, &s_or_empty(&arg(&args, 1)), start, count, cat).await
        }
        "gamepass:search" => crate::gamepass::search(&app, &s_or_empty(&arg(&args, 0)), &s_or_empty(&arg(&args, 1))).await,
        "gamepass:product" => crate::gamepass::product(&s_or_empty(&arg(&args, 0)), &s_or_empty(&arg(&args, 1))).await,
        "cache:size" => Ok(json!(library::cache_size(&app).await)),
        "app:gamingHome" => Ok(crate::gaming::status()),
        "app:openExternal" => {
            static ALLOWED: LazyLock<Regex> = LazyLock::new(|| {
                Regex::new(r"^(steam://|discord://|com\.epicgames\.launcher://(store|apps)/|https://(store\.steampowered\.com|store\.epicgames\.com|www\.steamgriddb\.com|discord\.com/developers|steamcommunity\.com/dev/apikey|github\.com/nefarius/HidHide|github\.com/Alia5/VIIPER|obsproject\.com)/?)").unwrap()
            });
            let url = s_or_empty(&arg(&args, 0));
            if matches!(url.as_str(), "ms-settings:nightlight" | "ms-settings:network-wifi" | "ms-settings:network-status" | "ms-settings:privacy-location" | "ms-settings:gaming-fullscreen" | "ms-settings:startupapps" | "https://vita3k.org/" | "https://azahar-emu.org/") || ALLOWED.is_match(&url) {
                winapi::open_external(&url);
            }
            Ok(Value::Null)
        }

        /* ---------------- Debug mode (debug.rs, renderer/js/debug.js) ---------------- */
        "debug:record" => {
            crate::debug::record(&from, &arg(&args, 0));
            Ok(Value::Null)
        }
        "debug:report" => crate::debug::export(&app, &from, Some(arg(&args, 0))).await,
        "debug:recover" => crate::debug::export(&app, &from, None).await,
        "debug:state" => Ok(crate::debug::state(&app)),
        "debug:openFolder" => {
            let dir = crate::debug::dir(&app);
            let _ = std::fs::create_dir_all(&dir);
            winapi::open_path(&dir.to_string_lossy());
            Ok(Value::Null)
        }

        /* ---------------- Hitch log (renderer/js/perflog.js) ---------------- */
        "perf:hitch" => {
            let h = arg(&args, 0);
            if !h.is_object() {
                return Ok(Value::Null);
            }
            let who = if from == "overlay" { "overlay" } else { "window" };
            let mut parts = vec![format!("{who} frame {} ms", crate::util::js_str(&h["ms"]))];
            if truthy(&h["blocking"]) {
                parts.push(format!("blocking {} ms", crate::util::js_str(&h["blocking"])));
            }
            if truthy(&h["render"]) {
                let sl = if truthy(&h["styleLayout"]) { crate::util::js_str(&h["styleLayout"]) } else { "0".into() };
                parts.push(format!("rendering {} ms (style+layout {sl} ms)", crate::util::js_str(&h["render"])));
            }
            parts.push(format!("on: {}", crate::util::js_str(&h["screen"])));
            if truthy(&h["input"]) {
                parts.push(format!("last input: {}", crate::util::js_str(&h["input"])));
            }
            parts.push(format!("uptime {}s", crate::util::js_str(&h["uptime"])));
            if let Some(sc) = h["scripts"].as_array().filter(|a| !a.is_empty()) {
                parts.push(format!("scripts: {}", sc.iter().map(crate::util::js_str).collect::<Vec<_>>().join(" | ")));
            }
            write_hitch(&app, &parts.join(" · "));
            Ok(Value::Null)
        }

        // The on-screen keyboard's Paste: plain text only, and only when asked.
        "clipboard:text" => Ok(json!(winapi::clipboard_text().chars().take(4096).collect::<String>())),
        "clipboard:write" => Ok(json!(winapi::set_clipboard_text(&arg_str(&args, 0)))),
        "display:project" => {
            let mode = arg_str(&args, 0);
            tauri::async_runtime::spawn_blocking(move || winapi::project_display(&mode)).await.map_err(|e| e.to_string())??;
            Ok(json!(true))
        }
        "game:moveDrive" => storage::move_drive(&app, &arg_str(&args, 0), &arg_str(&args, 1), &arg_str(&args, 2)).await,
        "power:action" => {
            let mode = arg_str(&args, 0);
            let result = match mode.as_str() {
                "shutdown" | "restart" => {
                    let root = std::env::var_os("SystemRoot").ok_or("Windows directory missing")?;
                    let exe = std::path::PathBuf::from(root).join("System32").join("shutdown.exe");
                    let action = if mode == "restart" { "/r" } else { "/s" };
                    tauri::async_runtime::spawn_blocking(move || {
                        let status = std::process::Command::new(exe).args([action, "/t", "0"]).no_window().status().map_err(|e| e.to_string())?;
                        if status.success() { Ok(()) } else { Err("Windows declined the power action.".to_string()) }
                    }).await.map_err(|e| e.to_string())?
                }
                "sleep" => tauri::async_runtime::spawn_blocking(winapi::sleep_pc).await.map_err(|e| e.to_string())?,
                _ => return Ok(Value::Null),
            };
            if let Err(message) = result {
                send(&app, "notify", json!({"title":"Power action failed","body":message,"icon":"info","error":true}));
            }
            Ok(Value::Null)
        }
        // yt-dlp's challenge script finished in the page's worker (jsruntime.rs).
        "jsc:done" => {
            let a = arg(&args, 0);
            crate::jsruntime::done(a["token"].as_str().unwrap_or(""), a["out"].as_str().map(str::to_string), a["err"].as_str().map(str::to_string));
            Ok(Value::Null)
        }
        // The setup's <webview> (webview.rs).
        c if c.starts_with("web:") => crate::webview::dispatch(&app, &c[4..], arg(&args, 0)).await,
        _ => crate::ipc_common::dispatch(app, channel, args).await,
    }
}

pub use crate::ipc_common::dispatch_bin;

fn steam_game(app: &AppHandle, id: &Value) -> Result<Value, String> {
    library::find(app, &s_or_empty(id)).filter(|g| truthy(&g["steamAppId"])).ok_or_else(|| "This game has no Steam app id.".to_string())
}

/* ---- Hitch log: stutters, one line each ---- */
fn write_hitch(app: &AppHandle, text: &str) {
    static HITCH_LOCK: std::sync::LazyLock<std::sync::Mutex<()>> = std::sync::LazyLock::new(|| std::sync::Mutex::new(()));
    let file = launcher(app).dirs.data.join("logs").join("hitches.log");
    let line = format!("{}  {text}\n", crate::util::iso_now());
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Write;
        let _guard = HITCH_LOCK.lock().unwrap();
        if let Some(parent) = file.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        // Kept small: past 1 MB the file starts over (the last one is kept as .old).
        if std::fs::metadata(&file).is_ok_and(|m| m.len() > 1024 * 1024) {
            let _ = std::fs::rename(&file, file.with_extension("log.old"));
        }
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&file) {
            let _ = f.write_all(line.as_bytes());
        }
    });
}
