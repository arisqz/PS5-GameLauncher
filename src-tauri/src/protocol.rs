//! The app:// protocol (port of the protocol.handle('app') block in main.js).
//! WebView2 reaches it as http://app.localhost/<root>/<file>:
//!   ui/        the interface itself (renderer/: embedded in release builds,
//!              read from the source folder in debug builds)
//!   art/       cached artwork
//!   avatar/    profile pictures
//!   sounds/    installed sound packs
//!   captures/  clips and screenshots, capthumbs/ their thumbnails
//!
//! The folders (all but ui/) are also mapped as host names that WebView2
//! serves itself (FOLDERS), and the page is given those URLs; this handler
//! still answers the old form (and the page falls back to it when WebView2
//! won't serve a file).
//!
//! Sony's files (main/localassets.json: the SST font, the PS5's icons, sounds
//! and pictures) are never built into the exe or kept in git: a release
//! carries them in ps5assets\ next to the exe (scripts/build-rust.js), and
//! a copy in <data folder>/ps5assets/ still works.

use crate::Launcher;
use std::{
    borrow::Cow,
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};
use tauri::{
    http::{header, Request, Response, StatusCode},
    AppHandle, Manager,
};

#[cfg(windows)]
pub const ORIGIN: &str = "http://app.localhost";
#[cfg(target_os = "linux")]
pub const ORIGIN: &str = "app://localhost";

pub fn is_ui_url(url: &tauri::Url) -> bool {
    url.as_str().strip_prefix(ORIGIN).is_some_and(|path| path.starts_with("/ui/"))
}

/// Folders WebView2 serves itself, straight from disk
/// (SetVirtualHostNameToFolderMapping, on the launcher's own windows only).
/// Through this protocol every file is handed over on the main thread (wry
/// copies it there): 84 MB of screenshots when the gallery opened was an
/// 82 ms stall (debug mode). Reserved ".example" names never reach the
/// network. Keep in step with FOLDERS in renderer/js/bridge.js.
///
/// (A launcher started from inside an MSIX app, e.g. the Claude desktop
/// app's terminal, sees a virtualized AppData that WebView2's own process
/// doesn't: files only in that copy fail with net::ERR_ACCESS_DENIED. The
/// page then falls back to this protocol for pictures and clips, bridge.js.)
#[cfg(windows)]
pub const FOLDERS: &[(&str, &str)] = &[
    ("art", "art.ps5launcher.example"),
    ("avatar", "avatar.ps5launcher.example"),
    ("sounds", "sounds.ps5launcher.example"),
    ("captures", "captures.ps5launcher.example"),
    ("capthumbs", "capthumbs.ps5launcher.example"),
];

/// app://<rest> as the page reaches it.
#[cfg(target_os = "linux")]
pub fn web_url(rest: &str) -> String {
    format!("{ORIGIN}/{rest}")
}

#[cfg(windows)]
pub fn web_url(rest: &str) -> String {
    let (root, tail) = rest.split_once('/').unwrap_or((rest, ""));
    match FOLDERS.iter().find(|(r, _)| *r == root) {
        Some((_, host)) => format!("https://{host}/{tail}"),
        None => format!("{ORIGIN}/{rest}"),
    }
}

/// A URL from the page back in its app:// form (None when it isn't one of ours).
pub fn app_url(s: &str) -> Option<String> {
    if let Some(rest) = s.strip_prefix(ORIGIN).and_then(|r| r.strip_prefix('/')) {
        return Some(format!("app://{rest}"));
    }
    #[cfg(target_os = "linux")]
    return None;
    #[cfg(windows)]
    {
        let (host, tail) = s.strip_prefix("https://")?.split_once('/')?;
        let host_lower = host.to_ascii_lowercase();
        FOLDERS.iter().find(|(_, h)| *h == host_lower).map(|(root, _)| format!("app://{root}/{tail}"))
    }
}

/// A page of the interface.
pub fn ui_page(page: &str) -> tauri::Url {
    format!("{ORIGIN}/ui/{page}").parse().unwrap()
}

/// Map FOLDERS in a new window of the launcher (made on about:blank), then
/// load its page (webview2::map_folders: the page must start after them).
#[cfg(windows)]
pub fn map_folders_and_load<R: tauri::Runtime>(app: &AppHandle, win: &tauri::WebviewWindow<R>, page: &str) {
    crate::webview2::map_folders(win, folders(app), Some(ui_page(page)));
}

#[cfg(windows)]
fn folders(app: &AppHandle) -> Vec<(&'static str, PathBuf)> {
    FOLDERS.iter().filter_map(|(root, host)| root_dir(app, root).map(|p| (*host, p))).collect()
}

/// Again when the capture folder changes.
#[cfg(windows)]
pub fn remap_folders(app: &AppHandle) {
    for label in ["main", "overlay"] {
        if let Some(w) = app.get_webview_window(label) {
            crate::webview2::map_folders(&w, folders(app), None);
        }
    }
}

fn mime(path: &str) -> &'static str {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "otf" => "font/otf",
        "ttf" => "font/ttf",
        "wav" => "audio/wav",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "mp4" => "video/mp4",
        "mkv" => "video/x-matroska",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
}

/// %XX decoding (the renderer builds these paths with encodeURIComponent).
pub fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = |c: u8| (c as char).to_digit(16);
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

type Res = Response<Cow<'static, [u8]>>;

fn status(code: StatusCode, text: &'static str) -> Res {
    Response::builder()
        .status(code)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Cow::Borrowed(text.as_bytes()))
        .unwrap()
}

/// The interface's own files in debug builds: straight from renderer/, so a
/// reload picks up changes without rebuilding.
fn ui_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("renderer")
}

/// main/localassets.json: the interface's paths that are Sony's files.
fn local_only(rel: &str) -> bool {
    static PATHS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    let paths = PATHS.get_or_init(|| {
        serde_json::from_str::<serde_json::Value>(include_str!("../../main/localassets.json"))
            .ok()
            .and_then(|v| v["paths"].as_array().map(|a| a.iter().filter_map(|p| p.as_str().map(String::from)).collect()))
            .unwrap_or_default()
    });
    paths.iter().any(|p| if p.ends_with('/') { rel.starts_with(p.as_str()) } else { rel == p })
}

/// The release's PS5 files: ps5assets\ next to the exe (scripts/build-rust.js puts them there).
fn ps5assets_dir() -> Option<&'static PathBuf> {
    static DIR: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    DIR.get_or_init(|| {
        #[cfg(windows)]
        let exe = std::env::current_exe().ok()?;
        #[cfg(target_os = "linux")]
        let exe = crate::linux::executable();
        Some(exe.with_file_name("ps5assets")).filter(|d| d.is_dir())
    }).as_ref()
}

fn root_dir(app: &AppHandle, root: &str) -> Option<PathBuf> {
    let l = app.state::<Launcher>();
    Some(match root {
        "art" => l.dirs.art.clone(),
        "avatar" => l.dirs.avatars.clone(),
        "sounds" => l.dirs.sounds.clone(),
        #[cfg(windows)]
        "captures" => crate::obs::dir(app),
        #[cfg(target_os = "linux")]
        "captures" => crate::linux::obs::dir(),
        #[cfg(windows)]
        "capthumbs" => crate::obs::thumb_dir(app),
        _ => return None,
    })
}

pub fn handle(app: &AppHandle, req: &Request<Vec<u8>>) -> Res {
    let path = percent_decode(req.uri().path());
    let mut parts = path.trim_start_matches('/').splitn(2, '/');
    let root = parts.next().unwrap_or("").to_string();
    let rel = parts.next().unwrap_or("");
    let rel = if rel.is_empty() && root == "ui" { "index.html" } else { rel };
    // Plain relative paths only: no "..", drive letters or backslashes.
    if rel.is_empty() || rel.split('/').any(|seg| seg.is_empty() || seg == "." || seg == ".." || seg.contains(['\\', ':'])) {
        return status(StatusCode::FORBIDDEN, "forbidden");
    }
    // yt-dlp's challenge scripts, run in a worker (jsruntime.rs).
    #[cfg(windows)]
    if root == "jsc" {
        return match crate::jsruntime::worker_script(rel) {
            Some(s) => Response::builder().status(StatusCode::OK).header(header::CONTENT_TYPE, "text/javascript; charset=utf-8").header(header::CACHE_CONTROL, "no-store").body(Cow::Owned(s.into_bytes())).unwrap(),
            None => status(StatusCode::NOT_FOUND, "not found"),
        };
    }
    // Local emulator trophy icons (RPCS3 / shadPS4), strictly from the allowlisted map in emu_achievements.rs.
    if root == "emuicon" {
        return match crate::emu_achievements::read_icon(app, rel) {
            Some(bytes) => Response::builder().status(StatusCode::OK).header(header::CONTENT_TYPE, "image/png").header(header::CACHE_CONTROL, "public, max-age=86400").header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*").body(Cow::Owned(bytes)).unwrap(),
            None => status(StatusCode::NOT_FOUND, "not found"),
        };
    }
    // Sony's files, from this PC's own copy when there is one. (Asked of the
    // built-in files, a missing one would come back as index.html: Tauri falls
    // back to it for any name it doesn't have.)
    if root == "ui" && local_only(rel) && (!cfg!(debug_assertions) || !ui_dir().join(rel).is_file()) {
        // The release's own (ps5assets\ next to the exe), else a copy in the data folder.
        let file = ps5assets_dir().map(|d| d.join(rel)).filter(|f| f.is_file()).unwrap_or_else(|| app.state::<Launcher>().dirs.data.join("ps5assets").join(rel));
        return serve_file(&file, rel, "no-cache", req.headers().get(header::RANGE).and_then(|v| v.to_str().ok()));
    }
    // Only distribution builds have a filtered, embedded frontend.
    if root == "ui" && !cfg!(debug_assertions) && cfg!(any(windows, feature = "custom-protocol")) {
        return match app.asset_resolver().get(rel.to_string()) {
            Some(a) => Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime(rel))
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .header(header::CACHE_CONTROL, "no-cache")
                .body(Cow::Owned(a.bytes))
                .unwrap(),
            None => status(StatusCode::NOT_FOUND, "not found"),
        };
    }
    let base = if root == "ui" { ui_dir() } else {
        match root_dir(app, &root) {
            Some(b) => b,
            None => return status(StatusCode::NOT_FOUND, "not found"),
        }
    };
    let file = base.join(rel);
    #[cfg(target_os = "linux")]
    if root=="captures" && (rel.contains('/') || file.is_symlink()) { return status(StatusCode::FORBIDDEN, "forbidden"); }
    let cache = if root == "ui" || root == "captures" { "no-cache" } else { "max-age=31536000" };
    serve_file(&file, rel, cache, req.headers().get(header::RANGE).and_then(|v| v.to_str().ok()))
}

fn serve_file(file: &Path, name: &str, cache: &str, range: Option<&str>) -> Res {
    let Ok(mut f) = fs::File::open(file) else { return status(StatusCode::NOT_FOUND, "not found") };
    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
    let base = || {
        Response::builder()
            .header(header::CONTENT_TYPE, mime(name))
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::CACHE_CONTROL, cache)
            .header(header::ACCEPT_RANGES, "bytes")
    };
    // Byte ranges: without a 206 a video counts as not seekable until it has
    // loaded completely, and jumping in a long clip snaps back to the start.
    if let Some(r) = range.and_then(|r| r.strip_prefix("bytes=")).and_then(|r| r.split_once('-')) {
        let (a, b) = (r.0.trim(), r.1.trim());
        if a.chars().all(|c| c.is_ascii_digit()) && b.chars().all(|c| c.is_ascii_digit()) && !(a.is_empty() && b.is_empty()) {
            let start = if !a.is_empty() { a.parse::<u64>().unwrap_or(0) } else { size.saturating_sub(b.parse::<u64>().unwrap_or(0)) };
            let end = if !a.is_empty() && !b.is_empty() { b.parse::<u64>().unwrap_or(0).min(size.saturating_sub(1)) } else { size.saturating_sub(1) };
            if start >= size || start > end {
                return base().status(StatusCode::RANGE_NOT_SATISFIABLE).header(header::CONTENT_RANGE, format!("bytes */{size}")).body(Cow::Borrowed(&[][..])).unwrap();
            }
            // Media elements ask for "bytes=N-": answer a few MB at a time.
            let end = end.min(start + 8 * 1024 * 1024 - 1);
            let len = (end - start + 1) as usize;
            let mut buf = vec![0u8; len];
            if f.seek(SeekFrom::Start(start)).is_err() || f.read_exact(&mut buf).is_err() {
                return status(StatusCode::NOT_FOUND, "not found");
            }
            return base()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"))
                .header(header::CONTENT_LENGTH, len.to_string())
                .body(Cow::Owned(buf))
                .unwrap();
        }
    }
    let mut buf = Vec::with_capacity(size as usize);
    if f.read_to_end(&mut buf).is_err() {
        return status(StatusCode::NOT_FOUND, "not found");
    }
    base().status(StatusCode::OK).header(header::CONTENT_LENGTH, buf.len().to_string()).body(Cow::Owned(buf)).unwrap()
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_launcher_ui_can_navigate() {
        assert!(is_ui_url(&ui_page("index.html")));
        for url in [
            format!("{ORIGIN}/art/game.png"),
            format!("{ORIGIN}.example/ui/index.html"),
            format!("{ORIGIN}/ui/../sounds/file"),
            "https://app.localhost/ui/index.html".into(),
            "https://localhost/ui/index.html".into(),
        ] {
            assert!(!is_ui_url(&url.parse().unwrap()), "{url}");
        }
    }

    #[test]
    fn media_urls_round_trip() {
        for rest in ["art/cover%20one.png", "sounds/pack/select.ogg", "avatar/avatar.jpg", "ui/index.html"] {
            let url = web_url(rest);
            assert_eq!(app_url(&url), Some(format!("app://{rest}")));
            #[cfg(target_os = "linux")]
            assert_eq!(url, format!("app://localhost/{rest}"));
        }
    }
}
