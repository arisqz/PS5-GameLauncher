//! In-game overlay: a transparent, always-on-top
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
    /// 'menu' (quick menu), 'capture' (capture menu, never pauses the game), or 'home'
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
    cover_ready: tokio::sync::Notify,
    /// This menu is over a game in exclusive fullscreen, which no window can
    /// be drawn over: the game's picture is under the menu (it minimizes once
    /// the menu has the focus), and it goes back onto its monitor after.
    exclusive: AtomicBool,
    /// The last game window seen in exclusive fullscreen, and its monitor.
    fullscreen: Mutex<Option<(i64, (i32, i32, i32, i32))>>,
    /// That game's picture as the menu opened (a JPEG data URL).
    backdrop: Mutex<Option<String>>,
    /// The page has the picture up (overlay:backdrop answered).
    backdrop_up: AtomicBool,
    /// When the menu last handed the screen back to that game (hide_now):
    /// for a few seconds it may still be on its way back into fullscreen.
    returned_at: AtomicI64,
    /// That game's last good picture (hwnd, pid, data URL): a menu opened
    /// while it's on its way back, and Continue while it's minimized (neither
    /// can capture it then), show this one.
    picture: Mutex<Option<(i64, u32, String)>>,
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

pub fn hwnd(app: &AppHandle) -> isize {
    app.get_webview_window(LABEL).map(|w| games::hwnd_of(&w)).unwrap_or(0)
}

/// Release cached exclusive-fullscreen frame data once no games are running.
pub fn clear_picture(app: &AppHandle) {
    let o = state(app);
    *o.picture.lock().unwrap() = None;
    *o.fullscreen.lock().unwrap() = None;
    if !visible(app) {
        *o.backdrop.lock().unwrap() = None;
    }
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
    if crate::debug::on() {
        crate::debug::watch_webview(&win, true);
    }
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
    if state(app).visible.swap(false, Ordering::SeqCst) {
        crate::controller::update_passthrough_mute(app);
        sync_forwarding(app);
    }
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
        crate::webview2::memory_low(win, false);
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
        crate::webview2::memory_low(&w, true);
        if st.ready.load(Ordering::SeqCst) {
            crate::webview2::suspend(&w);
        }
    });
}

fn awake(app: &AppHandle, on: bool) {
    if let Some(w) = app.get_webview_window(LABEL) {
        awake_window(&w, on);
    }
}

/// Resume WebView2 and restore process priority on the physical Guide edge.
/// Keep both HWNDs hidden and the main page occluded until tap/hold commits.
pub fn prepare_guide(app: &AppHandle) {
    let asleep = games::asleep(app);
    games::set_sleep(app, false);
    games::update_sleep(app); // restore idle sleep even if the gesture is abandoned
    if visible(app) || toast_shown(app) { return; }
    awake(app, true);
    let gen = state(app).sleep_gen.load(Ordering::SeqCst);
    crate::debug::note("guideWake", serde_json::json!({ "asleep": asleep }));
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(1400)).await;
        if state(&app).sleep_gen.load(Ordering::SeqCst) == gen && !visible(&app) && !toast_shown(&app) {
            send_to(&app, LABEL, "overlay:prepare", false);
            awake(&app, false);
        }
    });
}

/// The monitor of the current foreground window (the game), else the primary.
async fn target_rect(app: &AppHandle) -> ((i32, i32, i32, i32), Option<i64>) {
    let fg = launcher(app).system.foreground().await;
    let n = |v: &Value, k: &str| crate::util::num(&v[k]) as i32;
    match fg {
        Some(f) if n(&f, "w") > 0 => (winapi::monitor_rect(n(&f, "x"), n(&f, "y"), n(&f, "w"), n(&f, "h")), f["hwnd"].as_i64().filter(|h| *h != 0)),
        Some(f) => (winapi::monitor_rect(0, 0, 1, 1), f["hwnd"].as_i64().filter(|h| *h != 0)),
        None => (winapi::monitor_rect(0, 0, 1, 1), None),
    }
}

/// A notification over the game: the window is shown without focus and lets
/// every click through, so the game keeps running as before.
pub async fn popup(app: &AppHandle, n: Value) {
    let Some(win) = window(app).await else { return };
    games::set_sleep(app, false);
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
        if visible(app) {
            return; // the menu took over while the helper was answering
        }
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

fn fills_monitor(hwnd: isize, monitor: (i32,i32,i32,i32)) -> bool {
    if !winapi::is_visible(hwnd) || winapi::is_iconic(hwnd) { return false; }
    let (mx,my,mw,mh) = monitor;
    winapi::window_rect(hwnd).is_some_and(|(x,y,w,h)| x <= mx+2 && y <= my+2 && x+w >= mx+mw-2 && y+h >= my+mh-2)
}

/// Reserve the overlay and wake both renderers before either menu or Home.
async fn begin(app: &AppHandle, win: &WebviewWindow, mode: &str) -> Option<u64> {
    let o = state(app);
    if o.visible.swap(true, Ordering::SeqCst) {
        return None;
    }
    // A close, a game exit or navigation can arrive during any helper call.
    // An older show must never bring a hidden window back or reclaim focus.
    let token = o.focus_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let current = || visible(app) && o.focus_gen.load(Ordering::SeqCst) == token;
    *o.mode.lock().unwrap() = mode.to_string();
    games::set_sleep(app, false);
    awake(app, true);
    o.hide_gen.fetch_add(1, Ordering::SeqCst);
    o.toast_gen.fetch_add(1, Ordering::SeqCst);
    o.toast_shown.store(false, Ordering::SeqCst);
    let _ = win.set_ignore_cursor_events(false);
    o.leaving.store(mode == "home", Ordering::SeqCst);
    o.covered.store(false, Ordering::SeqCst);
    // Block game input before capture, renderer dispatch or presentation.
    if let Err(e) = crate::controller::sync_mute(app).await {
        if current() {
            hide_now(app, false).await;
            crate::controller::report_input_error(app, &e);
        }
        return None;
    }
    current().then_some(token)
}

/// Show the quick menu (or the capture menu) over the game, on the game's monitor.
pub async fn show(app: &AppHandle, info: Value) {
    let Some(win) = window(app).await else { return };
    let l = launcher(app);
    let o = state(app);
    let mode = info["mode"].as_str().filter(|m| !m.is_empty()).unwrap_or("menu");
    let Some(token) = begin(app, &win, mode).await else { return };
    let current = || visible(app) && o.focus_gen.load(Ordering::SeqCst) == token;
    let (mut rect, mut prev) = target_rect(app).await;
    if !current() {
        return;
    }
    let hwnd = games::hwnd_of(&win);
    // Opened again while an exclusive-fullscreen game is still on its way
    // back from the last menu (this window may still be up, and the game not
    // fullscreen yet): that game is still the one under the menu. (Without
    // this the menu took itself for the game: no picture, and closing it gave
    // the focus to itself, leaving the game frozen behind it.)
    let returning = (*o.fullscreen.lock().unwrap()).filter(|(g, _)| now_ms() - o.returned_at.load(Ordering::SeqCst) < 5000 && winapi::is_window(*g as isize));
    if let Some((g, _)) = returning {
        if prev.is_none_or(|h| h == g || h as isize == hwnd || h as isize == games::main_hwnd(app)) {
            prev = Some(g);
        }
    }
    *o.prev_foreground.lock().unwrap() = prev;
    // A game in exclusive fullscreen: no window shows over it, and it
    // minimizes once the menu has the focus (the desktop showed through the
    // menu). Its picture is taken first and goes under the menu, so the game
    // looks paused; when the menu closes it goes back onto this monitor.
    let mut info = info;
    let game = prev.filter(|h| *h as isize != hwnd && *h as isize != games::main_hwnd(app));
    // Also covers games launched outside the UI or with a late window handoff.
    if let Some(h) = game {
        crate::monitor::follow_window(app, h as isize).await;
        l.monitor.activate(app, winapi::window_pid(h as isize));
        info["running"] = l.monitor.list();
        if !current() {
            return;
        }
    }
    let tracked = l.monitor.current().filter(|(_,r)| game.is_some_and(|g| winapi::window_pid(g as isize) == r.pid));
    if let Some((id,_)) = &tracked { info["gameId"] = Value::String(id.clone()); }
    let fullscreen_now = game.is_some() && winapi::exclusive_fullscreen();
    let on_its_way = game.is_some() && returning.is_some_and(|(g, _)| Some(g) == game);
    let exclusive = fullscreen_now || on_its_way;
    o.exclusive.store(exclusive, Ordering::SeqCst);
    o.backdrop_up.store(false, Ordering::SeqCst);
    *o.backdrop.lock().unwrap() = None;
    // Some flip-model games cover a monitor but do not report exclusive
    // mode. Keep a window-only snapshot before changing focus. Do not force
    // these games to minimize, change their size or move to another output.
    let borderless = !exclusive && tracked.is_some() && game.is_some_and(|g| fills_monitor(g as isize, rect));
    let mut watch_live = false;
    if let Some(g) = game.filter(|_| exclusive || borderless) {
        // On its way back it may still be minimized or on its windowed place:
        // its own monitor is the one it had.
        match returning.filter(|_| on_its_way) {
            Some((_, r)) => rect = r,
            None => {
                if let Some(m) = winapi::window_monitor_rect(g as isize) {
                    rect = m;
                }
            }
        }
        if exclusive { *o.fullscreen.lock().unwrap() = Some((g, rect)); }
        // Not fullscreen yet (or minimized): its window has no good picture
        // now, so the last one stands in.
        let shot = if (fullscreen_now || borderless) && !winapi::is_iconic(g as isize) {
            l.system
                .request("captureWindow", serde_json::json!({ "hwnd": g, "width": rect.2.clamp(640, 3840) }), 900)
                .await
                .ok()
        } else {
            None
        };
        if !current() {
            return;
        }
        let blank = shot.as_ref().is_some_and(|v| v["blank"] == true);
        let fresh = shot.as_ref().and_then(|v| v["data"].as_str().map(|d| format!("data:image/jpeg;base64,{d}")));
        let owner = winapi::window_pid(g as isize);
        if let Some(f) = &fresh {
            *o.picture.lock().unwrap() = Some((g, owner, f.clone()));
        }
        let frame = fresh.or_else(|| o.picture.lock().unwrap().as_ref().filter(|(h, pid, _)| *h == g && *pid == owner && owner != 0).map(|(_, _, p)| p.clone()));
        watch_live = borderless && !blank;
        if !watch_live {
            info["backdrop"] = frame.clone().map_or(Value::Bool(true), Value::String);
        }
        crate::debug::note("overlay", serde_json::json!({ "exclusive": exclusive, "borderless":borderless,
            "blank":blank, "picture":frame.is_some(), "live":watch_live }));
        *o.backdrop.lock().unwrap() = frame;
    }
    if crate::tv::OPEN.load(std::sync::atomic::Ordering::Acquire) {
        if !info.is_object() { info = serde_json::json!({}); }
        info["youtube"] = Value::Bool(true);
    }
    let wait_frame = !info["backdrop"].is_null();
    send_to(app, LABEL, "overlay:open", info);
    if wait_frame {
        // Shown once the page has the picture up (0.3 s at most).
        for _ in 0..30 {
            if o.backdrop_up.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    if !current() {
        return;
    }
    winapi::show_topmost_at(hwnd, rect);
    winapi::move_top(hwnd);
    sync_forwarding(app);
    on_visibility(app, true).await;
    // Ready to take the game's picture (Home's wave starts from it): the
    // capture device is made once, here, rather than when Home is pressed.
    // (A moment later: not while the menu's opening frames are drawn.)
    if mode_now(app) != "capture" {
        let sys = l.system.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(800)).await;
            let _ = sys.request("captureWarm", serde_json::json!({}), 5000).await;
        });
    }
    // Take focus so the game stops reacting to input while the menu is open
    // (games read the controller only while they are the foreground window).
    // Fullscreen games sometimes take it straight back, so keep claiming it.
    let focused = l.system.focus_window(hwnd).await;
    if !current() {
        return;
    }
    if !focused {
        let _ = win.set_focus();
    }
    crate::webview2::focus_page(&win);
    if exclusive {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { keep_game_down(&app, token).await });
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut first = true;
        loop {
            tokio::time::sleep(Duration::from_millis(if first && watch_live { 80 } else { 400 })).await;
            first = false;
            let l = launcher(&app);
            if !visible(&app) || state(&app).focus_gen.load(Ordering::SeqCst) != token {
                return;
            }
            if watch_live && !leaving(&app) && game.is_some_and(|g| !fills_monitor(g as isize, rect)) {
                watch_live = false;
                let image = backdrop(&app).map_or(Value::Bool(true), Value::String);
                send_to(&app, LABEL, "overlay:fallback", serde_json::json!({"backdrop":image, "gameId":tracked.as_ref().map(|t| &t.0)}));
            }
            let fg = l.system.foreground().await;
            if visible(&app) && state(&app).focus_gen.load(Ordering::SeqCst) == token && fg.is_some_and(|f| f["hwnd"].as_i64() != Some(hwnd as i64)) {
                l.system.focus_window(hwnd).await;
                if state(&app).focus_gen.load(Ordering::SeqCst) != token {
                    return;
                }
                winapi::move_top(hwnd);
                if let Some(w) = app.get_webview_window(LABEL) {
                    crate::webview2::focus_page(&w);
                }
            }
        }
    });
}

/// An exclusive-fullscreen game that lost the focus to the menu leaves
/// fullscreen: some minimize, some go back to the windowed place they had
/// before (another monitor, even), some keep the screen (and the menu can't be
/// seen). Minimized, all of them stay out of sight until the menu closes
/// (hide_now puts them back onto their monitor). Watched for the first second.
async fn keep_game_down(app: &AppHandle, token: u64) {
    let Some(g) = state(app).fullscreen.lock().unwrap().map(|(g, _)| g as isize) else { return };
    let mut noted = false;
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if !visible(app) || state(app).focus_gen.load(Ordering::SeqCst) != token || !winapi::is_window(g) {
            return;
        }
        if winapi::foreground_hwnd() != g && !winapi::is_iconic(g) {
            if !noted {
                noted = true;
                crate::debug::note("overlay", serde_json::json!({ "minimized": true }));
            }
            winapi::minimize_quietly(g);
        }
    }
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
fn leave(app: &AppHandle, ms: u64) {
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

fn same_handoff(app: &AppHandle, gen: Option<u64>) -> bool {
    leaving(app) && gen == Some(state(app).hide_gen.load(Ordering::SeqCst))
}

/// The launcher has drawn Home behind us. With the game's picture up, this
/// window plays the wave itself (a hole out of the Home button, Home behind
/// it) and goes when it's done (overlay:left): it's on screen throughout, so
/// nothing of the launcher's can show before its time. Without one it goes
/// at once (the launcher plays the wave then).
pub async fn left(app: &AppHandle, gen: Option<u64>) {
    if !same_handoff(app, gen) {
        return;
    }
    if state(app).covered.load(Ordering::SeqCst) {
        send_to(app, LABEL, "overlay:reveal", Value::from(gen));
    } else {
        hide_now(app, false).await;
    }
}

/// The page's wave is over.
pub async fn done(app: &AppHandle, gen: Option<u64>) {
    if same_handoff(app, gen) {
        hide_now(app, false).await;
    }
}

/// Before the launcher comes up behind it: the page puts the game's picture
/// under its closing menu, so what shows through it is the game (frozen, as
/// it is) and never the launcher. `from`: where the Home button is (the
/// wave's start). Waits (0.3 s at most) for the page to say it's up.
async fn cover(app: &AppHandle, frame: &str, from: &Value, gen: u64, direct: Option<&GuideReturn>) {
    let o = state(app);
    o.covered.store(false, Ordering::SeqCst);
    send_to(app, LABEL, "overlay:cover", serde_json::json!({
        "frame": frame, "from": from, "handoff": gen,
        "direct": direct.is_some(), "token": direct.and_then(|g| g.prepared)
    }));
    // Continue on the first presented frame, without a polling interval.
    let _ = tokio::time::timeout(Duration::from_millis(300), async {
        while same_handoff(app, Some(gen)) && !o.covered.load(Ordering::SeqCst) {
            o.cover_ready.notified().await;
        }
    }).await;
}

pub fn set_covered(app: &AppHandle, gen: Option<u64>) {
    if same_handoff(app, gen) {
        state(app).covered.store(true, Ordering::SeqCst);
        state(app).cover_ready.notify_one();
    }
}

/// The page has the exclusive-fullscreen game's picture up (overlay:backdrop).
pub fn set_backdrop_up(app: &AppHandle) {
    state(app).backdrop_up.store(true, Ordering::SeqCst);
}

/// The exclusive-fullscreen game's picture taken as this menu opened (the
/// game is minimized behind it, so it can't be captured now).
pub fn backdrop(app: &AppHandle) -> Option<String> {
    if !visible(app) {
        return None;
    }
    state(app).backdrop.lock().unwrap().clone()
}

/// The last good picture of `pid`'s exclusive-fullscreen window, taken as a
/// menu opened over it: Continue's wave shows it while the game is minimized.
pub fn picture_of(app: &AppHandle, pid: u32) -> Option<String> {
    state(app).picture.lock().unwrap().as_ref()
        .filter(|(g, owner, _)| *owner == pid && winapi::window_pid(*g as isize) == pid).map(|(_, _, p)| p.clone())
}

struct GuideReturn {
    hwnd: isize,
    pid: u32,
    prepared: Option<i64>,
}

/// A Guide hold uses the menu's cover and reveal without opening the menu,
/// forwarding input to it or taking focus away from the game prematurely.
pub async fn home_from_game(app: &AppHandle, hwnd: isize, pid: u32, id: String, shot: Option<(String, Option<i64>)>) {
    let current = || winapi::foreground_hwnd() == hwnd && winapi::window_pid(hwnd) == pid
        && launcher(app).monitor.get(&id).is_some_and(|r| r.pid == pid);
    if !current() { return; }
    let Some(win) = window(app).await else {
        // A missing overlay window should not strand a player in the game.
        if current() {
            games::set_sleep(app, false);
            games::show_launcher(app, Some(serde_json::json!({"view":"home", "gameId":id, "fromOverlay":true, "covered":true}))).await;
        }
        return;
    };
    if begin(app, &win, "home").await.is_none() { return; }
    if !current() {
        hide_now(app, false).await;
        return;
    }
    let o = state(app);
    *o.prev_foreground.lock().unwrap() = Some(hwnd as i64);
    let rect = winapi::window_monitor_rect(hwnd).unwrap_or_else(|| winapi::monitor_rect(0, 0, 1, 1));
    if winapi::exclusive_fullscreen() {
        *o.fullscreen.lock().unwrap() = Some((hwnd as i64, rect));
    }
    let (frame, prepared) = match shot {
        Some((picture, token)) => {
            // A staged frame is already in WebView2. Keep the original for
            // Continue without copying the JPEG across IPC a second time.
            let send = token.is_none().then(|| picture.clone());
            *o.picture.lock().unwrap() = Some((hwnd as i64, pid, picture));
            (send, token)
        }
        None => (picture_of(app, pid), None),
    };
    winapi::show_topmost_at(games::hwnd_of(&win), rect);
    leave(app, 1800);
    let nav = serde_json::json!({"view":"home", "gameId":id, "fromGuide":true});
    handoff(app, nav, frame, Some(GuideReturn { hwnd, pid, prepared })).await;
}

pub async fn navigate(app: &AppHandle, nav: Value) {
    if !visible(app) || leaving(app) { return; }
    let gen = state(app).hide_gen.load(Ordering::SeqCst);
    leave(app, 1800);
    let frame = games::menu_frame(app, game_window(app)).await.or_else(|| backdrop(app));
    if gen == state(app).hide_gen.load(Ordering::SeqCst) && leaving(app) {
        handoff(app, nav, frame, None).await;
    }
}

async fn handoff(app: &AppHandle, mut nav: Value, frame: Option<String>, direct: Option<GuideReturn>) {
    let gen = state(app).hide_gen.load(Ordering::SeqCst);
    let from_guide = direct.is_some();
    // Choose the animation owner once. Even a late cover acknowledgment
    // must not launch two ripples. Without an acknowledgment, Home fades in.
    if frame.is_some() || nav["view"] == "home" {
        cover(app, frame.as_deref().unwrap_or_default(), &nav["from"], gen, direct.as_ref()).await;
        nav["covered"] = Value::Bool(true);
    }
    if !same_handoff(app, Some(gen)) { return; }
    // Presenting the overlay can briefly leave focus with the Windows
    // desktop as an exclusive game minimizes. Only a different application
    // should cancel a hold already committed on the game's own window.
    if direct.is_some_and(|g| {
        let fg = winapi::foreground_hwnd();
        winapi::window_pid(g.hwnd) != g.pid
            || (fg != 0 && fg != g.hwnd && fg != hwnd(app) && fg != games::main_hwnd(app)
                && winapi::window_pid(fg) != g.pid && !winapi::is_desktop_window(fg))
    }) {
        hide_now(app, false).await;
        return;
    }
    nav["fromOverlay"] = Value::Bool(true);
    nav["handoff"] = Value::from(gen);
    games::show_launcher(app, Some(nav)).await;
    if from_guide {
        // An opaque fullscreen cover can throttle both of Home's animation
        // frames in WebView2. Once Home is restored and in front, let the
        // fade uncover it even if launcher:drawn is still waiting for a frame.
        // The renderer ignores a duplicate reveal for the same handoff.
        let home = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            if same_handoff(&home, Some(gen)) && games::launcher_in_front(&home)
                && state(&home).covered.load(Ordering::SeqCst) {
                send_to(&home, LABEL, "overlay:reveal", Value::from(gen));
            }
        });
        // The shell can take focus from Home partway through the fade.
        // Observe only this handoff, never ordinary Quick Menu or Alt+Tab.
        let until = tokio::time::Instant::now() + Duration::from_millis(330);
        let mut watch = winapi::GuideFocus::default();
        while tokio::time::Instant::now() < until && same_handoff(app, Some(gen))
            && winapi::watch_guide_focus(&mut watch) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

/// The window of `pid` last seen in exclusive fullscreen, and its monitor:
/// Continue brings it back onto that monitor (see focus_window_onto).
pub fn fullscreen_window_of(app: &AppHandle, pid: u32) -> Option<(isize, (i32, i32, i32, i32))> {
    let (h, rect) = (*state(app).fullscreen.lock().unwrap())?;
    let h = h as isize;
    (winapi::is_window(h) && winapi::window_pid(h) == pid).then_some((h, rect))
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
    if !visible(app) || leaving(app) {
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
    // A late second "closed" must not invalidate an exclusive return already in progress.
    if !o.visible.swap(false, Ordering::SeqCst) {
        return;
    }
    let gen = o.hide_gen.fetch_add(1, Ordering::SeqCst) + 1;
    o.leaving.store(false, Ordering::SeqCst);
    o.covered.store(false, Ordering::SeqCst);
    sync_forwarding(app);
    let Some(win) = app.get_webview_window(LABEL) else {
        on_visibility(app, false).await;
        return;
    };
    o.focus_gen.fetch_add(1, Ordering::SeqCst);
    // Back to a game that was in exclusive fullscreen: the game first, onto
    // its own monitor, while this window still shows its picture (the
    // desktop never shows in between); this window goes once it's back.
    let exclusive = o.exclusive.swap(false, Ordering::SeqCst);
    let fullscreen = *o.fullscreen.lock().unwrap();
    let prev = *o.prev_foreground.lock().unwrap();
    if let Some((g, rect)) = fullscreen.filter(|(g, _)| exclusive && restore_focus && prev == Some(*g) && winapi::is_window(*g as isize)) {
        o.prev_foreground.lock().unwrap().take();
        o.returned_at.store(now_ms(), Ordering::SeqCst);
        // Resume a paused game before it gets focus back.
        on_visibility(app, false).await;
        if o.hide_gen.load(Ordering::SeqCst) != gen {
            return;
        }
        l.system.focus_window_onto(g as isize, rect).await;
        for _ in 0..30 {
            if winapi::foreground_hwnd() == g as isize && !winapi::is_iconic(g as isize) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // (Its first fullscreen frames.)
        tokio::time::sleep(Duration::from_millis(150)).await;
        if o.hide_gen.load(Ordering::SeqCst) != gen {
            return; // a new menu opened meanwhile
        }
        *o.backdrop.lock().unwrap() = None;
        send_to(app, LABEL, "overlay:hidden", Value::Null);
        if o.toast_until.load(Ordering::SeqCst) > now_ms() {
            let _ = win.set_ignore_cursor_events(true);
            o.toast_shown.store(true, Ordering::SeqCst);
            hold_for_toasts(app);
        } else {
            winapi::hide_window(games::hwnd_of(&win));
            awake(app, false);
        }
        return;
    }
    // Whatever is still open in the page goes too (it opened the launcher, or
    // the game ended), so it never shows up again with the next menu or toast.
    *o.backdrop.lock().unwrap() = None;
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
    let prev = o.prev_foreground.lock().unwrap().take().filter(|h| *h as isize != games::hwnd_of(&win));
    on_visibility(app, false).await;
    if restore_focus && o.hide_gen.load(Ordering::SeqCst) == gen {
        if let Some(h) = prev {
            l.system.focus_window(h as isize).await;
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

fn sync_forwarding(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = launcher(&app).system.set_pad_forward(visible(&app)).await {
            crate::controller::report_input_error(&app, &e);
        }
    });
}

/// Update sleep, pause / resume the game, and (when hiding) unmute the virtual
/// controller. Muting on `shown == true` happens in `begin()`.
async fn on_visibility(app: &AppHandle, shown: bool) {
    crate::debug::note("overlay", serde_json::json!({ "shown": shown }));
    if !shown {
        if let Err(e) = crate::controller::sync_mute(app).await {
            crate::controller::report_input_error(app, &e);
            crate::controller::update_passthrough_mute(app);
        }
        if visible(app) { return; }
    }
    games::update_sleep(app);
    if shown {
        games::schedule_pause(app);
    } else {
        games::update_pause(app).await;
    }
}
