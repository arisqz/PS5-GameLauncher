// SPDX-License-Identifier: AGPL-3.0-only
//! Desktop IPC shared by the Windows and Linux backends.
use crate::util::{now_ms, send, truthy};
use crate::{discord, thememusic, emulators, emus, files, launcher, library, metadata, setting, sgdb, soundpacks, steamdownloads};
#[cfg(windows)]
use crate::controller;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;
use tauri::{AppHandle, Manager};

pub(crate) fn arg(args: &[Value], i: usize) -> Value {
    args.get(i).cloned().unwrap_or(Value::Null)
}

pub(crate) fn arg_str(args: &[Value], i: usize) -> String {
    match args.get(i) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => String::new(),
        Some(v) => crate::util::js_str(v),
    }
}

/// String(x || '')
pub(crate) fn s_or_empty(v: &Value) -> String {
    if truthy(v) {
        crate::util::js_str(v)
    } else {
        String::new()
    }
}

pub(crate) static IMAGE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.(png|jpe?g|webp|gif)$").unwrap());

/// Settings that changed outside settings:set go to every window.
pub(crate) fn settings_changed(app: &AppHandle) {
    let s = launcher(app).settings.lock().unwrap().data.clone();
    send(app, "settings:changed", s);
}

pub(crate) fn save_settings(app: &AppHandle, f: impl FnOnce(&mut Value)) {
    let l = launcher(app);
    let mut st = l.settings.lock().unwrap();
    f(&mut st.data);
    let _ = st.save();
}

fn emulator_running(base: &str) -> bool {
    #[cfg(windows)]
    return crate::winapi::processes().iter().any(|(_, _, n)| n.eq_ignore_ascii_case(base));
    #[cfg(target_os = "linux")]
    crate::linux::games::program_running(base)
}

/// Each console's emulator (emulators::PLATFORMS: Switch, Switch 2), null when not set.
async fn emulator_info(app: &AppHandle) -> Value {
    let mut out = serde_json::Map::new();
    for platform in emulators::PLATFORMS {
        let conf = setting(app, "emulators")[platform].clone();
        let exe = conf["exe"].as_str().unwrap_or("").to_string();
        if exe.is_empty() {
            out.insert(platform.into(), Value::Null);
            continue;
        }
        let mut info = emulators::detect_switch(&exe).await;
        let count = library::with_games(app, |games| games.iter().filter(|g| g["source"] == "emulator" && g["platform"] == platform).count());
        info["fullscreen"] = json!(conf["fullscreen"] != false);
        info["count"] = json!(count);
        info["players"] = if conf["players"].is_array() { conf["players"].clone() } else { json!([]) };
        out.insert(platform.into(), info);
    }
    // The other emulators (emus.rs): PlayStation 1-4, GameCube / Wii, Wii U.
    for id in emus::IDS {
        let conf = setting(app, "emulators")[id].clone();
        let exe = conf["exe"].as_str().unwrap_or("").to_string();
        if exe.is_empty() {
            out.insert(id.into(), Value::Null);
            continue;
        }
        let mut info = emus::detect(id, &exe).await;
        let count = library::with_games(app, |games| games.iter().filter(|g| g["source"] == "emulator" && g["emu"] == id).count());
        info["fullscreen"] = json!(conf["fullscreen"] != false);
        info["count"] = json!(count);
        info["players"] = if conf["players"].is_array() { conf["players"].clone() } else { json!([]) };
        info["dirs"] = if conf["dirs"].is_array() { conf["dirs"].clone() } else { json!([]) };
        info["opts"] = if conf["opts"].is_object() { conf["opts"].clone() } else { json!({}) };
        let base = crate::util::basename(&exe);
        info["running"] = json!(emulator_running(&base));
        out.insert(id.into(), info);
    }
    Value::Object(out)
}

/// The emulator's settings and saves folder (where its settings files are).
async fn emulator_user_dir(app: &AppHandle, id: &str) -> Option<(String, String)> {
    let exe = setting(app, "emulators")[id]["exe"].as_str().unwrap_or("").to_string();
    if exe.is_empty() {
        return None;
    }
    let info = if emulators::PLATFORMS.contains(&id) { emulators::detect_switch(&exe).await } else { emus::detect(id, &exe).await };
    info["userDir"].as_str().map(|d| (d.to_string(), exe))
}

/// Players 1-8 from the renderer: null (as the emulator has it), 'off' or { id, name } of a controller.
fn players_of(players: &[Value]) -> Value {
    Value::Array(
        (0..8)
            .map(|i| match players.get(i) {
                Some(p) if p == "off" => json!("off"),
                Some(p) if truthy(&p["id"]) => json!({ "id": crate::util::js_str(&p["id"]), "name": s_or_empty(&p["name"]) }),
                _ => Value::Null,
            })
            .collect(),
    )
}

pub async fn dispatch(app: AppHandle, channel: &str, args: Vec<Value>) -> Result<Value, String> {
    let l = launcher(&app);
    match channel {
        // Game theme music: what plays for a game, and videos to choose from.
        "theme:find" => {
            let g = library::find(&app, &arg_str(&args, 0)).unwrap_or(Value::Null);
            Ok(thememusic::find(&app, &g).await.map(|t| json!({ "key": t["key"], "source": t["source"], "title": t["title"], "channel": t["channel"] })).unwrap_or(Value::Null))
        }
        "theme:candidates" => thememusic::candidates(&app, &s_or_empty(&arg(&args, 0)).chars().take(200).collect::<String>(), truthy(&arg(&args, 1))).await,
        "theme:cacheSize" => Ok(json!(thememusic::cache_size(&app).await)),
        "theme:clearCache" => {
            thememusic::clear_cache(&app).await;
            Ok(Value::Null)
        }
        // Every installed game's theme, ahead of time (Settings › Sound › Game Theme Music).
        "theme:fetchAll" => {
            let list: Vec<Value> = library::games(&app).into_iter().filter(|g| g["installed"] != false && g["category"] != "media").collect();
            Ok(thememusic::fetch_all(&app, list).await)
        }
        "theme:fetchState" => Ok(thememusic::fetch_state(&app)),
        "theme:stopFetch" => {
            thememusic::stop_fetch(&app);
            Ok(Value::Null)
        }
        "discord:state" => Ok(l.discord.public_state()),
        "discord:setup" => discord::setup(&app, &arg(&args, 0)),
        "discord:connect" => Ok(discord::connect(&app, true).await),
        "discord:disconnect" => Ok(discord::disconnect(&app).await),
        "discord:forget" => Ok(discord::forget(&app).await),
        "discord:cmd" => discord::command(&app, &arg_str(&args, 0), &arg(&args, 1), &arg(&args, 2)).await,
        "discord:guilds" => discord::guilds(&app, &arg(&args, 0)).await,
        "discord:voiceChannels" => discord::voice_channels(&app, &arg(&args, 0)).await,
        "discord:directChats" => discord::direct_chats(&app).await,
        "discord:openChat" => discord::open_chat(&app, &arg_str(&args, 0)).await,
        "discord:closeChat" => {
            discord::close_chat(&app);
            Ok(Value::Null)
        }
        "discord:openInDiscord" => Ok(json!(discord::open_in_discord(&app, &arg_str(&args, 0), &arg(&args, 1)))),
        /* ---------------- Library ---------------- */
        "library:scan" => Ok(library::scan(&app, false).await),
        "library:refreshAll" => {
            let ids = library::games(&app).iter().filter_map(|g| g["id"].as_str().map(str::to_string)).collect();
            library::fetch_metadata(&app, ids, library::ArtRefresh::All).await;
            Ok(Value::Null)
        }
        // Paths come from the launcher's own file browser (renderer/js/ui/filebrowser.js).
        "library:addFolder" => {
            let picked = arg_str(&args, 0);
            if files::kind(&picked) != Some("dir") {
                return Ok(Value::Null);
            }
            let folder = crate::util::resolve(&picked);
            save_settings(&app, |s| {
                let mut list = s["folders"].as_array().cloned().unwrap_or_default();
                if !list.iter().any(|x| x.as_str() == Some(&folder)) {
                    list.push(json!(folder));
                }
                s["folders"] = Value::Array(list);
            });
            settings_changed(&app);
            let a = app.clone();
            tauri::async_runtime::spawn(async move {
                library::scan(&a, false).await;
            });
            Ok(json!(folder))
        }
        "library:removeFolder" => {
            let folder = arg(&args, 0);
            save_settings(&app, |s| {
                let list: Vec<Value> = s["folders"].as_array().cloned().unwrap_or_default().into_iter().filter(|f| *f != folder).collect();
                s["folders"] = Value::Array(list);
            });
            settings_changed(&app);
            library::scan(&app, true).await;
            Ok(setting(&app, "folders"))
        }
        "library:import" => {
            let paths = arg(&args, 0).as_array().map(|a| a.iter().map(crate::util::js_str).collect()).unwrap_or_default();
            Ok(json!(library::import_paths(&app, paths).await))
        }
        #[cfg(target_os = "linux")]
        "library:addFiles" => {
            let paths = args.first().and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
            Ok(json!(library::import_paths(&app, paths).await))
        }
        #[cfg(windows)]
        "library:addFiles" => {
            static GAME_FILE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.(lnk|url|exe|bat|cmd)$").unwrap());
            let paths: Vec<String> = arg(&args, 0).as_array().map(|a| a.iter().map(crate::util::js_str).filter(|p| GAME_FILE.is_match(p)).collect()).unwrap_or_default();
            Ok(json!(library::import_paths(&app, paths).await))
        }
        "library:restoreExcluded" => {
            let n = library::restore_excluded(&app);
            library::scan(&app, true).await;
            Ok(json!(n))
        }
        "library:reset" => {
            library::reset(&app).await;
            Ok(Value::Null)
        }

        /* ---------------- Games ---------------- */
        "game:update" => {
            let patch = arg(&args, 1);
            let r = library::update(&app, &arg_str(&args, 0), if patch.is_object() { &patch } else { &Value::Null });
            // Switching a running game to / from the real controller (or its kind of
            // virtual controller) applies right away.
            #[cfg(windows)]
            if patch.get("controllerMode").is_some() && truthy(&setting(&app, "controllerPassthrough")) {
                controller::apply_passthrough(&app, false).await;
            } else if patch.get("padEmulation").is_some() {
                controller::apply_emulation(&app);
            }
            Ok(r)
        }
        "game:remove" => {
            library::remove(&app, &arg_str(&args, 0));
            Ok(Value::Null)
        }
        "game:refreshArt" => {
            let id = arg_str(&args, 0);
            if library::find(&app, &id).is_none() {
                return Ok(Value::Null);
            }
            library::fetch_metadata(&app, vec![id], library::ArtRefresh::One).await;
            Ok(Value::Null)
        }
        "game:setMatch" => {
            let appid = match arg(&args, 1) {
                Value::String(s) if !s.is_empty() => Some(s),
                Value::Number(n) if n.as_f64() != Some(0.0) => Some(n.to_string()),
                _ => None,
            };
            Ok(library::set_match(&app, &arg_str(&args, 0), appid).await)
        }
        "sgdb:search" => sgdb::search(&app, setting(&app, "sgdbKey").as_str().unwrap_or(""), &s_or_empty(&arg(&args, 0))).await,
        "sgdb:list" => sgdb::list(&app, setting(&app, "sgdbKey").as_str().unwrap_or(""), &arg(&args, 0), &arg_str(&args, 1), &arg(&args, 2)).await,
        "sgdb:apply" => library::set_steamgriddb_art(&app, &arg_str(&args, 0), &arg_str(&args, 1), &arg(&args, 2)).await,
        "game:customArt" => {
            let (id, kind, file) = (arg_str(&args, 0), arg_str(&args, 1), arg_str(&args, 2));
            if !IMAGE.is_match(&file) || files::kind(&file) != Some("file") {
                return Ok(Value::Null);
            }
            Ok(library::set_custom_art(&app, &id, &kind, std::path::Path::new(&file)).await)
        }
        // Where a game is on disk, for the file browser: its folder, with its file picked out.
        "game:location" => {
            let Some(g) = library::find(&app, &arg_str(&args, 0)) else { return Ok(Value::Null) };
            let field = |k: &str| g[k].as_str().filter(|s| !s.is_empty()).map(str::to_string);
            let exists = |p: &str| std::path::Path::new(p).exists();
            if g["source"] == "steam" {
                if let Some(d) = field("installDir").filter(|d| exists(d)) {
                    return Ok(json!({ "dir": d, "file": null }));
                }
            }
            if let Some(t) = field("path").or_else(|| field("exe")).or_else(|| field("installDir")).filter(|t| exists(t)) {
                return Ok(if std::path::Path::new(&t).is_dir() { json!({ "dir": t, "file": null }) } else { json!({ "dir": crate::util::dirname(&t), "file": crate::util::basename(&t) }) });
            }
            if let Some(d) = field("installDir").filter(|d| exists(d)) {
                return Ok(json!({ "dir": d, "file": null }));
            }
            Ok(Value::Null)
        }

        "emulators:info" => Ok(emulator_info(&app).await),
        // The controllers connected now, for the players' choices.
        // Set (or change) an emulator: checked first, then its games are scanned in.
        "emulators:set" if emus::IDS.contains(&arg_str(&args, 0).as_str()) => {
            let id = arg_str(&args, 0);
            let conf = arg(&args, 1);
            let cur = setting(&app, "emulators")[&id].clone();
            let mut next = if cur.is_object() { cur.clone() } else { json!({}) };
            if conf.get("exe").is_some() {
                let exe = emus::resolve_exe(&id, &s_or_empty(&conf["exe"]));
                let wrong = emus::which_any(&exe).filter(|w| *w != id);
                if !emus::is_program(&exe) || wrong.is_some() {
                    let mut i = emus::detect(&id, &exe).await;
                    i["count"] = json!(0);
                    return Ok(json!({ id.clone(): i, "rejected": true }));
                }
                next["exe"] = json!(exe);
            }
            if conf.get("fullscreen").is_some() {
                next["fullscreen"] = json!(truthy(&conf["fullscreen"]));
            }
            if let Some(players) = conf["players"].as_array() {
                next["players"] = players_of(players);
            }
            if let Some(dirs) = conf["dirs"].as_array() {
                let mut seen = std::collections::HashSet::new();
                next["dirs"] = Value::Array(dirs.iter().filter_map(|d| d.as_str()).filter(|d| !d.is_empty() && seen.insert(d.to_lowercase())).map(|d| json!(d)).collect());
            }
            if let Some(opts) = conf["opts"].as_object() {
                if !next["opts"].is_object() {
                    next["opts"] = json!({});
                }
                for (k, v) in opts {
                    next["opts"][k] = v.clone();
                }
            }
            save_settings(&app, |s| {
                if !s["emulators"].is_object() {
                    s["emulators"] = json!({});
                }
                s["emulators"][&id] = next;
            });
            settings_changed(&app);
            // A new program, full screen (the games' arguments) or other folders: its games again.
            if ["exe", "fullscreen", "dirs"].iter().any(|k| conf.get(*k).is_some()) {
                library::scan(&app, conf.get("exe").is_none()).await;
            }
            Ok(emulator_info(&app).await)
        }
        // Emulators on the PC, by name, in the usual places and a few folders deep; the
        // best of each kind is set up when that emulator isn't yet.
        "emulators:find" => {
            let found = tauri::async_runtime::spawn_blocking(|| {
                let mut groups: serde_json::Map<String, Value> = serde_json::Map::new();
                for exe in emus::find_builds_sync() {
                    let Some(id) = emus::which_any(&exe) else { continue };
                    let (score, mtime) = emus::build_score(id, &exe);
                    let entry = groups.entry(id.to_string()).or_insert_with(|| json!([]));
                    entry.as_array_mut().unwrap().push(json!({ "exe": exe, "score": score, "mtime": mtime }));
                }
                for list in groups.values_mut() {
                    if let Some(a) = list.as_array_mut() {
                        a.sort_by(|x, y| (y["score"].as_i64(), y["mtime"].as_u64()).cmp(&(x["score"].as_i64(), x["mtime"].as_u64())));
                    }
                }
                groups
            })
            .await
            .unwrap_or_default();
            let current = setting(&app, "emulators");
            let mut imported = Vec::new();
            for (id, list) in &found {
                if truthy(&current[id.as_str()]["exe"]) {
                    continue;
                }
                let Some(best) = list.as_array().and_then(|a| a.first()) else { continue };
                let exe = best["exe"].as_str().unwrap_or("").to_string();
                // A Switch emulator is only usable once it has its settings (qt-config.ini).
                if emulators::PLATFORMS.contains(&id.as_str()) && !emulators::detect_switch(&exe).await["userDir"].is_string() {
                    continue;
                }
                save_settings(&app, |s| {
                    if !s["emulators"].is_object() {
                        s["emulators"] = json!({});
                    }
                    if !s["emulators"][id.as_str()].is_object() {
                        s["emulators"][id.as_str()] = json!({});
                    }
                    s["emulators"][id.as_str()]["exe"] = json!(exe);
                });
                imported.push(id.clone());
            }
            if !imported.is_empty() {
                settings_changed(&app);
                library::scan(&app, true).await;
            }
            Ok(json!({ "builds": Value::Object(found), "imported": imported, "info": emulator_info(&app).await }))
        }
        // Read or change the emulator's own settings (render scale and so on).
        "emulators:config" => {
            let id = arg_str(&args, 0);
            let ops = arg(&args, 1);
            let write = truthy(&arg(&args, 2));
            let Some((dir, exe)) = emulator_user_dir(&app, &id).await else { return Err("Start the emulator once so it makes its settings.".into()) };
            if write {
                let base = crate::util::basename(&exe);
                if emulator_running(&base) {
                    return Err("Close the emulator first: it saves its own settings when it closes.".into());
                }
            }
            tauri::async_runtime::spawn_blocking(move || emus::config_sync(&id, &dir, &ops, write)).await.map_err(|e| e.to_string())?
        }
        "emulators:set" => {
            let platform = arg_str(&args, 0);
            let conf = arg(&args, 1);
            if !emulators::PLATFORMS.contains(&platform.as_str()) || !truthy(&conf) {
                return Ok(emulator_info(&app).await);
            }
            let cur = setting(&app, "emulators")[&platform].clone();
            let mut next = if cur.is_object() { cur.clone() } else { json!({}) };
            next["exe"] = if conf.get("exe").is_some() { json!(s_or_empty(&conf["exe"])) } else { cur["exe"].clone() };
            next["fullscreen"] = json!(if conf.get("fullscreen").is_some() { truthy(&conf["fullscreen"]) } else { cur["fullscreen"] != false });
            // Players 1-8: null (as the emulator has it), 'off' or { id, name } of a controller.
            if let Some(players) = conf["players"].as_array() {
                next["players"] = players_of(players);
            }
            let store = |app: &AppHandle, next: Value| {
                save_settings(app, |s| {
                    if !s["emulators"].is_object() {
                        s["emulators"] = json!({});
                    }
                    s["emulators"][&platform] = next;
                });
                settings_changed(app);
            };
            if conf.get("players").is_some() && conf.get("exe").is_none() && conf.get("fullscreen").is_none() {
                store(&app, next);
                return Ok(emulator_info(&app).await);
            }
            if conf.get("exe").is_some() {
                let info = emulators::detect_switch(next["exe"].as_str().unwrap_or("")).await;
                if !truthy(&info["userDir"]) {
                    let mut i = info;
                    i["count"] = json!(0);
                    return Ok(json!({ platform.clone(): i, "rejected": true }));
                }
            }
            store(&app, next);
            library::scan(&app, conf.get("exe").is_none()).await;
            Ok(emulator_info(&app).await)
        }
        "emulators:remove" => {
            let platform = arg_str(&args, 0);
            save_settings(&app, |s| {
                if let Some(m) = s["emulators"].as_object_mut() {
                    m.remove(&platform);
                }
            });
            settings_changed(&app);
            library::scan(&app, true).await;
            Ok(emulator_info(&app).await)
        }

        "steam:search" => Ok(json!(metadata::search_steam(&s_or_empty(&arg(&args, 0))).await.unwrap_or_default())),
        // The Steam Store screen (steamstore.rs): lists, items, search, a game's page.
        // The last argument is Steam's name for the language (english, german…).
        "store:query" => crate::steamstore::query(&arg(&args, 0), &s_or_empty(&arg(&args, 1))).await,
        "store:items" => {
            let ids: Vec<String> = arg(&args, 0).as_array().map(|a| a.iter().map(crate::util::js_str).collect()).unwrap_or_default();
            crate::steamstore::items(&ids, &s_or_empty(&arg(&args, 1))).await
        }
        "store:featured" => crate::steamstore::featured(&s_or_empty(&arg(&args, 0))).await,
        "store:search" => crate::steamstore::search(&s_or_empty(&arg(&args, 0)), &s_or_empty(&arg(&args, 1))).await,
        "store:tags" => crate::steamstore::tags(&s_or_empty(&arg(&args, 0))).await,
        "store:app" => crate::steamstore::app(&crate::util::js_str(&arg(&args, 0)), &s_or_empty(&arg(&args, 1))).await,
        "profile:steamView" => crate::steamowned::profile_view(&app, arg(&args,0).as_str().unwrap_or("view")).await,
        "achievements:get" => crate::achievements::get(&app, &arg_str(&args, 0), &arg(&args, 1)).await,
        "ra:state" => Ok(crate::emu_achievements::ra_state(&app)),
        "ra:set" => crate::emu_achievements::ra_set(&app, &arg(&args, 0)),
        "ra:forget" => Ok(crate::emu_achievements::ra_forget(&app)),
        "downloads:state" => Ok(steamdownloads::public_state(&app)),
        // Profile pictures are copied into the data folder under a new name, so
        // replacing one never shows a stale cached image.
        "profile:pickImage" => {
            let src = arg_str(&args, 0);
            if !IMAGE.is_match(&src) || files::kind(&src) != Some("file") {
                return Ok(Value::Null);
            }
            let name = format!("{}{}", radix36(now_ms() as u64), crate::util::extname(&src));
            tokio::fs::create_dir_all(&l.dirs.avatars).await.map_err(|e| e.to_string())?;
            tokio::fs::copy(&src, l.dirs.avatars.join(&name)).await.map_err(|e| e.to_string())?;
            Ok(json!(format!("app://avatar/{name}")))
        }
        "profile:removeImage" => {
            static AVATAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^app://avatar/([\w.-]+)$").unwrap());
            if let Some(c) = AVATAR.captures(&s_or_empty(&arg(&args, 0))) {
                let _ = tokio::fs::remove_file(l.dirs.avatars.join(&c[1])).await;
            }
            Ok(Value::Null)
        }
        "fs:list" => {
            let dir = s_or_empty(&arg(&args, 0));
            let opts = arg(&args, 1);
            tauri::async_runtime::spawn_blocking(move || files::list(&dir, &opts))
                .await
                .map_err(|e| e.to_string())?
        }
        "fs:mkdir" => files::mkdir(&s_or_empty(&arg(&args, 0)), &s_or_empty(&arg(&args, 1))).map(Value::String),
        "fs:kind" => Ok(files::kind(&s_or_empty(&arg(&args, 0))).map(|k| json!(k)).unwrap_or(Value::Null)),
        /* ---------------- Sound themes ---------------- */
        "sounds:list" => Ok(Value::Array(soundpacks::list(&l.dirs.sounds))),
        "sounds:browse" => soundpacks::browse(&arg(&args, 0)).await,
        "sounds:download" => soundpacks::download(&l.dirs.sounds, &arg(&args, 0)).await,
        "sounds:remove" => {
            let id = arg_str(&args, 0);
            soundpacks::remove(&l.dirs.sounds, &id);
            // A removed pack that was in use goes back to the built-in sounds.
            let mut changed = false;
            save_settings(&app, |s| {
                for k in ["soundPack", "musicPack"] {
                    if s[k].as_str() == Some(id.as_str()) {
                        s[k] = Value::Null;
                        changed = true;
                    }
                }
            });
            if changed {
                settings_changed(&app);
            }
            Ok(json!(true))
        }
        "sounds:installLocal" => {
            let (kind, picked) = (arg_str(&args, 0), arg_str(&args, 1));
            let k = files::kind(&picked);
            let ok = if kind == "folder" {
                k == Some("dir")
            } else {
                k == Some("file") && picked.to_lowercase().ends_with(".zip")
            };
            if !ok {
                return Ok(Value::Null);
            }
            let dir = l.dirs.sounds.clone();
            let src = std::path::PathBuf::from(crate::util::resolve(&picked));
            tauri::async_runtime::spawn_blocking(move || soundpacks::install_local(&dir, &src))
                .await
                .map_err(|e| e.to_string())?
        }

        "app:dataDir" => Ok(json!(l.dirs.data.to_string_lossy())),
        "window:action" => {
            let Some(w) = app.get_webview_window("main") else {
                return Ok(Value::Null);
            };
            match arg_str(&args, 0).as_str() {
                "minimize" => {
                    let _ = w.minimize();
                }
                #[cfg(windows)]
                "close" => crate::games::quit(&app),
                #[cfg(target_os = "linux")]
                "close" => w.close().map_err(|e| e.to_string())?,
                "toggleMaximize" => {
                    if w.is_maximized().unwrap_or(false) {
                        let _ = w.unmaximize();
                    } else {
                        let _ = w.maximize();
                    }
                }
                "toggleFullscreen" => {
                    let fs = !w.is_fullscreen().unwrap_or(false);
                    #[cfg(windows)]
                    let focused = {
                        if w.set_fullscreen(fs).is_ok() {
                            crate::games::set_user_windowed(!fs);
                        }
                        crate::games::main_focused(&app)
                    };
                    #[cfg(target_os = "linux")]
                    let focused = {
                        w.set_fullscreen(fs).map_err(|e| e.to_string())?;
                        w.is_focused().unwrap_or(false)
                    };
                    send(&app, "window:state", json!({ "fullscreen": fs, "focused": focused }));
                    return Ok(json!({ "fullscreen": fs }));
                }
                _ => {}
            }
            Ok(json!({ "fullscreen": w.is_fullscreen().unwrap_or(false) }))
        }
        _ => Err(format!("Unsupported request {channel} on {}", std::env::consts::OS)),
    }
}

/// Date.now().toString(36)
fn radix36(mut n: u64) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    loop {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    out.reverse();
    String::from_utf8(out).unwrap()
}

/// Binary answers (theme music audio): raw bytes, or None for null.
pub async fn dispatch_bin(app: AppHandle, channel: &str, args: Vec<Value>) -> Result<Option<Vec<u8>>, String> {
    match channel {
        "theme:audio" => {
            let g = library::find(&app, &arg_str(&args, 0)).unwrap_or(Value::Null);
            let track = thememusic::find(&app, &g).await;
            thememusic::audio(&app, track, false).await
        }
        "theme:trackAudio" => {
            let mut t = arg(&args, 0);
            if t.is_object() {
                t["mode"] = json!("track");
            }
            match thememusic::sanitize_choice(&t) {
                Some(c) => {
                    let mut track = c.clone();
                    track["key"] = json!(format!("yt:{}", crate::util::js_str(&c["id"])));
                    thememusic::audio(&app, Some(track), true).await
                }
                None => Ok(None),
            }
        }
        _ => Err(format!("Unknown request {channel}")),
    }
}

