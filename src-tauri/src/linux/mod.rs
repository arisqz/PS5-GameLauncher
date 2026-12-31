// SPDX-License-Identifier: AGPL-3.0-only
//! Native Linux desktop shell. Never initialize Windows helpers or updaters here.
pub mod controller;
mod diagnostics;
pub mod discovery;
#[cfg(feature = "linux-electron")]
pub mod electron;
pub mod emulators;
pub mod games;
pub mod ipc;
mod layout;
mod rumble;
mod virtual_pad;
pub mod network;
pub mod obs;
pub mod secure;
mod storage;
pub mod system;
mod windows;
pub mod ytdlp;
use crate::{achievements, emu_achievements, ext_achievements, library, steamdownloads, steamfriends};

use crate::{data, store, util, APP};
use serde_json::{json, Value};
use std::io;
use std::os::linux::net::SocketAddrExt;
use std::os::unix::net::{SocketAddr, UnixListener, UnixStream};
use std::path::Path;
use std::sync::Arc;
use tauri::{AppHandle, Manager, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry};
use webkit2gtk::{SettingsExt, WebViewExt};

// webkit2gtk-rs 2.x lacks WebKitFeature bindings. Use the public webkit2gtk-4.1
// library API (WebKit 2.42+) on the UI thread, scoped to this WebView.
static DISPLAY_CADENCE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
fn use_display_cadence(settings: &webkit2gtk::Settings) -> bool {
    use glib::object::ObjectType;
    use std::ffi::{c_char, c_void, CStr};
    type Ptr = *mut c_void;
    extern "C" {
        fn webkit_settings_get_all_features() -> Ptr;
        fn webkit_feature_list_get_length(list: Ptr) -> u32;
        fn webkit_feature_list_get(list: Ptr, i: u32) -> Ptr;
        fn webkit_feature_get_identifier(feature: Ptr) -> *const c_char;
        fn webkit_settings_set_feature_enabled(settings: Ptr, feature: Ptr, enabled: i32);
        fn webkit_settings_get_feature_enabled(settings: Ptr, feature: Ptr) -> i32;
        fn webkit_feature_list_unref(list: Ptr);
    }
    // SAFETY: settings lives for this call. The owned list keeps each borrowed
    // feature and its identifier alive until the single unref below.
    unsafe {
        let list = webkit_settings_get_all_features();
        if list.is_null() {
            return false;
        }
        let ok = (0..webkit_feature_list_get_length(list)).any(|i| {
            let feature = webkit_feature_list_get(list, i);
            let id = webkit_feature_get_identifier(feature);
            if id.is_null() || CStr::from_ptr(id).to_bytes() != b"PreferPageRenderingUpdatesNear60FPS" {
                return false;
            }
            let ptr = settings.as_ptr().cast();
            webkit_settings_set_feature_enabled(ptr, feature, 0);
            webkit_settings_get_feature_enabled(ptr, feature) == 0
        });
        webkit_feature_list_unref(list);
        ok
    }
}

pub fn executable() -> std::path::PathBuf {
    std::env::var_os("APPIMAGE")
        .or_else(|| if cfg!(feature = "linux-electron") { std::env::var_os("PS5GL_LINUX_HOST") } else { None })
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_file())
        .unwrap_or_else(|| std::env::current_exe().expect("Launcher executable"))
}

pub struct Launcher {
    pub dirs: Arc<data::Dirs>,
    pub settings: store::Shared,
    pub library: store::Shared,
    pub lib: library::LibState,
    pub achievements: achievements::Achievements,
    pub emu_achievements: emu_achievements::EmuAchievements,
    pub ext_achievements: ext_achievements::ExtAchievements,
    pub downloads: steamdownloads::Downloads,
    pub friends: steamfriends::SteamFriends,
    pub monitor: games::Monitor,
    pub discord: crate::discord::Discord,
    pub theme: crate::thememusic::ThemeMusic,
    pub ytdlp: ytdlp::YtDlp,
}

impl Launcher {
    pub fn new(settings: store::Shared, library: store::Shared, dirs: Arc<data::Dirs>) -> Self {
        Self {
            settings,
            library,
            lib: library::LibState::default(),
            achievements: Default::default(),
            emu_achievements: emu_achievements::EmuAchievements::new(dirs.data.join("ra.json")),
            ext_achievements: Default::default(),
            downloads: steamdownloads::Downloads::new(&dirs.data),
            friends: steamfriends::SteamFriends::new(dirs.data.join("steamfriends.json")),
            monitor: Default::default(),
            discord: crate::discord::Discord::new(dirs.data.join("discord.json")),
            theme: crate::thememusic::ThemeMusic::new(&dirs.data),
            ytdlp: ytdlp::YtDlp::new(&dirs.data),
            dirs,
        }
    }
}

pub fn start(app: AppHandle) {
    controller::start(app.clone());
    library::init(&app);
    crate::discord::start(&app);
    let a = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        steamdownloads::start(&a).await;
        steamfriends::start(&a);
    });
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(1800)).await;
        if crate::setting(&app, "rescanOnStartup") != false || library::with_games(&app, |g| g.is_empty()) {
            library::scan(&app, true).await;
        } else {
            library::fetch_pending(&app).await;
        }
    });
}

pub fn stop(app: &AppHandle) {
    controller::stop();
    crate::thememusic::stop_fetch(app);
    tauri::async_runtime::block_on(crate::discord::close(app));
    steamdownloads::stop(app);
    steamfriends::stop(app);
    achievements::stop(app);
}

pub fn steam_running() -> bool {
    use std::{
        sync::Mutex,
        time::{Duration, Instant},
    };
    // The download list and its header both ask for Steam's status.
    static LAST: Mutex<Option<(Instant, bool)>> = Mutex::new(None);
    let mut cached = LAST.lock().unwrap();
    if let Some((at, running)) = *cached {
        if at.elapsed() < Duration::from_secs(2) {
            return running;
        }
    }
    let running = [discovery::home(), discovery::flatpak("com.valvesoftware.Steam")]
        .iter()
        .any(|home| {
            std::fs::read_to_string(home.join(".steam/steam.pid"))
                .ok()
                .and_then(|s| s.trim().parse::<u32>().ok())
                .is_some_and(|pid| std::fs::read_to_string(format!("/proc/{pid}/comm")).is_ok_and(|n| n.trim() == "steam"))
        })
        || games::program_running("steam");
    *cached = Some((Instant::now(), running));
    running
}

pub fn local_time(text: &str) -> Option<i64> {
    let parse = |a, b| text.get(a..b)?.parse::<i32>().ok();
    // SAFETY: tm is a plain C struct. mktime takes an initialized local
    // calendar time and resolves DST using the local timezone.
    let mut time: libc::tm = unsafe { std::mem::zeroed() };
    time.tm_year = parse(0, 4)? - 1900;
    time.tm_mon = parse(5, 7)? - 1;
    time.tm_mday = parse(8, 10)?;
    time.tm_hour = parse(11, 13)?;
    time.tm_min = parse(14, 16)?;
    time.tm_sec = parse(17, 19)?;
    time.tm_isdst = -1;
    let seconds = unsafe { libc::mktime(&mut time) };
    (seconds >= 0).then_some(seconds * 1000)
}

// The current diagnostics collector depends on Chromium and Win32.
pub mod debug {
    pub fn http(_: &str, _: u16) {}
    pub fn network_error(_: &str, _: &reqwest::Error) {}
    pub fn cache(_: &str) {}
}

fn address(dir: &Path) -> io::Result<SocketAddr> {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(dir.canonicalize()?.as_os_str().as_encoded_bytes());
    // SAFETY: geteuid has no arguments or preconditions.
    let uid = unsafe { libc::geteuid() };
    SocketAddr::from_abstract_name(format!("ps5gl-{uid}-{hash:x}"))
}

/// Binding is atomic and the kernel releases the name even after a crash.
/// A second invocation connects once to request focus. No commands or
/// arguments are accepted over the socket.
pub fn single_instance(dir: &Path) -> io::Result<bool> {
    std::fs::create_dir_all(dir)?;
    let address = address(dir)?;
    let listener = match UnixListener::bind_addr(&address) {
        Ok(listener) => listener,
        Err(e) if e.kind() == io::ErrorKind::AddrInUse => {
            UnixStream::connect_addr(&address)?;
            return Ok(false);
        }
        Err(e) => return Err(e),
    };
    std::thread::spawn(move || {
        while let Ok((stream, _)) = listener.accept() {
            drop(stream);
            if let Some(window) = APP.get().and_then(|app| app.get_webview_window("main")) {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
    });
    Ok(true)
}

fn window_state(w: &WebviewWindow) -> Value {
    json!({
        "focused": w.is_focused().unwrap_or(false),
        "fullscreen": w.is_fullscreen().unwrap_or(false),
        "maximized": w.is_maximized().unwrap_or(false)
    })
}

pub fn build_window(builder: WebviewWindowBuilder<'_, Wry, AppHandle>) -> tauri::Result<WebviewWindow> {
    let win = builder
        .data_directory(data::data_dir().join("webkit"))
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build()?;
    win.with_webview(|wv| {
        if let Some(settings) = wv.inner().settings() {
            let _ = DISPLAY_CADENCE.set(use_display_cadence(&settings));
            settings.set_media_playback_requires_user_gesture(false);
            settings.set_enable_write_console_messages_to_stdout(cfg!(debug_assertions));
        }
    })?;
    let app = win.app_handle().clone();
    win.on_window_event(move |event| {
        if matches!(event, WindowEvent::Focused(_) | WindowEvent::Resized(_)) {
            if let Some(w) = app.get_webview_window("main") {
                util::send(&app, "window:state", window_state(&w));
            }
        }
    });
    Ok(win)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_listener_per_canonical_profile() {
        let path = std::env::temp_dir();
        let addr = address(&path).unwrap();
        let listener = UnixListener::bind_addr(&addr).unwrap();
        let alias = address(&path.join(".")).unwrap();
        assert_eq!(UnixListener::bind_addr(&alias).unwrap_err().kind(), io::ErrorKind::AddrInUse);
        UnixStream::connect_addr(&alias).unwrap();
        listener.accept().unwrap();
        drop(listener);
        UnixListener::bind_addr(&addr).unwrap();
    }
}
