//! In-game overlay (port of main/overlay.js): a transparent, always-on-top
//! window that shows the quick menu above whatever is in the foreground. It is
//! a normal separate window - nothing is injected into or read from the game.

use crate::util::{now_ms, send_to};
use crate::{games, launcher, winapi};
use serde_json::Value;
use std::{
    sync::{
        atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager, WebviewWindow, WebviewWindowBuilder};

const LABEL: &str = "overlay";

#[derive(Default)]
pub struct OverlayState {
    visible: AtomicBool,
    opened_at: AtomicI64,
    /// 'menu' (quick menu) or 'capture' (capture menu, never pauses the game)
    mode: Mutex<String>,
    prev_foreground: Mutex<Option<i64>>,
    hide_gen: AtomicU64,
    focus_gen: AtomicU64,
    toast_gen: AtomicU64,
    toast_shown: AtomicBool,
    toast_until: AtomicI64,
    /// Its page has loaded (and listens for the menu and notifications).
    ready: AtomicBool,
    /// Bumped on every show / hide: a pending freeze checks it.
    sleep_gen: AtomicU64,
    /// Something chosen in the menu opens in the launcher: the window stays up
    /// until the launcher has drawn (the page's own close doesn't hide it).
    leaving: AtomicBool,
    /// The page shows the game's picture (overlay:cover answered).
    covered: AtomicBool,
}

fn state(app: &AppHandle) -> &OverlayState {
    &launcher(app).inner().overlay
}

fn mode_now(app: &AppHandle) -> String {
    state(app).mode.lock().unwrap().clone()
}

pub fn visible(app: &AppHandle) -> bool {
    state(app).visible.load(Ordering::SeqCst)
}

pub fn opening(app: &AppHandle) -> bool {
    visible(app) && now_ms() - state(app).opened_at.load(Ordering::SeqCst) < 550
}

pub fn toast_shown(app: &AppHandle) -> bool {
    state(app).toast_shown.load(Ordering::SeqCst)
}

pub fn mode(app: &AppHandle) -> String {
    state(app).mode.lock().unwrap().clone()
}

/// Create the (hidden) overlay window, so its page is ready before it is needed.
/// (Made at start-up, on the main thread: building it later from another
/// thread got stuck in Tauri.)
pub fn create(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(w) = app.get_webview_window(LABEL) {
        return Some(w);
    }
    let builder = WebviewWindowBuilder::new(app, LABEL, crate::blank_url())
        .title("PS5 Game Launcher Overlay")
        .visible(false)
        .focused(false)
        .transparent(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .decorations(false)
        .shadow(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .skip_taskbar(true)
        .always_on_top(true)
        // Its own page loads; the page can't go anywhere else (will-navigate).
        // This also runs for the first load, so it can't simply say no.
        .on_navigation(|u| crate::stay_in_app(u) && u.path() == "/ui/overlay.html")
        .on_page_load(|w, p| {
            if matches!(p.event(), tauri::webview::PageLoadEvent::Finished) {
                // Its listeners are registered just after the load; then,
                // unless it is already wanted, it sleeps until it is.
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    let app = w.app_handle().clone();
                    state(&app).ready.store(true, Ordering::SeqCst);
                    if !visible(&app) && !toast_shown(&app) {
                        awake_window(&w, false);
                    }
                });
            }
        });
    let win = match crate::browser_args(builder).build() {
        Ok(w) => w,
        Err(e) => {
            eprintln!("[overlay] couldn't be made: {e}");
            return None;
        }
    };
    crate::webview2::tune(&win, false);
    // At the main screen's size from the start, so its page is laid out at
    // the size it will be shown at (it builds the menu once unseen: the first
    // open over a game had to lay everything out anew, a stutter).
    winapi::place_hidden(games::hwnd_of(&win), winapi::monitor_rect(0, 0, 1, 1));
    crate::protocol::map_folders_and_load(app, &win, "overlay.html");
    awake_window(&win, false);
    Some(win)
}

/// The overlay window with its page ready (made now if it wasn't yet).
async fn window(app: &AppHandle) -> Option<WebviewWindow> {
    let win = app.get_webview_window(LABEL).or_else(|| create(app))?;
    for _ in 0..100 {
        if state(app).ready.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Some(win)
}

pub fn destroy(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(LABEL) {
        let _ = w.destroy();
    }
    state(app).ready.store(false, Ordering::SeqCst);
    state(app).visible.store(false, Ordering::SeqCst);
}

/// Shown: full speed. Hidden: the page counts as hidden (no animation frames),
/// keeps as little memory as it can and, once loaded, is frozen (WebView2's
/// TrySuspend) until it shows again: ~50 MB less while nothing is over a game.
fn awake_window(win: &WebviewWindow, on: bool) {
    let gen = state(win.app_handle()).sleep_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let _ = win.with_webview(move |w| unsafe {
        let _ = w.controller().SetIsVisible(on);
    });
    if on {
        if crate::setting(win.app_handle(), "warmOverlay") == false { crate::webview2::memory_low(win, false); }
        return;
    }
    // Frozen a moment later, once the closing sound has played: frozen at
    // once, it stopped mid-way and the rest played when the menu next opened.
    let w = win.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        let st = state(w.app_handle());
        if st.sleep_gen.load(Ordering::SeqCst) != gen {
            return; // shown again meanwhile
        }
        // Custom: keep the overlay's renderer and decoded assets warm. The
        // hidden controller still stops rendering; no TrySuspend/cache purge.
        if crate::setting(w.app_handle(), "warmOverlay") == false {
            crate::webview2::memory_low(&w, true);
            if st.ready.load(Ordering::SeqCst) { crate::webview2::suspend(&w); }
        }
    });
}

/// The keyboard to the page: the window in front isn't enough for WebView2
/// (Electron's focus() did both).
fn page_focus(win: &WebviewWindow) {
    let _ = win.with_webview(|w| unsafe {
        let _ = w.controller().MoveFocus(webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
    });
}

fn awake(app: &AppHandle, on: bool) {
    if let Some(w) = app.get_webview_window(LABEL) {
        awake_window(&w, on);
    }
}

/// The monitor of the current foreground window (the game), else the primary.
async fn target_rect(_app: &AppHandle) -> ((i32, i32, i32, i32), Option<i64>) {
    let h=winapi::foreground_hwnd();
    (winapi::window_monitor(h), (h!=0).then_some(h as i64))
}

/// A notification over the game: the window is shown without focus and lets
/// every click through, so the game keeps running as before.
pub async fn popup(app: &AppHandle, n: Value) {
    let Some(win) = window(app).await else { return };
    if crate::setting(app, "warmOverlay") == false { games::set_sleep(app, false); }
    awake(app, true);
    send_to(app, LABEL, "overlay:toast", n.clone());
    let o = state(app);
    let until = now_ms() + n["duration"].as_i64().filter(|d| *d > 0).unwrap_or(5000) + 900;
    o.toast_until.fetch_max(until, Ordering::SeqCst);
    // While a menu is open the toast shows in it; hide_now keeps it up after.
    if visible(app) {
        return;
    }
    if !o.toast_shown.load(Ordering::SeqCst) {
        let (rect, _) = target_rect(app).await;
        let _ = win.set_ignore_cursor_events(true);
        winapi::show_topmost_at(games::hwnd_of(&win), rect);
        o.toast_shown.store(true, Ordering::SeqCst);
    }
    hold_for_toasts(app);
}

/// Keep the (click-through) window up until the last toast is gone.
fn hold_for_toasts(app: &AppHandle) {
    let o = state(app);
    let gen = o.toast_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let wait = (o.toast_until.load(Ordering::SeqCst) - now_ms()).max(0) as u64;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(wait)).await;
        let o = state(&app);
        if o.toast_gen.load(Ordering::SeqCst) != gen {
            return;
        }
        o.toast_shown.store(false, Ordering::SeqCst);
        if let Some(win) = app.get_webview_window(LABEL) {
            if !visible(&app) {
                winapi::hide_window(games::hwnd_of(&win));
                awake(&app, false);
            }
            let _ = win.set_ignore_cursor_events(false);
        }
        if !visible(&app) {
            games::update_sleep(&app);
        }
    });
}

/// Show the quick menu (or the capture menu) over the game, on the game's monitor.
pub async fn show(app: &AppHandle, info: Value) {
    let Some(win) = window(app).await else { return };
    let l = launcher(app);
    let o = state(app);
    if o.visible.swap(true, Ordering::SeqCst) {
        return;
    }
    o.opened_at.store(now_ms(), Ordering::SeqCst);
    *o.mode.lock().unwrap() = info["mode"].as_str().filter(|m| !m.is_empty()).unwrap_or("menu").to_string();
    if crate::setting(app, "warmOverlay") == false { games::set_sleep(app, false); }
    awake(app, true);
    o.hide_gen.fetch_add(1, Ordering::SeqCst);
    o.toast_gen.fetch_add(1, Ordering::SeqCst);
    o.toast_shown.store(false, Ordering::SeqCst);
    let _ = win.set_ignore_cursor_events(false);
    o.leaving.store(false, Ordering::SeqCst);
    o.covered.store(false, Ordering::SeqCst);
    let (rect, prev) = target_rect(app).await;
    *o.prev_foreground.lock().unwrap() = prev;
    send_to(app, LABEL, "overlay:open", info);
    let hwnd = games::hwnd_of(&win);
    winapi::show_topmost_at(hwnd, rect);
    let _ = winapi::activate_window(hwnd);
    {
        let sys = l.system.clone();
        tauri::async_runtime::spawn(async move { sys.set_pad_forward(true).await });
    }
    on_visibility(app, true).await;
    // Ready to take the game's picture (Home's wave starts from it): the
    // capture device is made once, here, rather than when Home is pressed.
    // (A moment later: not while the menu's opening frames are drawn.)
    if mode_now(app) != "capture" && crate::setting(app, "fastQuickMenu") == false {
        let sys = l.system.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(800)).await;
            let _ = sys.request("captureWarm", serde_json::json!({}), 5000).await;
        });
    }
    // Take focus so the game stops reacting to input while the menu is open
    // (games read the controller only while they are the foreground window).
    // Fullscreen games sometimes take it straight back, so keep claiming it.
    if winapi::foreground_hwnd() != hwnd && !l.system.focus_window(hwnd).await {
        let _ = win.set_focus();
    }
    page_focus(&win);
    if !visible(app) || o.leaving.load(Ordering::SeqCst) { return; }
    let token = o.focus_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(400)).await;
            let l = launcher(&app);
            if !visible(&app) || state(&app).focus_gen.load(Ordering::SeqCst) != token {
                return;
            }
            if visible(&app) && !state(&app).leaving.load(Ordering::SeqCst) && winapi::foreground_hwnd() != hwnd {
                if !winapi::activate_window(hwnd) { l.system.focus_window(hwnd).await; }
                if !visible(&app) || state(&app).focus_gen.load(Ordering::SeqCst) != token { return; }
                winapi::move_top(hwnd);
                if let Some(w) = app.get_webview_window(LABEL) {
                    page_focus(&w);
                }
            }
        }
    });
}

/// The window that was in front when the menu opened: the game's.
pub fn game_window(app: &AppHandle) -> Option<i64> {
    state(app).prev_foreground.lock().unwrap().filter(|h| *h != 0)
}

/// Opening something in the launcher from the menu (overlay:navigate): the
/// launcher comes up under the menu, which goes once the launcher has drawn
/// (launcher:drawn), or after `ms` at most. Until then the page's own close
/// doesn't hide it: the game must never be in front in between (it would
/// take the ✕ that chose Home, and the virtual controller would unmute).
pub fn leave(app: &AppHandle, ms: u64) {
    let o = state(app);
    o.leaving.store(true, Ordering::SeqCst);
    release_focus(app);
    let gen = o.hide_gen.load(Ordering::SeqCst);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(ms)).await;
        if state(&app).hide_gen.load(Ordering::SeqCst) == gen {
            hide_now(&app, false).await;
        }
    });
}

/// The launcher has drawn Home behind us. With the game's picture up, this
/// window plays the wave itself (a hole out of the Home button, Home behind
/// it) and goes when it's done (overlay:left): it's on screen throughout, so
/// nothing of the launcher's can show before its time. Without one it goes
/// at once (the launcher plays the wave then).
pub async fn left(app: &AppHandle) {
    if !leaving(app) {
        return;
    }
    if state(app).covered.load(Ordering::SeqCst) {
        send_to(app, LABEL, "overlay:reveal", Value::Null);
    } else {
        hide_now(app, false).await;
    }
}

/// The page's wave is over.
pub async fn done(app: &AppHandle) {
    if leaving(app) {
        hide_now(app, false).await;
    }
}

/// Before the launcher comes up behind it: the page puts the game's picture
/// under its closing menu, so what shows through it is the game (frozen, as
/// it is) and never the launcher. `from`: where the Home button is (the
/// wave's start). Waits (0.3 s at most) for the page to say it's up.
pub async fn cover(app: &AppHandle, frame: &str, from: &Value) -> bool {
    let o = state(app);
    o.covered.store(false, Ordering::SeqCst);
    send_to(app, LABEL, "overlay:cover", serde_json::json!({ "frame": frame, "from": from }));
    for _ in 0..30 {
        if o.covered.load(Ordering::SeqCst) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

pub fn set_covered(app: &AppHandle) {
    state(app).covered.store(true, Ordering::SeqCst);
}

pub fn leaving(app: &AppHandle) -> bool {
    visible(app) && state(app).leaving.load(Ordering::SeqCst)
}

/// Stop taking the focus back (show's loop): the launcher is coming up in
/// front of the game and keeps it.
pub fn release_focus(app: &AppHandle) {
    state(app).focus_gen.fetch_add(1, Ordering::SeqCst);
}

/// Ask the overlay page to play its closing animation (it calls hide_now after).
pub fn request_close(app: &AppHandle) {
    if !visible(app) {
        return;
    }
    send_to(app, LABEL, "overlay:close", Value::Null);
    let gen = state(app).hide_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(900)).await;
        if state(&app).hide_gen.load(Ordering::SeqCst) == gen {
            hide_now(&app, true).await;
        }
    });
}

pub async fn hide_now(app: &AppHandle, restore_focus: bool) {
    let l = launcher(app);
    let o = state(app);
    o.hide_gen.fetch_add(1, Ordering::SeqCst);
    o.leaving.store(false, Ordering::SeqCst);
    o.covered.store(false, Ordering::SeqCst);
    let Some(win) = app.get_webview_window(LABEL) else { return };
    if !o.visible.swap(false, Ordering::SeqCst) {
        return;
    }
    o.focus_gen.fetch_add(1, Ordering::SeqCst);
    {
        let sys = l.system.clone();
        tauri::async_runtime::spawn(async move { sys.set_pad_forward(false).await });
    }
    // Whatever is still open in the page goes too (it opened the launcher, or
    // the game ended), so it never shows up again with the next menu or toast.
    send_to(app, LABEL, "overlay:hidden", Value::Null);
    if o.toast_until.load(Ordering::SeqCst) > now_ms() {
        // A notification arrived while the menu was open (e.g. "Screenshot
        // saved" right after the capture menu closed): leave it on screen,
        // click-through, until it ends.
        let _ = win.set_ignore_cursor_events(true);
        o.toast_shown.store(true, Ordering::SeqCst);
        hold_for_toasts(app);
    } else {
        winapi::hide_window(games::hwnd_of(&win));
        awake(app, false);
    }
    // Resume a paused game before it gets focus back.
    on_visibility(app, false).await;
    // Keep the original game HWND when navigating to Home. Continue uses it
    // later, only after validating it against the running game.
    if restore_focus {
        let prev = o.prev_foreground.lock().unwrap().take();
        if let Some(h) = prev {
            if !winapi::activate_window(h as isize) { l.system.focus_window(h as isize).await; }
        }
    }
}

pub async fn toggle(app: &AppHandle, info: Value) {
    if visible(app) {
        request_close(app);
    } else {
        show(app, info).await;
    }
}

/// main.js onVisibility: mute the virtual controller, sleep, pause / resume the game.
async fn on_visibility(app: &AppHandle, shown: bool) {
    crate::debug::note("overlay", serde_json::json!({ "shown": shown }));
    crate::controller::update_passthrough_mute(app);
    games::update_sleep(app);
    if shown {
        // Let the menu draw before process suspension / network enumeration.
        let app = app.clone();
        let gen = state(&app).hide_gen.load(Ordering::SeqCst);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(900)).await;
            if visible(&app) && state(&app).hide_gen.load(Ordering::SeqCst)==gen { games::schedule_pause(&app); }
        });
    } else {
        games::update_pause(app).await;
    }
}
