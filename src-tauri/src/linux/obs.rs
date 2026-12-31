// SPDX-License-Identifier: AGPL-3.0-only
//! Explicit control of the user's active OBS PipeWire scene. No profile edits,
//! unattended recording, portal bypass or modification of the original videos.
use super::{
    discovery::{config, flatpak, home, program},
    system::{run, Answer},
};
use crate::{
    launcher, setting,
    util::{now_ms, send},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::AppHandle;
use tokio_tungstenite::{connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
pub fn dir() -> PathBuf {
    home().join("Videos/PS5 Game Launcher")
}
fn obs_flatpak() -> PathBuf {
    flatpak("com.obsproject.Studio")
}
async fn packet(ws: &mut Socket) -> Answer {
    while let Some(Ok(msg)) = ws.next().await {
        if let Message::Text(s) = msg {
            return serde_json::from_str(&s).map_err(|_| "Invalid OBS response.".into());
        }
    }
    Err("OBS disconnected.".into())
}
async fn write(ws: &mut Socket, v: Value) -> Result<(), String> {
    ws.send(Message::Text(v.to_string().into()))
        .await
        .map_err(|_| "OBS disconnected.".into())
}
async fn connect() -> Result<Socket, String> {
    for base in [config(), obs_flatpak().join("config")] {
        let path = base.join("obs-studio/plugin_config/obs-websocket/config.json");
        let Some(c) = std::fs::read(path).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else {
            continue;
        };
        if c["server_enabled"] != true {
            continue;
        }
        let port = c["server_port"].as_u64().unwrap_or(4455);
        let Ok((mut ws, _)) = connect_async(format!("ws://127.0.0.1:{port}")).await else {
            continue;
        };
        let hello = packet(&mut ws).await?;
        if hello["op"] != 0 {
            return Err("OBS WebSocket 5 is required.".into());
        }
        let mut identify = json!({"rpcVersion":1,"eventSubscriptions":0});
        let au = &hello["d"]["authentication"];
        if !au.is_null() {
            let pw = c["server_password"].as_str().ok_or("Check the OBS WebSocket password.")?;
            let hash = |data: String| STANDARD.encode(Sha256::digest(data.as_bytes()));
            let secret = hash(format!("{pw}{}", au["salt"].as_str().unwrap_or("")));
            identify["authentication"] = json!(hash(format!("{secret}{}", au["challenge"].as_str().unwrap_or(""))));
        }
        write(&mut ws, json!({"op":1,"d":identify})).await?;
        if packet(&mut ws).await?["op"] == 2 {
            return Ok(ws);
        }
    }
    Err("Open OBS and enable its WebSocket server under Tools.".into())
}
async fn request(ws: &mut Socket, kind: &str, data: Value) -> Answer {
    write(ws, json!({"op":6,"d":{"requestType":kind,"requestId":kind,"requestData":data}})).await?;
    loop {
        let msg = packet(ws).await?;
        if msg["op"] != 7 || msg["d"]["requestId"] != kind {
            continue;
        }
        let status = &msg["d"]["requestStatus"];
        if status["result"] != true {
            return Err(status["comment"].as_str().unwrap_or("OBS rejected this request.").to_owned());
        }
        return Ok(msg["d"]["responseData"].clone());
    }
}
async fn scene(ws: &mut Socket) -> Result<String, String> {
    let name = request(ws, "GetCurrentProgramScene", json!({})).await?["currentProgramSceneName"]
        .as_str()
        .ok_or("Choose a scene in OBS.")?
        .to_owned();
    let items = request(ws, "GetSceneItemList", json!({"sceneName":name})).await?;
    if !items["sceneItems"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|i| i["sceneItemEnabled"] == true && i["inputKind"].as_str().is_some_and(|s| s.starts_with("pipewire-")))
    {
        return Err("Add a visible PipeWire screen or window capture to the active OBS scene and grant access.".into());
    }
    Ok(name)
}
fn allowed(file: &str) -> bool {
    !file.starts_with('.')
        && !file.contains(['/', '\\', ':'])
        && matches!(file.rsplit('.').next(), Some("png" | "mp4" | "mkv" | "mov" | "webm"))
}
fn entry(path: &Path) -> Option<Value> {
    let file = path.file_name()?.to_str()?;
    if !allowed(file) {
        return None;
    }
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    let url = format!("app://captures/{}", crate::util::encode_uri_component(file));
    let image = file.ends_with(".png");
    let time = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64;
    Some(
        json!({"file":file,"url":url,"game":file.rsplit_once(" - ").map(|p|p.0).unwrap_or("OBS"),"time":time,"size":meta.len(),
 "kind":if image{"image"}else{"video"},"type":if image{"screenshot"}else{"video"},"image":if image{Some(url)}else{None}}),
    )
}
fn list(app: &AppHandle) -> Vec<Value> {
    let fav = setting(app, "linuxFavorites");
    let mut items: Vec<_> = std::fs::read_dir(dir())
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| entry(&e.path()))
        .collect();
    for item in &mut items {
        item["favorite"] = json!(fav.as_array().is_some_and(|a| a.contains(&item["file"])))
    }
    items.sort_by_key(|i| std::cmp::Reverse(i["time"].as_u64()));
    items
}
fn game(app: &AppHandle) -> String {
    let id = launcher(app).monitor.list()[0]["id"].as_str().unwrap_or("").to_owned();
    crate::library::find(app, &id)
        .and_then(|g| g["name"].as_str().map(str::to_string))
        .unwrap_or_else(|| "Desktop".into())
}
async fn control(app: &AppHandle, op: &str) -> Answer {
    let mut ws = connect().await?;
    let recording = request(&mut ws, "GetRecordStatus", json!({})).await?["outputActive"] == true;
    let replay = request(&mut ws, "GetReplayBufferStatus", json!({}))
        .await
        .is_ok_and(|v| v["outputActive"] == true);
    // Allow stopping a recording even if its source was subsequently removed.
    let stopping = recording && op == "record";
    let scene = if stopping { String::new() } else { scene(&mut ws).await? };
    if op == "state" {
        return Ok(json!({"status":"ready","hooked":true,"recording":recording,"replay":replay,"scene":scene,"game":game(app)}));
    }
    if op == "replay" {
        return request(&mut ws, if replay { "StopReplayBuffer" } else { "StartReplayBuffer" }, json!({})).await;
    }
    if op == "record" && !recording {
        request(&mut ws, "StartRecord", json!({})).await?;
        return Ok(json!({"started":true}));
    }
    let name = game(app)
        .replace(['/', '\\', ':'], "_")
        .trim_start_matches('.')
        .chars()
        .take(48)
        .collect::<String>();
    let dest = dir();
    tokio::fs::create_dir_all(&dest).await.map_err(|e| e.to_string())?;
    let stem = format!("{name} - {}", now_ms());
    let path = match op {
        "screenshot" => {
            let result = request(&mut ws, "GetSourceScreenshot", json!({"sourceName":scene,"imageFormat":"png"})).await?;
            let data = result["imageData"]
                .as_str()
                .and_then(|s| s.strip_prefix("data:image/png;base64,"))
                .ok_or("OBS returned no screenshot.")?;
            let bytes = STANDARD.decode(data).map_err(|_| "Invalid screenshot.")?;
            let path = dest.join(format!("{stem}.png"));
            tokio::fs::write(&path, bytes).await.map_err(|e| e.to_string())?;
            path
        }
        "record" | "clip" => {
            let video = if stopping {
                request(&mut ws, "StopRecord", json!({})).await?["outputPath"].clone()
            } else {
                let mut last = Value::Null;
                if let Ok(v) = request(&mut ws, "GetLastReplayBufferReplay", json!({})).await {
                    last = v["savedReplayPath"].clone();
                }
                request(&mut ws, "SaveReplayBuffer", json!({})).await?;
                let mut path = Value::Null;
                for _ in 0..24 {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    if let Ok(v) = request(&mut ws, "GetLastReplayBufferReplay", json!({})).await {
                        if v["savedReplayPath"].is_string() && v["savedReplayPath"] != last {
                            path = v["savedReplayPath"].clone();
                            break;
                        }
                    }
                }
                path
            };
            let src = Path::new(video.as_str().ok_or("Check the recording folder in OBS.")?);
            let file = src.file_name().and_then(|s| s.to_str()).ok_or("Missing video.")?;
            let ext = file.rsplit('.').next().unwrap_or("");
            let path = dest.join(format!("{stem}.{ext}"));
            if !src.is_absolute() || !allowed(file) || ext == "png" || !src.symlink_metadata().is_ok_and(|m| m.is_file()) {
                return Err("Saved in OBS. Use MP4, MKV, MOV or WebM for the launcher gallery.".into());
            }
            if src.parent() == Some(&dest) {
                src.to_owned()
            } else {
                tokio::fs::hard_link(src, &path)
                    .await
                    .map_err(|_| "Saved in OBS. Set its output to your Videos drive to include it in the gallery.")?;
                path
            }
        }
        _ => return Err("Unsupported capture action.".into()),
    };
    let item = entry(&path).ok_or("Could not read the capture.")?;
    send(app, "capture:saved", &item);
    Ok(item)
}
pub async fn dispatch(app: &AppHandle, op: &str, args: &[Value]) -> Answer {
    let arg = args.first().unwrap_or(&Value::Null);
    let id = arg.as_str().unwrap_or("");
    match op {
        "capture:dir" => Ok(json!(dir())),
        "capture:list" => Ok(json!(list(app))),
        "capture:last" => Ok(list(app).into_iter().next().unwrap_or_default()),
        "capture:favorite" if allowed(id) => {
            crate::ipc_common::save_settings(app, |s| {
                let mut items = s["linuxFavorites"].as_array().cloned().unwrap_or_default();
                items.retain(|v| v != arg);
                if args.get(1) == Some(&Value::Bool(true)) {
                    items.push(arg.clone())
                }
                s["linuxFavorites"] = json!(items);
            });
            Ok(json!(true))
        }
        "capture:delete" => {
            for file in arg.as_array().map(Vec::as_slice).unwrap_or(std::slice::from_ref(arg)) {
                let path = dir().join(file.as_str().filter(|s| allowed(s)).ok_or("Invalid capture.")?);
                if entry(&path).is_none() {
                    return Err("Capture missing.".into());
                }
                run("gio", &["trash", path.to_str().ok_or("Invalid path.")?]).await?;
            }
            Ok(json!(true))
        }
        "capture:action" if id == "open" => {
            let mut cmd = if let Some(obs) = program("obs") {
                std::process::Command::new(obs)
            } else {
                let mut c = std::process::Command::new("flatpak");
                c.args(["run", "com.obsproject.Studio"]);
                c
            };
            let mut child = cmd.spawn().map_err(|_| "Install OBS Studio first.")?;
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            Ok(json!(true))
        }
        "capture:action" | "capture:state" => {
            let state = op == "capture:state";
            if setting(app, "captureEnabled") != true {
                if state {
                    return Ok(json!({"status":"off","dir":dir()}));
                }
                return Err("Enable OBS capture first.".into());
            }
            let _guard = LOCK.try_lock().map_err(|_| "OBS is busy.")?;
            let result = tokio::time::timeout(Duration::from_secs(14), control(app, if state { "state" } else { id }))
                .await
                .unwrap_or_else(|_| Err("OBS timed out.".into()));
            if state {
                let mut v = result.unwrap_or_else(|e| json!({"status":"error","error":e}));
                v["dir"] = json!(dir());
                send(app, "capture:state", &v);
                Ok(v)
            } else {
                if let Err(e) = &result {
                    send(app, "notify", json!({"title":"OBS Studio","body":e,"error":true,"icon":"info"}))
                }
                result
            }
        }
        _ => Err("Unsupported capture operation.".into()),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn checks_for_active_pipewire_input_over_websocket() {
        tauri::async_runtime::block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                for visible in [false, true] {
                    for (method, data) in [
                        ("GetCurrentProgramScene", json!({"currentProgramSceneName":"Game"})),
                        (
                            "GetSceneItemList",
                            json!({"sceneItems":[{"sceneItemEnabled":visible,"inputKind":"pipewire-desktop-capture-source"}]}),
                        ),
                    ] {
                        let req = ws.next().await.unwrap().unwrap();
                        let req: Value = serde_json::from_str(req.to_text().unwrap()).unwrap();
                        assert_eq!(req["d"]["requestType"], method);
                        let msg = json!({"op":7,"d":{"requestId":method,"requestStatus":{"result":true},"responseData":data}});
                        ws.send(Message::Text(msg.to_string().into())).await.unwrap();
                    }
                }
            });
            let (mut socket, _) = connect_async(format!("ws://{addr}")).await.unwrap();
            assert!(scene(&mut socket).await.is_err());
            assert_eq!(scene(&mut socket).await.unwrap(), "Game");
            server.await.unwrap();
        });
    }

    #[test]
    fn capture_paths_stay_local() {
        assert!(allowed("My game - 123.mp4"));
        for p in ["../other.png", "/other.png", "clip.mp4/other.png", "file.sh", ".hidden.png"] {
            assert!(!allowed(p))
        }
    }
}
