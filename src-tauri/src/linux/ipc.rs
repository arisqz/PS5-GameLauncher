// SPDX-License-Identifier: AGPL-3.0-only
use super::games;
use crate::{ipc_common, launcher, setting, sgdb, util};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

fn info(app: &AppHandle) -> Value {
    let l = launcher(app);
    let sources = crate::library::info(app);
    let count = l.library.lock().unwrap().data["excluded"].as_array().map_or(0, Vec::len);
    json!({
        "version": app.package_info().version.to_string(),
        "webview": tauri::webview_version().unwrap_or_default(),
        "platform": "linux", "features": super::system::capabilities(),
        "dataDir": l.dirs.data,
        "autostart": std::env::args().any(|a| a == "--autostart"),
        "sgdb": sgdb::access(setting(app, "sgdbKey").as_str().unwrap_or("")).is_some(),
        "sgdbBuiltin": sgdb::proxy().is_some(),
        "steam": sources.steam, "epic": sources.epic, "xbox": false, "ubisoft": false, "gog": sources.gog,
        "excluded": count,
    })
}

pub async fn dispatch(app: AppHandle, from: String, channel: &str, args: Vec<Value>) -> Result<Value, String> {
    let l = launcher(&app);
    let first = args.first().unwrap_or(&Value::Null);
    let id = first.as_str().unwrap_or("");
    match channel {
        "audio:plugins" => Ok(super::system::playback().await),
        "debug:report" if from == "main" => {
            let input = args.into_iter().next().ok_or("Missing diagnostic sample.")?;
            super::diagnostics::export(app, input).await
        }
        "ytdlp:state" => Ok(super::ytdlp::state(&app).await),
        "game:launch" => games::launch(&app, id).await,
        "game:launchCancel" => {
            l.monitor.cancel();
            Ok(Value::Null)
        }
        "games:running" => Ok(l.monitor.list()),
        #[cfg(feature = "linux-electron")]
        "launcher:focus" if from == "main" => {
            // SAFETY: getppid has no arguments. Only activate the host that
            // started this backend, never accept a process ID from the page.
            let host = unsafe { libc::getppid() };
            Ok(json!(host > 1 && super::windows::request(host as u32, false).await))
        }
        "game:continue" => games::resume(&app, id).await,
        "game:close" => games::close(&app, id).await,
        "game:frame" | "launcher:drawn" => Ok(Value::Null),
        "emulators:open" => games::open_emulator(&app, id),
        "emulators:pads" => Ok(json!([])),
        "profile:steamOpen" => {
            games::open_uri("steam://open/main")?;
            Ok(Value::Null)
        }
        "downloads:openSteam" => {
            games::open_uri("steam://open/downloads")?;
            Ok(json!(true))
        }
        "downloads:installInfo" => Ok(json!({"libraries":[]})),
        "downloads:install" | "downloads:update" => {
            let raw = crate::library::find(&app, id)
                .map(|g| util::js_str(&g["steamAppId"]))
                .unwrap_or_else(|| util::js_str(first));
            let appid = raw.parse::<u32>().map_err(|_| "Invalid Steam application.")?;
            if channel == "downloads:install" {
                games::open_uri(&format!("steam://install/{appid}"))?;
            } else {
                games::open_uri("steam://open/downloads")?;
            }
            Ok(crate::steamdownloads::public_state(&app))
        }
        "app:openExternal" => {
            let url = tauri::Url::parse(id).map_err(|_| "Invalid URL")?;
            if url.scheme() == "steam"
                || (url.scheme() == "https"
                    && matches!(
                        url.host_str(),
                        Some(
                            "store.steampowered.com"
                                | "steamcommunity.com"
                                | "www.steamgriddb.com"
                                | "store.epicgames.com"
                                | "retroachievements.org"
                                | "discord.com"
                                | "obsproject.com"
                                | "azahar-emu.org"
                                | "vita3k.org"
                        )
                    ))
            {
                games::open_uri(id)?;
                Ok(Value::Null)
            } else {
                Err("Unsupported URL".into())
            }
        }
        "state:get" => {
            // Release each store before calling info(), which also reads both.
            let settings = l.settings.lock().unwrap().data.clone();
            let games = l.library.lock().unwrap().data["games"].clone();
            Ok(json!({
                "window": app.get_webview_window("main").as_ref().map(super::window_state),
                "settings": settings, "games": games, "running": l.monitor.list(), "info": info(&app)
            }))
        }
        "steamfriends:get" => Ok(crate::steamfriends::get(&app, first).await),
        "steamfriends:setKey" => crate::steamfriends::set_key(&app, first).await,
        "steamfriends:forget" => Ok(crate::steamfriends::forget(&app)),
        "steamfriends:open" => crate::steamfriends::open(&app, first.as_str().unwrap_or(""), &ipc_common::arg(&args, 1)).await,
        "info:get" => Ok(info(&app)),
        "pad:preview" if from == "main" => Ok(super::virtual_pad::preview(id, &ipc_common::arg(&args, 1))),
        "passthrough:status" => Ok(super::virtual_pad::status()),
        "settings:set" => {
            if first["linuxVirtualController"] == true {
                super::virtual_pad::check_access()?;
            }
            if let Some(color) = first["linuxLightbar"].as_str() {
                super::controller::color(color)?;
            }
            let saved = {
                let mut store = l.settings.lock().unwrap();
                let previous = store.data.clone();
                if let Some(enabled) = first.get("launchAtStartup").and_then(Value::as_bool) {
                    super::system::startup(enabled)?;
                }
                store.merge(first);
                store.data["controllerPassthrough"] = json!(false);
                if let Err(e) = store.save() {
                    if first.get("launchAtStartup").is_some() {
                        let _ = super::system::startup(previous["launchAtStartup"] == true);
                    }
                    store.data = previous;
                    return Err(e);
                }
                store.data.clone()
            };
            if ["padLayouts", "vibration", "vibrationIntensity"].iter().any(|key|first.get(key).is_some()) {
                super::virtual_pad::layout_changed();
            }
            if let (Some(fs), Some(w)) = (first.get("fullscreen"), app.get_webview_window("main")) {
                w.set_fullscreen(util::truthy(fs)).map_err(|e| e.to_string())?;
            }
            if ["scanSteam", "scanEpic", "scanGog", "scanLutris", "steamOwned"]
                .iter()
                .any(|k| first.get(k).is_some())
            {
                let a = app.clone();
                tauri::async_runtime::spawn(async move {
                    crate::library::scan(&a, true).await;
                });
            }
            Ok(saved)
        }
        "fs:showInExplorer" if from == "main" => {
            // Only ask the desktop to open a local directory. Never pass a game,
            // shortcut, URI or executable selected in the browser to xdg-open.
            let path = std::path::Path::new(id);
            if !path.is_absolute() {
                return Err("Choose a local folder.".into());
            }
            let dir = if path.is_dir() { path } else { path.parent().ok_or("Missing parent folder.")? };
            if !dir.is_dir() {
                return Err("Folder no longer available.".into());
            }
            let status = tokio::process::Command::new("xdg-open")
                .arg(dir)
                .status()
                .await
                .map_err(|_| "Could not start xdg-open.")?;
            if !status.success() {
                return Err("Check your desktop’s default file manager.".into());
            }
            Ok(Value::Null)
        }
        "fs:places" => {
            let mut places = vec![];
            if let Some(home) = std::env::var_os("HOME") {
                places.push(json!({"path": home.to_string_lossy(), "label":"Home", "icon":"home", "kind":"folder"}));
            }
            for root in super::storage::mounts() {
                places.push(json!({"path":root, "label":root, "icon":"storage", "kind":"drive"}));
            }
            Ok(Value::Array(places))
        }
        // Feature probes may run before Home. Never report success for a
        // missing action, replace the library with a scan, or start a helper.
        "network:status" => super::network::status().await,
        "sys:guide" if from == "main" => {
            let disable = id.to_owned();
            tauri::async_runtime::spawn_blocking(move || crate::guide::check(&disable))
                .await.map_err(|_| "Could not check the Guide button.")?
        }
        "network:wifi" => super::network::wifi(first).await,
        op if op.starts_with("sys:") || op.starts_with("bt:") || op == "power:action" => super::system::dispatch(op, &args).await,
        op if op.starts_with("capture:") => super::obs::dispatch(&app, op, &args).await,
        "dualsense:info" => Ok(super::controller::info()),
        "pad:haptic" => super::controller::rumble(first["gain"].as_f64().unwrap_or(0.25), first["duration"].as_u64().unwrap_or(40)).await,
        "cache:size" => Ok(json!(crate::library::cache_size(&app).await)),
        "storage:info" => tauri::async_runtime::spawn_blocking(move || super::storage::info(&app))
            .await
            .map_err(|e| e.to_string()),

        "fs:icon" | "tv:state" => Ok(Value::Null),
        _ => ipc_common::dispatch(app, channel, args).await,
    }
}

pub use crate::ipc_common::dispatch_bin;
