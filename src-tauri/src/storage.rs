//! Settings › Storage › Games and Apps (port of main/storage.js), like the
//! PS5's storage screens: the PC's drives, the games installed on each with
//! their size, and deleting them. Steam games are uninstalled the way Steam
//! does it (steamdownloads.rs); a PC game's folder is only deleted when it is
//! clearly that game's own.

use crate::util::{basename, dirname, normalize, now_ms, send, truthy};
use crate::{launcher, library, scanner, steamdownloads};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        LazyLock, Mutex,
    },
};
use tauri::AppHandle;

fn launcher_name(source: &str) -> Option<&'static str> {
    match source {
        "epic" => Some("Epic Games Launcher"),
        "ubisoft" => Some("Ubisoft Connect"),
        "xbox" => Some("the Xbox app"),
        _ => None,
    }
}

static SHORTCUT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.(lnk|url)$").unwrap());

fn lower(p: &str) -> String {
    normalize(p).trim_end_matches(['\\', '/']).to_lowercase()
}

/// a is b, or b is inside a.
fn contains(a: &str, b: &str) -> bool {
    let (x, y) = (lower(a), lower(b));
    y == x || y.starts_with(&format!("{x}\\"))
}

fn drive_root(p: &str) -> String {
    let n = normalize(p);
    if n.len() >= 2 && n.as_bytes()[1] == b':' {
        format!("{}\\", &n[..2])
    } else if let Some(rest) = n.strip_prefix("\\\\") {
        let parts: Vec<&str> = rest.splitn(3, '\\').collect();
        if parts.len() >= 2 {
            format!("\\\\{}\\{}\\", parts[0], parts[1])
        } else {
            String::new()
        }
    } else if n.starts_with('\\') {
        "\\".into()
    } else {
        String::new()
    }
}

/// Bytes in a folder (files only; links and NTFS junctions aren't followed), or in one file.
pub fn folder_size(dir: &str) -> u64 {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    match fs::symlink_metadata(dir) {
        Ok(m) if m.is_file() => return m.len(),
        Ok(m) if m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 => return 0,
        Ok(_) => {}
        Err(_) => return 0,
    }
    let mut total = 0;
    let mut stack = vec![PathBuf::from(dir)];
    while let Some(d) = stack.pop() {
        let Ok(rd) = fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(e.path()) else { continue };
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                continue;
            }
            if meta.is_dir() {
                stack.push(e.path());
            } else if meta.is_file() {
                total += meta.len();
            }
        }
    }
    total
}

pub struct Storage {
    cache_file: PathBuf,
    /// lower(root) -> bytes (in the order measured, as the file keeps them)
    sizes: Mutex<Map<String, Value>>,
    /// roots measured since the launcher started
    measured: Mutex<HashSet<String>>,
    measuring: AtomicBool,
    deleting: AtomicBool,
}

impl Storage {
    pub fn new(data_dir: &Path) -> Self {
        let cache_file = data_dir.join("game-sizes.json");
        let sizes = fs::read_to_string(&cache_file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| v.as_object().cloned()).unwrap_or_default();
        let sizes = sizes.into_iter().map(|(k, v)| (k, json!(crate::util::num(&v)))).collect();
        Self { cache_file, sizes: Mutex::new(sizes), measured: Mutex::new(HashSet::new()), measuring: AtomicBool::new(false), deleting: AtomicBool::new(false) }
    }
}

fn st(app: &AppHandle) -> &Storage {
    &launcher(app).inner().storage
}

/// Folders a game folder may never be (or contain): system, user and library roots.
fn protected_paths(app: &AppHandle) -> Vec<String> {
    let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    let home = env("USERPROFILE").unwrap_or_default();
    let mut list: Vec<String> = vec![env("SystemRoot").unwrap_or_else(|| "C:\\Windows".into())];
    list.extend([env("ProgramFiles"), env("ProgramFiles(x86)"), env("ProgramData")].into_iter().flatten());
    list.push(dirname(&home));
    list.push(home.clone());
    for d in ["Desktop", "Documents", "Downloads", "Music", "Pictures", "Videos", "AppData"] {
        list.push(crate::util::join(&[&home, d]));
    }
    if let Some(f) = launcher(app).settings.lock().unwrap().data["folders"].as_array() {
        list.extend(f.iter().filter_map(|x| x.as_str().map(str::to_string)));
    }
    if let Some(sp) = steamdownloads::steam_path(app) {
        list.push(sp);
        for l in steamdownloads::libs(app) {
            list.push(crate::util::join(&[&l, "common"]));
            list.push(dirname(&l));
            list.push(l);
        }
    }
    list.into_iter().filter(|p| !p.is_empty()).collect()
}

/// The program a shortcut or manually added game starts.
fn exe_of(g: &Value) -> String {
    let t = g["exe"].as_str().filter(|e| !e.is_empty()).or_else(|| (g["launch"]["type"] == "exe").then(|| g["launch"]["target"].as_str().unwrap_or(""))).unwrap_or("");
    if Path::new(t).is_absolute() {
        t.to_string()
    } else {
        String::new()
    }
}

struct At {
    root: Option<String>,
    drive: Option<String>,
    deletable: bool,
    reason: Option<&'static str>,
    launcher: Option<&'static str>,
}

/// Where a game lives and whether the launcher may delete it. PC games added
/// as shortcuts point at their program; their folder is the outermost folder
/// above it named like the game. It is not deletable when that can't be told,
/// when the program is shared (one emulator for several games), or when the
/// folder holds other games or a system or library folder.
fn locate(g: &Value, games: &[Value], guard: &[String]) -> Option<At> {
    let ok = |root: String| Some(At { root: Some(root), drive: None, deletable: true, reason: None, launcher: None });
    if g["installed"] == false {
        return None;
    }
    let s = |k: &str| g[k].as_str().unwrap_or("").to_string();
    if g["source"] == "steam" {
        let d = s("installDir");
        if d.is_empty() || basename(&d).to_lowercase() == "common" || !Path::new(&d).exists() {
            return None;
        }
        return ok(d);
    }
    // An emulated game is its ROM file (the emulator is shared, never deleted).
    if g["source"] == "emulator" {
        let p = s("path");
        if p.is_empty() || !Path::new(&p).exists() {
            return None;
        }
        return ok(p);
    }
    if g["source"] == "epic" {
        let d = s("installDir");
        if d.is_empty() || !Path::new(&d).exists() {
            return None;
        }
        return Some(At { root: Some(d), drive: None, deletable: true, reason: None, launcher: None });
    }
    if let Some(name) = launcher_name(g["source"].as_str().unwrap_or("")) {
        let d = s("installDir");
        if d.is_empty() || !Path::new(&d).exists() {
            return None;
        }
        return Some(At { root: Some(d), drive: None, deletable: false, reason: Some("launcher"), launcher: Some(name) });
    }
    let exe = exe_of(g);
    let mut root: Option<String> = None;
    if g["source"] == "folder" && !s("installDir").is_empty() && !SHORTCUT.is_match(&s("path")) {
        root = Some(s("installDir"));
    } else if !exe.is_empty() {
        let mut dir = dirname(&exe);
        while dir != dirname(&dir) {
            if scanner::similarity(&basename(&dir), &s("name")) >= 0.5 {
                root = Some(dir.clone());
            }
            dir = dirname(&dir);
        }
    }
    if exe.is_empty() && root.is_none() {
        return None; // a link to a website or a store: nothing on disk
    }
    let where_ = root.clone().unwrap_or_else(|| exe.clone());
    if !Path::new(&where_).exists() {
        return None;
    }
    let same = |o: &Value| std::ptr::eq(o, g) || (o["id"] == g["id"]);
    if !exe.is_empty() && games.iter().any(|o| !same(o) && lower(&exe_of(o)) == lower(&exe)) {
        return Some(At { root: None, drive: Some(where_), deletable: false, reason: Some("shared"), launcher: None });
    }
    let Some(root) = root else { return Some(At { root: None, drive: Some(where_), deletable: false, reason: Some("unknown"), launcher: None }) };
    let others: Vec<String> = games.iter().filter(|o| !same(o) && o["installed"] != false).flat_map(|o| [o["installDir"].as_str().unwrap_or("").to_string(), exe_of(o)]).filter(|p| !p.is_empty()).collect();
    let unsafe_ = drive_root(&root).to_lowercase() == format!("{}\\", lower(&root)) || guard.iter().any(|p| contains(&root, p) || lower(p) == lower(&root)) || others.iter().any(|p| contains(&root, p));
    Some(At { root: Some(root), drive: None, deletable: !unsafe_, reason: if unsafe_ { Some("unknown") } else { None }, launcher: None })
}

pub async fn drives(app: &AppHandle) -> Value {
    let list = launcher(app).system.request("drives", json!({}), 5000).await.ok().filter(|v| v.is_array());
    let list = match list {
        Some(l) => l,
        None => {
            // Without the helper: every drive letter that answers.
            let mut out = Vec::new();
            for l in "CDEFGHIJKLMNOPQRSTUVWXYZ".chars() {
                if let Some((total, free)) = crate::winapi::disk_space(&format!("{l}:\\")) {
                    out.push(json!({ "root": format!("{l}:\\"), "label": "", "total": total, "free": free }));
                }
            }
            Value::Array(out)
        }
    };
    Value::Array(
        list.as_array()
            .into_iter()
            .flatten()
            .map(|d| {
                let mut m = d.as_object().cloned().unwrap_or_default();
                let root = d["root"].as_str().unwrap_or("");
                m.insert("letter".into(), json!(root.chars().take(2).collect::<String>().to_uppercase()));
                Value::Object(m)
            })
            .collect(),
    )
}

/// Drives and installed games, with the sizes known so far (the rest are measured in the background).
pub async fn info(app: &AppHandle) -> Value {
    let games = library::games(app);
    let guard = protected_paths(app);
    let running: HashSet<String> = launcher(app).monitor.list().as_array().into_iter().flatten().filter_map(|r| r["id"].as_str().map(str::to_string)).collect();
    let (items, todo) = {
        let games2 = games.clone();
        let sizes = st(app).sizes.lock().unwrap().clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut items = Vec::new();
            let mut todo = Vec::new();
            for g in &games2 {
                let Some(at) = locate(g, &games2, &guard) else { continue };
                let key = at.root.as_deref().map(lower);
                let mut size = Value::Null;
                if g["source"] == "steam" && crate::util::num(&g["sizeOnDisk"]) > 0.0 {
                    size = g["sizeOnDisk"].clone();
                } else if let Some(v) = key.as_ref().and_then(|k| sizes.get(k)) {
                    size = v.clone();
                }
                let place = at.root.clone().or(at.drive.clone()).unwrap_or_default();
                let item = json!({
                    "id": g["id"], "name": g["name"], "source": g["source"],
                    "category": g["category"].as_str().filter(|c| !c.is_empty()).unwrap_or("game"),
                    "root": at.root, "drive": drive_root(&place).chars().take(2).collect::<String>().to_uppercase(),
                    "size": size,
                    "lastUsed": crate::util::num(&g["lastPlayed"]).max(crate::util::num(&g["steamLastPlayed"])),
                    "addedAt": if truthy(&g["addedAt"]) { g["addedAt"].clone() } else { json!(0) },
                    "running": false, "deletable": at.deletable, "reason": at.reason, "launcher": at.launcher,
                });
                if let Some(root) = &at.root {
                    if !(g["source"] == "steam" && truthy(&item["size"])) {
                        todo.push(root.clone());
                    }
                }
                items.push(item);
            }
            (items, todo)
        })
        .await
        .unwrap_or_default()
    };
    let items: Vec<Value> = items
        .into_iter()
        .map(|mut it| {
            it["running"] = json!(running.contains(it["id"].as_str().unwrap_or("")));
            it
        })
        .collect();
    measure(app, todo);
    let drives = drives(app).await;
    let drives: Vec<Value> = drives
        .as_array()
        .into_iter()
        .flatten()
        .map(|d| {
            let on: Vec<&Value> = items.iter().filter(|it| it["drive"] == d["letter"]).collect();
            let mut m = d.as_object().cloned().unwrap_or_default();
            m.insert("count".into(), json!(on.len()));
            m.insert("games".into(), json!(on.iter().map(|it| crate::util::num(&it["size"])).sum::<f64>()));
            Value::Object(m)
        })
        .collect();
    json!({ "drives": drives, "games": items, "deleting": st(app).deleting.load(Ordering::SeqCst) })
}

/// Folder sizes not measured yet in this run: one after another, telling the window as they come in.
fn measure(app: &AppHandle, roots: Vec<String>) {
    let s = st(app);
    let todo: Vec<String> = {
        let measured = s.measured.lock().unwrap();
        roots.into_iter().filter(|r| !measured.contains(&lower(r))).collect()
    };
    if todo.is_empty() || s.measuring.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let s = st(&app);
        let mut last = 0;
        for root in todo {
            let key = lower(&root);
            if !s.measured.lock().unwrap().insert(key.clone()) {
                continue;
            }
            let size = folder_size(&root);
            s.sizes.lock().unwrap().insert(key, json!(size));
            if now_ms() - last > 700 {
                last = now_ms();
                send(&app, "storage:changed", Value::Null);
            }
        }
        let text = Value::Object(s.sizes.lock().unwrap().clone()).to_string();
        let _ = fs::write(&s.cache_file, text);
        send(&app, "storage:changed", Value::Null);
        s.measuring.store(false, Ordering::SeqCst);
    });
}

/// Delete games: Steam ones through one quiet Steam restart, PC ones by
/// deleting their folder (for good) and putting their shortcut in the Recycle
/// Bin so the library forgets them. Returns what went and what didn't.
pub async fn remove(app: &AppHandle, ids: Vec<Value>) -> Result<Value, String> {
    let s = st(app);
    if s.deleting.load(Ordering::SeqCst) {
        return Err("Games are being deleted already.".into());
    }
    let games = library::games(app);
    let guard = protected_paths(app);
    let running: HashSet<String> = launcher(app).monitor.list().as_array().into_iter().flatten().filter_map(|r| r["id"].as_str().map(str::to_string)).collect();
    let (mut deleted, mut failed): (Vec<Value>, Vec<Value>) = (Vec::new(), Vec::new());
    let mut steam: Vec<Value> = Vec::new();
    let mut pc: Vec<(Value, String)> = Vec::new();
    for id in ids {
        let g = library::find(app, &crate::util::js_str(&id));
        let at = g.as_ref().and_then(|g| locate(g, &games, &guard));
        match (g, at) {
            (Some(g), Some(at)) if at.deletable => {
                if running.contains(g["id"].as_str().unwrap_or("")) {
                    failed.push(json!({ "id": id, "error": "Close the game first." }));
                } else if g["source"] == "steam" {
                    steam.push(g);
                } else {
                    pc.push((g, at.root.unwrap_or_default()));
                }
            }
            _ => failed.push(json!({ "id": id, "error": "It can’t be deleted here." })),
        }
    }
    s.deleting.store(true, Ordering::SeqCst);
    send(app, "storage:changed", Value::Null);
    if !steam.is_empty() {
        let appids: Vec<String> = steam.iter().map(|g| crate::util::js_str(&g["steamAppId"])).collect();
        match steamdownloads::uninstall(app, appids).await {
            Ok(gone) => {
                for g in &steam {
                    if gone.contains(&crate::util::js_str(&g["steamAppId"])) {
                        deleted.push(g["id"].clone());
                    } else {
                        failed.push(json!({ "id": g["id"], "error": "Steam kept it." }));
                    }
                }
            }
            Err(e) => {
                for g in &steam {
                    failed.push(json!({ "id": g["id"], "error": e }));
                }
            }
        }
    }
    for (g, root) in pc {
        let r = {
            let root = root.clone();
            tauri::async_runtime::spawn_blocking(move || {
                for _ in 0..4 {
                    let gone = if Path::new(&root).is_dir() { fs::remove_dir_all(&root) } else { fs::remove_file(&root) };
                    if gone.is_ok() || !Path::new(&root).exists() {
                        break;
                    }
                    if Path::new(&root).is_dir() {
                        use std::os::windows::process::CommandExt;
                        let _ = std::process::Command::new("cmd")
                            .args(["/c", "rmdir", "/s", "/q", &root])
                            .creation_flags(0x0800_0000)
                            .output();
                        if !Path::new(&root).exists() {
                            break;
                        }
                    }
                    std::thread::sleep(std::time::Duration::from_millis(120));
                }
                if Path::new(&root).exists() {
                    Err("Some files are in use.".to_string())
                } else {
                    Ok(())
                }
            })
            .await
            .unwrap_or_else(|e| Err(e.to_string()))
        };
        match r {
            Ok(()) => {
                let p = g["path"].as_str().unwrap_or("");
                if SHORTCUT.is_match(p) && Path::new(p).exists() {
                    crate::winapi::trash(p);
                }
                if g["source"] == "manual" {
                    library::forget(app, g["id"].as_str().unwrap_or(""));
                }
                if g["source"] == "epic" {
                    let app_name = g["id"].as_str().unwrap_or("").strip_prefix("epic-").unwrap_or("").to_string();
                    let root_l = lower(&root);
                    let mdir = crate::scanner::epic_manifests_dir();
                    if let Ok(rd) = fs::read_dir(&mdir) {
                        for ent in rd.flatten() {
                            let path = ent.path();
                            if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("item")) {
                                continue;
                            }
                            if let Ok(raw) = fs::read_to_string(&path) {
                                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                                    let an = v["AppName"].as_str().unwrap_or("");
                                    let loc = v["InstallLocation"].as_str().unwrap_or("");
                                    if (!app_name.is_empty() && an == app_name) || (!root_l.is_empty() && lower(loc) == root_l) {
                                        let _ = fs::remove_file(&path);
                                    }
                                }
                            }
                        }
                    }
                    let v2_inst = Path::new(&std::env::var("LOCALAPPDATA").unwrap_or_default()).join("com.epicgames.eglv2").join("installations.jsonl");
                    if let Ok(raw) = fs::read_to_string(&v2_inst) {
                        let kept: Vec<&str> = raw
                            .lines()
                            .enumerate()
                            .filter(|(idx, line)| {
                                if *idx == 0 {
                                    return true;
                                }
                                let Ok(v) = serde_json::from_str::<Value>(line) else { return true };
                                let an = v["artifactId"].as_str().or_else(|| v["appName"].as_str()).or_else(|| v["AppName"].as_str()).unwrap_or("");
                                let loc = v["dir"].as_str().or_else(|| v["installLocation"].as_str()).or_else(|| v["InstallLocation"].as_str()).unwrap_or("");
                                !((!app_name.is_empty() && an == app_name) || (!root_l.is_empty() && lower(loc) == root_l))
                            })
                            .map(|(_, line)| line)
                            .collect();
                        let _ = fs::write(&v2_inst, kept.join("\n") + if kept.is_empty() { "" } else { "\n" });
                    }
                }
                // Installed through Legendary: it forgets the install too.
                if g["launch"]["type"] == "legendary" {
                    crate::legendary::forget_install(app, g["launch"]["app"].as_str().unwrap_or("")).await;
                }
                s.sizes.lock().unwrap().remove(&lower(&root));
                deleted.push(g["id"].clone());
            }
            Err(e) => failed.push(json!({ "id": g["id"], "error": e })),
        }
    }
    s.deleting.store(false, Ordering::SeqCst);
    if !deleted.is_empty() {
        library::scan(app, true).await;
    }
    send(app, "storage:changed", Value::Null);
    Ok(json!({ "deleted": deleted, "failed": failed }))
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let ty = entry.file_type().map_err(|e| e.to_string())?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else {
            fs::copy(&from, &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub async fn move_drive(app: &AppHandle, id: &str, target_drive: &str) -> Result<Value, String> {
    let Some(g) = library::find(app, id) else {
        return Err("Game not found.".into());
    };
    let path_str = g["path"].as_str().unwrap_or("");
    let is_lnk = lower(path_str).ends_with(".lnk");
    let games = library::games(app);
    let guard = protected_paths(app);
    let at = locate(&g, &games, &guard);
    let src_dir = match at {
        Some(At { root: Some(root), deletable: true, .. }) if Path::new(&root).is_dir() => root,
        _ => return Err("Cannot detect a dedicated install folder for this game.".into()),
    };
    if guard.iter().any(|p| lower(&src_dir) == lower(p) || contains(&src_dir, p)) {
        return Err("Cannot move a protected or shared library folder.".into());
    }

    let cur_root = drive_root(&src_dir);
    let dst_root = drive_root(target_drive);
    if dst_root.is_empty() || cur_root.eq_ignore_ascii_case(&dst_root) {
        return Err("Please choose a different drive.".into());
    }
    let folder_name = basename(&src_dir);
    if folder_name.is_empty() {
        return Err("Invalid game folder name.".into());
    }
    let dst_dir = PathBuf::from(&dst_root).join("Games").join(&folder_name);
    if dst_dir.exists() {
        return Err(format!("Destination already exists: {}", dst_dir.display()));
    }

    let src_clone = src_dir.clone();
    let dst_clone = dst_dir.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        copy_dir_recursive(Path::new(&src_clone), &dst_clone)?;
        fs::remove_dir_all(Path::new(&src_clone)).map_err(|e| {
            format!("Copied to new drive, but failed to remove old folder: {e}")
        })?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;

    let src_norm = lower(&src_dir);
    let dst_str = normalize(&dst_dir.to_string_lossy());
    let rewrite = |val: &str| -> String {
        if contains(&src_norm, val) {
            let suffix = &normalize(val)[src_dir.trim_end_matches(['\\', '/']).len()..];
            format!("{dst_str}{suffix}")
        } else {
            val.to_string()
        }
    };

    let mut patch = Map::new();
    if !is_lnk {
        patch.insert("folder".into(), json!(dst_str));
        if let Some(p) = g["path"].as_str() {
            patch.insert("path".into(), json!(rewrite(p)));
        }
    }
    if let Some(d) = g["installDir"].as_str().filter(|s| !s.is_empty()) {
        patch.insert("installDir".into(), json!(rewrite(d)));
    }
    if let Some(e) = g["exe"].as_str().filter(|s| !s.is_empty()) {
        patch.insert("exe".into(), json!(rewrite(e)));
    }
    if let Some(mut launch) = g.get("launch").and_then(|v| v.as_object()).cloned() {
        if let Some(t) = launch.get("target").and_then(|v| v.as_str()).map(str::to_string) {
            launch.insert("target".into(), json!(rewrite(&t)));
        }
        if let Some(cwd) = launch.get("cwd").and_then(|v| v.as_str()).map(str::to_string) {
            launch.insert("cwd".into(), json!(rewrite(&cwd)));
        }
        patch.insert("launch".into(), Value::Object(launch));
    }

    if is_lnk && Path::new(path_str).is_file() {
        let lnk_path = path_str.to_string();
        let old_prefix = src_dir.trim_end_matches(['\\', '/']).to_string();
        let new_prefix = dst_str.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let ps = format!(
                "$sh = New-Object -ComObject WScript.Shell; $sc = $sh.CreateShortcut('{lnk}'); \
                 if ($sc.TargetPath -and $sc.TargetPath.ToLower().StartsWith('{old}')) {{ $sc.TargetPath = '{new}' + $sc.TargetPath.Substring({len}); }} \
                 if ($sc.WorkingDirectory -and $sc.WorkingDirectory.ToLower().StartsWith('{old}')) {{ $sc.WorkingDirectory = '{new}' + $sc.WorkingDirectory.Substring({len}); }} \
                 $sc.Save()",
                lnk = lnk_path.replace('\'', "''"),
                old = old_prefix.to_lowercase().replace('\'', "''"),
                new = new_prefix.replace('\'', "''"),
                len = old_prefix.len()
            );
            let _ = std::process::Command::new("powershell")
                .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps])
                .status();
        })
        .await;
    }

    let updated = library::update(app, id, &Value::Object(patch));
    library::publish(app, true);
    send(app, "storage:changed", Value::Null);
    Ok(updated)
}
