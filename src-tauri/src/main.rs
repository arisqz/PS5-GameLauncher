// No console window in release builds.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod data;
mod files;
mod ipc_common;
mod protocol;
mod soundpacks;
mod store;
mod metadata;
mod sgdb;
#[cfg_attr(target_os = "linux", allow(dead_code))]
mod util;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
use linux::{debug, games, ipc, secure, ytdlp, Launcher};

// Native desktop services still specific to the Windows backend.
mod achievements;
#[cfg(windows)]
mod controller;
#[cfg(windows)]
mod debug;
mod discord;
mod emu_achievements;
mod ext_achievements;
mod emulators;
mod emus;
#[cfg(windows)]
mod epicdownloads;
#[cfg(windows)]
mod encoders;
#[cfg(windows)]
mod gamepass;
#[cfg(windows)]
mod games;
#[cfg(windows)]
mod gaming;
mod guide;
#[cfg(windows)]
mod tv;
#[cfg(windows)]
mod gpu;
#[cfg(windows)]
mod ipc;
#[cfg(windows)]
mod jsruntime;
#[cfg(windows)]
mod launcher;
#[cfg(windows)]
mod legendary;
mod library;
#[cfg(windows)]
mod monitor;
#[cfg(windows)]
mod network;
#[cfg(windows)]
mod obs;
#[cfg(windows)]
mod overlay;
mod scanner;
#[cfg(windows)]
mod secure;
#[cfg(windows)]
mod spotify;
#[cfg(windows)]
mod startup;
mod steamdownloads;
mod steamfriends;
mod steamowned;
mod steamstore;
#[cfg(windows)]
mod storage;
#[cfg(windows)]
mod system;
mod thememusic;
#[cfg(windows)]
mod updater;
mod vdf;
#[cfg(windows)]
mod webview;
#[cfg(windows)]
mod webview2;
#[cfg(windows)]
mod winapi;
#[cfg(windows)]
mod xboxinstalls;
#[cfg(windows)]
mod xboxlive;
#[cfg(windows)]
mod ytdlp;

use serde_json::{json, Value};
use std::sync::Arc;
#[cfg(windows)]
use std::sync::OnceLock;
use store::JsonStore;
#[cfg(windows)]
use winapi::clipboard_text;
#[cfg(target_os = "linux")]
use linux::secure::clipboard_text;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
#[cfg(windows)]
use tauri::Runtime;

/// Shared launcher state (the counterpart of the stores and managers that
/// main/main.js keeps in its closure).
#[cfg(windows)]
pub struct Launcher {
    pub dirs: Arc<data::Dirs>,
    pub settings: store::Shared,
    pub library: store::Shared,
    pub lib: library::LibState,
    pub system: Arc<system::SystemBridge>,
    pub monitor: monitor::GameMonitor,
    pub games: games::GamesState,
    pub overlay: overlay::OverlayState,
    pub controller: controller::ControllerState,
    pub discord: discord::Discord,
    pub spotify: spotify::Spotify,
    pub obs: obs::ObsState,
    pub downloads: steamdownloads::Downloads,
    pub friends: steamfriends::SteamFriends,
    pub achievements: achievements::Achievements,
    pub emu_achievements: emu_achievements::EmuAchievements,
    pub ext_achievements: ext_achievements::ExtAchievements,
    pub updater: updater::Updater,
    pub ytdlp: ytdlp::YtDlp,
    pub theme: thememusic::ThemeMusic,
    pub storage: storage::Storage,
    /// The newest capture, for the quick menu's card.
    pub last_capture: std::sync::Mutex<Value>,
}

pub fn launcher(app: &tauri::AppHandle) -> tauri::State<'_, Launcher> {
    app.state::<Launcher>()
}

/// A setting's current value.
pub fn setting(app: &tauri::AppHandle, k: &str) -> Value {
    launcher(app).settings.lock().unwrap().data[k].clone()
}

/// Never navigate away from the app's own pages.
pub fn stay_in_app(url: &tauri::Url) -> bool {
    protocol::is_ui_url(url)
}

/// Chromium switches for every WebView2 window (they share one browser
/// process, so they must be the same): the Electron version's switches
/// (main.js), plus what WebView2 itself needs off (Edge's mini menu and
/// SmartScreen). The audio and network services run inside WebView2's browser
/// process instead of a process each: ~25 MB and 2 processes less (sounds,
/// theme music and pictures from the web checked). (Making an audio context
/// takes WebView2 8-20 ms either way, so sound.js builds it ahead of input.)
#[cfg(windows)]
static BROWSER_ARGS: OnceLock<String> = OnceLock::new();

#[cfg(windows)]
fn browser_args_for(hardware_acceleration: bool, debug_mode: bool) -> String {
    let testing = cfg!(debug_assertions) || std::env::args().any(|x| x == "--remote-debug");
    // Tuning experiments (debug builds or --remote-debug only): more switches.
    let env = |k: &str| if testing { std::env::var(k).ok().filter(|v| !v.is_empty()) } else { None };
    let mut disable = String::from("msWebOOUI,msPdfOOUI,msSmartScreenProtection,HardwareMediaKeyHandling,MediaSessionService,ParkableImagesToDisk,WebAuth,AudioServiceOutOfProcess");
    if let Some(x) = env("PS5GL_DISABLE_FEATURES") {
        disable.push(',');
        disable.push_str(&x);
    }
    let mut a = format!("--disable-features={disable} --enable-features=NetworkServiceInProcess2 --autoplay-policy=no-user-gesture-required");
    // Let V8 size its nursery normally. Forcing optimize-for-size caused
    // repeated full collections during navigation. Library bounds its own
    // live tiles and releases their canvases as they leave the scroll window.
    if let Some(x) = env("PS5GL_BROWSER_ARGS") {
        a.push(' ');
        a.push_str(&x);
    }
    // Settings › Screen › Hardware Acceleration (applies on the next start, as in Electron).
    if !hardware_acceleration {
        a.push_str(" --disable-gpu");
    } else {
        // Settings › Screen › Launcher GPU.
        a.push_str(&gpu::adapter_switch());
    }
    // Debug mode (Settings › System › Debug): a troubleshooter can attach, and
    // debug.rs can keep a Chromium trace. Local connections only.
    if testing || debug_mode {
        a.push_str(" --remote-debugging-port=9334");
        debug::PORT_OPEN.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    a
}

#[cfg(windows)]
pub fn browser_args<'a, R: Runtime, M: Manager<R>>(b: WebviewWindowBuilder<'a, R, M>) -> WebviewWindowBuilder<'a, R, M> {
    b.data_directory(data::webview_dir())
        .additional_browser_args(BROWSER_ARGS.get().map(String::as_str).unwrap_or(""))
        .zoom_hotkeys_enabled(false)
        .general_autofill_enabled(false)
        .devtools(cfg!(debug_assertions))
        // A page asking for a new window gets none (setWindowOpenHandler deny).
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
}

/// What a launcher window is made on: nothing loads until its page is loaded
/// by protocol::map_folders_and_load (Tauri loads nothing for about:blank).
#[cfg(windows)]
pub fn blank_url() -> WebviewUrl {
    WebviewUrl::External("about:blank".parse().unwrap())
}

#[tauri::command]
async fn ipc(app: tauri::AppHandle, webview: tauri::Webview, channel: String, args: Vec<Value>) -> Result<Value, String> {
    let mut args = args;
    let from = webview.label().to_string();
    #[cfg(target_os = "linux")]
    if matches!(channel.as_str(), "debug:report" | "fs:showInExplorer") && (from != "main" || !webview.url().is_ok_and(|url| stay_in_app(&url))) {
        return Err("Only available from launcher settings.".into());
    }
    let network = channel.starts_with("network:");
    if (network || channel.starts_with("web:") || channel == "sys:guide" || channel.starts_with("profile:steam")) && ((from != "main" && !(from == "overlay" && channel == "profile:steamView" && args.first().and_then(Value::as_str)==Some("view"))) || !webview.url().is_ok_and(|url| stay_in_app(&url))) {
        return Err("Only available from launcher settings.".into());
    }
    // SSIDs and passphrases are literal data, including any URL-like strings.
    if !network { args.iter_mut().for_each(util::app_urls); }
    #[cfg(windows)]
    let started = std::time::Instant::now();
    let mut r = ipc::dispatch(app, from.clone(), &channel, args).await;
    #[cfg(windows)]
    if !network && debug::on() {
        debug::ipc(&from, &channel, started, &r);
    }
    if !network {
        if let Ok(v) = &mut r { util::web_urls(v); }
    }
    r
}

/// Binary answers (theme music): an ArrayBuffer in the page; "__null__" stands for null.
#[tauri::command]
async fn ipc_bin(app: tauri::AppHandle, channel: String, args: Vec<Value>) -> Result<tauri::ipc::Response, String> {
    let response = ipc::dispatch_bin(app, &channel, args).await;
    #[cfg(windows)]
    let response = response.inspect_err(|e| debug::failure("binary", &channel, e));
    match response? {
        Some(bytes) => Ok(tauri::ipc::Response::new(bytes)),
        None => Err("__null__".into()),
    }
}

/// The launcher used to be called "ClaudeLauncher" and kept its data in
/// %APPDATA%\ClaudeLauncher. Move that folder to the new name once (the whole
/// folder moves, so the encrypted Discord sign-in still decrypts).
#[cfg(windows)]
fn migrate_data_dir(dir: &std::path::Path) {
    use std::fs;
    let Some(appdata) = std::env::var_os("APPDATA") else { return };
    let old = std::path::PathBuf::from(appdata).join("ClaudeLauncher");
    if old == dir || !old.join("settings.json").exists() {
        return;
    }
    if dir.join("settings.json").exists() || dir.join("library.json").exists() {
        return;
    }
    if !dir.exists() && fs::rename(&old, dir).is_ok() {
        return;
    }
    let _ = fs::create_dir_all(dir);
    for name in ["settings.json", "library.json", "discord.json", "steamfriends.json", "Local State", "artwork", "avatars"] {
        let (from, to) = (old.join(name), dir.join(name));
        if !from.exists() || to.exists() {
            continue;
        }
        if fs::rename(&from, &to).is_err() {
            data::copy_dir_or_file(&from, &to);
        }
    }
}

static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

/// Another start of the launcher on this data folder (Electron's second-instance).
#[cfg(windows)]
fn bring_forward() {
    let Some(app) = APP.get() else {
        gaming::manual_start();
        return;
    };
    let a = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = a.get_webview_window("main") {
            winapi::restore_and_show(games::hwnd_of(&w));
            let _ = w.set_focus();
        }
    });
}

fn main() {
    #[cfg(all(target_os = "linux", feature = "linux-electron"))]
    linux::electron::connect().expect("Launch the experimental backend from Electron");
    // yt-dlp running the exe as its JavaScript runtime (jsruntime.rs).
    #[cfg(windows)]
    if jsruntime::handle_cli() {
        return;
    }
    let data_dir = data::data_dir();
    // One launcher per data folder; a second start brings it forward instead.
    #[cfg(target_os = "linux")]
    if !linux::single_instance(&data_dir).expect("Could not register launcher instance") {
        return;
    }
    #[cfg(windows)]
    if !winapi::single_instance(&data_dir, bring_forward) {
        return;
    }
    #[cfg(windows)]
    if data::arg_data_dir().is_none() {
        migrate_data_dir(&data_dir);
    }
    #[cfg(windows)]
    data::import_electron_data(&data_dir);
    let dirs = Arc::new(data::Dirs::new(data_dir));
    let defaults: Value = serde_json::from_str(include_str!("default_settings.json")).expect("default_settings.json");
    let settings_file = dirs.data.join("settings.json");
    let had_settings = settings_file.exists();
    let mut settings = JsonStore::load(settings_file.clone(), defaults);
    let mut save_settings = false;
    #[cfg(windows)]
    if startup::mode_only() && settings.data["launchAtStartup"] != true
        && (settings.data["xboxModeStartup"] != true || !gaming::wait_at_login()) {
        return;
    }
    // People who used the launcher before the first-time setup existed skip it.
    if had_settings && !std::fs::read_to_string(&settings_file).unwrap_or_default().contains("\"setupDone\"") {
        settings.data["setupDone"] = json!(true);
        save_settings = true;
    }
    let mut library = JsonStore::load(dirs.data.join("library.json"), json!({ "games": [], "excluded": [] }));
    for k in ["games", "excluded"] {
        if !library.data[k].is_array() {
            library.data[k] = json!([]);
        }
    }
    #[cfg(target_os = "linux")]
    {
        settings.data["controllerPassthrough"] = json!(false);
        if settings.data["themeMusic"].is_null() { settings.data["themeMusic"] = json!(false); }
    }
    #[cfg(windows)]
    let ytdlp = {
        let _ = BROWSER_ARGS.set(browser_args_for(settings.data["hardwareAcceleration"] != false, debug::at_start(&settings.data)));
        let ytdlp = ytdlp::YtDlp::new(&dirs.data);
        // Game theme music starts on when setup installed yt-dlp (its Extras page);
        // otherwise turning it on in Settings downloads yt-dlp first.
        if settings.data["themeMusic"].is_null() {
            settings.data["themeMusic"] = json!(ytdlp.installed());
            save_settings = true;
        }
        // Block Controller in Games turns itself on once HidHide and VIIPER's
        // driver are both installed (once: turned off after, it stays off; they
        // go and come back, and it's on again).
        let drivers = controller::blocking_drivers_installed();
        if drivers && settings.data["passthroughAutoOn"] != true {
            settings.data["controllerPassthrough"] = json!(true);
            settings.data["passthroughAutoOn"] = json!(true);
            save_settings = true;
        } else if !drivers && settings.data["passthroughAutoOn"] == true {
            settings.data["passthroughAutoOn"] = json!(false);
            save_settings = true;
        }
        startup::refresh(&settings.data);
        ytdlp
    };
    let settings = settings.shared();
    if save_settings {
        let _ = settings.lock().unwrap().save();
    }
    let library = library.shared();

    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        return;
                    }
                    if *shortcut == controller::guide_hotkey() {
                        controller::on_guide(app, false);
                    } else if *shortcut == controller::share_hotkey() {
                        controller::on_share(app);
                    }
                })
                .build(),
        )
        .manage(Launcher {
            settings,
            library,
            lib: library::LibState::default(),
            system: Arc::new(system::SystemBridge::new(system::helper_path())),
            monitor: monitor::GameMonitor::new(monitor::Hooks { on_change: Box::new(games::on_change), on_ended: Box::new(games::on_ended) }),
            games: games::GamesState::default(),
            overlay: overlay::OverlayState::default(),
            controller: controller::ControllerState::default(),
            discord: discord::Discord::new(dirs.data.join("discord.json")),
            spotify: spotify::Spotify::new(dirs.data.join("spotify.json")),
            obs: obs::ObsState::default(),
            downloads: steamdownloads::Downloads::new(&dirs.data),
            friends: steamfriends::SteamFriends::new(dirs.data.join("steamfriends.json")),
            achievements: achievements::Achievements::default(),
            emu_achievements: emu_achievements::EmuAchievements::new(dirs.data.join("ra.json")),
            ext_achievements: ext_achievements::ExtAchievements::default(),
            updater: updater::Updater::default(),
            theme: thememusic::ThemeMusic::new(&dirs.data),
            storage: storage::Storage::new(&dirs.data),
            ytdlp,
            last_capture: std::sync::Mutex::new(Value::Null),
            dirs,
        });
    #[cfg(target_os = "linux")]
    let builder = builder.manage(Launcher::new(settings, library, dirs));
    builder
        .register_asynchronous_uri_scheme_protocol("app", move |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || responder.respond(protocol::handle(&app, &request)));
        })
        .invoke_handler(tauri::generate_handler![ipc, ipc_bin])
        .setup(|app| {
            let handle = app.handle().clone();
            let _ = APP.set(handle.clone());
            #[cfg(windows)]
            if setting(&handle, "xboxModeStartup") == true {
                if let Err(e) = gaming::listen(true) {
                    eprintln!("[xbox-mode] {e}");
                }
            }
            #[cfg(not(all(target_os = "linux", feature = "linux-electron")))]
            create_window(&handle)?;
            #[cfg(all(target_os = "linux", feature = "linux-electron"))]
            linux::electron::start(handle.clone());
            #[cfg(windows)]
            start_services(handle);
            #[cfg(target_os = "linux")]
            linux::start(handle);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the launcher")
        .run(|app, event| match event {
            #[cfg(windows)]
            RunEvent::ExitRequested { api, .. } => {
                if games::before_quit(app) {
                    api.prevent_exit();
                }
            }
            RunEvent::Exit => {
                let l = launcher(app);
                #[cfg(windows)]
                stop_services(app);
                #[cfg(target_os = "linux")]
                linux::stop(app);
                let _ = l.settings.lock().unwrap().save();
                let _ = l.library.lock().unwrap().save();
                // Closing the helper's stdin makes it resume a paused game and exit.
                #[cfg(windows)]
                l.system.stop();
            }
            _ => {}
        });
}

#[cfg(windows)]
fn start_services(handle: tauri::AppHandle) {
    debug::apply(&handle);
    let l = launcher(&handle);
    library::init(&handle);
    thememusic::init(&handle);
    ytdlp::start_updates(&handle);
    // The native helper (controller events go to controller.rs).
    let h = handle.clone();
    l.system.set_event_handler(Arc::new(move |event, msg| controller::on_helper_event(&h, event, msg)));
    l.system.start();
    // Right away, so the controller's one restart (see the helper's Hide)
    // falls in the boot screen. Always: when it is off this also undoes
    // hiding left over from a crash.
    controller::start_passthrough(&handle);
    discord::start(&handle);
    spotify::start(&handle);
    {
        let h = handle.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(4000)).await;
            steamfriends::start(&h);
        });
    }
    updater::start(&handle);
    overlay::create(&handle);
    monitor::GameMonitor::start(&handle);
    {
        let h = handle.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
            steamdownloads::start(&h).await;
            epicdownloads::start(&h);
            legendary::start(&h);
            xboxlive::start(&h);
            xboxinstalls::start(&h);
        });
    }
    controller::apply_hotkey(&handle);
    controller::apply_capture_button(&handle);
    {
        let h = handle.clone();
        tauri::async_runtime::spawn(async move { obs::on_settings(&h).await });
    }
    // Look for new games shortly after start.
    let (rescan, empty) = {
        let s = l.settings.lock().unwrap();
        let empty = l.library.lock().unwrap().data["games"].as_array().is_none_or(|g| g.is_empty());
        (s.data["rescanOnStartup"] != false && util::truthy(&s.data["rescanOnStartup"]), empty)
    };
    let h = handle.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(1800)).await;
        if rescan || empty {
            library::scan(&h, true).await;
            library::refresh_steam_playtime(&h).await;
        } else {
            library::fetch_pending(&h).await;
        }
    });
}

#[cfg(windows)]
fn stop_services(app: &tauri::AppHandle) {
    let _ = gaming::listen(false);
    if debug::on() {
        debug::shutdown();
    }
    // window-all-closed in main.js.
    steamdownloads::stop(app);
    epicdownloads::stop();
    legendary::stop();
    xboxlive::stop();
    xboxinstalls::stop();
    steamfriends::stop(app);
    achievements::stop(app);
    tauri::async_runtime::block_on(discord::close(app));
}

fn create_window(app: &tauri::AppHandle) -> tauri::Result<WebviewWindow> {
    let fullscreen = util::truthy(&setting(app, "fullscreen"));
    let windowed = std::env::args().any(|a| a == "--windowed");
    #[cfg(windows)]
    let fullscreen = !windowed && gaming::initial_fullscreen(fullscreen, setting(app, "xboxModeStartup") == true);
    #[cfg(target_os = "linux")]
    let fullscreen = !windowed && fullscreen;
    #[cfg(windows)]
    let url = blank_url();
    #[cfg(target_os = "linux")]
    let url = WebviewUrl::External(protocol::ui_page("index.html"));
    // GTK enforces minimum size even in fullscreen. Small or scaled Wayland
    // outputs can be narrower than the normal windowed minimum.
    let min_size = if cfg!(target_os = "linux") && fullscreen { (640., 360.) } else { (960., 540.) };
    let builder = WebviewWindowBuilder::new(app, "main", url)
        .title("PS5 Game Launcher")
        .inner_size(1600.0, 900.0)
        .min_inner_size(min_size.0, min_size.1)
        .visible(false)
        .fullscreen(fullscreen)
        // Frameless: in windowed mode the page draws the title strip and the
        // window buttons (Electron's titleBarOverlay).
        .decorations(false)
        .background_color(tauri::window::Color(0, 0, 0, 255))
        .on_navigation(stay_in_app)
        // ready-to-show: shown once the page has loaded.
        .on_page_load(|w, p| {
            if matches!(p.event(), tauri::webview::PageLoadEvent::Finished) && !w.is_visible().unwrap_or(true) {
                let _ = w.show();
                let _ = w.set_focus();
                #[cfg(windows)]
                games::recheck_focus();
            }
        });
    #[cfg(target_os = "linux")]
    return linux::build_window(builder);
    #[cfg(windows)]
    {
        let win = browser_args(builder).build()?;
        webview2::tune(&win, true);
        protocol::map_folders_and_load(app, &win, "index.html");
        winapi::keep_size_when_minimized(games::hwnd_of(&win));
        games::watch_main_window(app, &win);
        Ok(win)
    }
}
