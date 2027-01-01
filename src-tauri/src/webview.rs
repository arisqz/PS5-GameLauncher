//! The first-time setup's web pages: SteamGridDB, where the user signs in
//! with Steam and the API
//! key is read off its API page, the Discord Developer Portal, Epic's sign-in,
//! and the Azure portal and Microsoft's sign-in for Xbox (also the sign-in
//! dialogs of ui/weblogin.js). Each is a WebView2 of its own (same browser
//! process as the launcher, a profile per partition so its sign-ins stay
//! apart), in a child window with the page box's rounded corners, placed over
//! that box. renderer/js/bridge.js gives the page a <webview> element with
//! the methods setup.js and webpointer.js use, and routes them here.
//!
//! Each page stays on its own sites: links anywhere else open in the default
//! browser, pop-ups open in the same view when allowed, permission requests
//! are turned down, and passkey requests fail quietly (no Windows Security
//! window).

use crate::util::send_to;
use regex::Regex;
use serde_json::{json, Value};
use std::{cell::RefCell, collections::HashMap, sync::LazyLock};
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::{CallDevToolsProtocolMethodCompletedHandler, CapturePreviewCompletedHandler, CreateCoreWebView2ControllerCompletedHandler, DOMContentLoadedEventHandler, DocumentTitleChangedEventHandler, ExecuteScriptCompletedHandler, NavigationCompletedEventHandler, NavigationStartingEventHandler, NewWindowRequestedEventHandler, PermissionRequestedEventHandler, SourceChangedEventHandler, WindowCloseRequestedEventHandler};
use windows::core::{Interface, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{CreateRoundRectRgn, CreateSolidBrush, SetWindowRgn, HBRUSH};
use windows::Win32::UI::WindowsAndMessaging::*;

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 48 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

struct Kind {
    start: Regex,
    hosts: Regex,
}

fn steam_store_partition(partition: &str) -> bool {
    let Some(key) = partition.strip_prefix("persist:steamstore-") else { return false };
    let Some((profile, steam)) = key.split_once('-') else { return false };
    key.len() <= 48
        && !profile.is_empty()
        && profile.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && (steam == "none" || (!steam.is_empty() && steam.bytes().all(|b| b.is_ascii_digit())))
}

fn kind_of(partition: &str) -> Option<Kind> {
    match partition {
        p if p.starts_with("persist:tv-") && valid_id(&p[11..]) => Some(Kind {
            start: Regex::new(r"^https://www\.youtube\.com/tv$").unwrap(),
            hosts: Regex::new(r"^(?:(?:www|accounts|consent)\.)?youtube\.com$|^(?:accounts|consent)\.google\.com$").unwrap(),
        }),
        "persist:sgdb" => Some(Kind {
            start: Regex::new(r"(?i)^https://(www\.)?steamgriddb\.com/").unwrap(),
            hosts: Regex::new(r"(?i)^(?:www\.)?steamgriddb\.com$|^steamcommunity\.com$|^(?:[a-z0-9-]+\.)*steampowered\.com$").unwrap(),
        }),
        // The Steam Store's sign-in, for the account's store preferences (renderer/js/steamStorePrefs.js).
        p if steam_store_partition(p) => Some(Kind {
            start: Regex::new(r"(?i)^https://store\.steampowered\.com/account/").unwrap(),
            hosts: Regex::new(r"(?i)^steamcommunity\.com$|^(?:[a-z0-9-]+\.)*steampowered\.com$").unwrap(),
        }),
        // Epic's sign-in page (legendary.rs), with the accounts it lets people sign in with.
        "persist:epic" => Some(Kind {
            start: Regex::new(r"(?i)^https://www\.epicgames\.com/id/").unwrap(),
            hosts: Regex::new(r"(?i)^(?:[a-z0-9-]+\.)*(?:epicgames\.com|epicgames\.dev|unrealengine\.com|google\.com|youtube\.com|apple\.com|live\.com|microsoftonline\.com|microsoft\.com|xbox\.com|steamcommunity\.com|steampowered\.com|facebook\.com|nintendo\.com|nintendo\.net|twitch\.tv|playstation\.com|sony\.com|lego\.com|hcaptcha\.com|arkoselabs\.com)$").unwrap(),
        }),
        // Microsoft's sign-in for the Xbox library (xboxlive.rs), and in the
        // setup the Azure portal's app registrations before it, where the app
        // ID it needs is made (signing up for Azure opens in the browser).
        "persist:xbox" => Some(Kind {
            start: Regex::new(r"(?i)^https://login\.microsoftonline\.com/consumers/oauth2/v2\.0/authorize\?|^https://portal\.azure\.com/").unwrap(),
            hosts: Regex::new(r"(?i)^(?:[a-z0-9-]+\.)*(?:microsoftonline\.com|microsoftonline-p\.com|live\.com|microsoft\.com|msauth\.net|msftauth\.net|xbox\.com|passport\.net|outlook\.com|github\.com|portal\.azure\.com)$").unwrap(),
        }),
        "persist:discord" => Some(Kind { start: Regex::new(r"(?i)^https://discord\.com/developers/").unwrap(), hosts: Regex::new(r"(?i)^(?:www\.)?discord\.com$").unwrap() }),
        // General PS5-style built-in browser for web settings/auth links (HTTPS + loopback OAuth callback).
        "persist:browser" => Some(Kind {
            start: Regex::new(r"(?i)^https://").unwrap(),
            hosts: Regex::new(r"(?i)^[a-z0-9.-]+$").unwrap(),
        }),
        _ => None,
    }
}

fn allowed(hosts: &Regex, url: &str) -> bool {
    tauri::Url::parse(url).is_ok_and(|u| {
        let host = u.host_str().unwrap_or("");
        if u.scheme() == "https" {
            !host.is_empty() && hosts.is_match(host)
        } else {
            u.scheme() == "http" && host == "127.0.0.1" && hosts.is_match(host)
        }
    })
}

struct Guest {
    container: HWND,
    controller: Option<ICoreWebView2Controller>,
    core: Option<ICoreWebView2>,
    url: String,
    rect: (i32, i32, i32, i32),
    radius: i32,
    visible: bool,
    pending: Vec<Box<dyn FnOnce(&ICoreWebView2Controller, &ICoreWebView2)>>,
}

thread_local! {
    // UI thread only (WebView2 objects live there).
    static GUESTS: RefCell<HashMap<u32, Guest>> = RefCell::new(HashMap::new());
}

static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

fn event(id: u32, kind: &str, extra: Value) {
    let Some(app) = APP.get() else { return };
    let mut v = json!({ "id": id, "type": kind });
    if let (Value::Object(o), Value::Object(e)) = (&mut v, extra) {
        for (k, x) in e {
            o.insert(k, x);
        }
    }
    send_to(app, "main", "web:event", v);
}

fn take_pwstr(p: PWSTR) -> String {
    if p.is_null() {
        return String::new();
    }
    let s = unsafe { p.to_string().unwrap_or_default() };
    unsafe { windows::Win32::System::Com::CoTaskMemFree(Some(p.0 as _)) };
    s
}

unsafe extern "system" fn host_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    DefWindowProcW(hwnd, msg, wp, lp)
}

fn container_class() -> PCWSTR {
    static CLASS: LazyLock<Vec<u16>> = LazyLock::new(|| "PS5GLWebHost\0".encode_utf16().collect());
    static REGISTERED: std::sync::Once = std::sync::Once::new();
    REGISTERED.call_once(|| unsafe {
        let wc = WNDCLASSW {
            lpfnWndProc: Some(host_proc),
            lpszClassName: PCWSTR(CLASS.as_ptr()),
            hbrBackground: HBRUSH(CreateSolidBrush(windows::Win32::Foundation::COLORREF(0x00261e1b)).0),
            ..Default::default()
        };
        RegisterClassW(&wc);
    });
    PCWSTR(CLASS.as_ptr())
}

fn place(g: &Guest) {
    let (x, y, w, h) = g.rect;
    unsafe {
        let _ = SetWindowPos(g.container, Some(HWND_TOP), x, y, w.max(1), h.max(1), SWP_NOACTIVATE | if g.visible { SWP_SHOWWINDOW } else { SWP_HIDEWINDOW });
        if g.radius > 0 {
            let r = g.radius * 2;
            let rgn = CreateRoundRectRgn(0, 0, w + 1, h + 1, r, r);
            if SetWindowRgn(g.container, Some(rgn), true) == 0 {
                let _ = windows::Win32::Graphics::Gdi::DeleteObject(windows::Win32::Graphics::Gdi::HGDIOBJ(rgn.0));
            }
        }
        if let Some(c) = &g.controller {
            let _ = c.SetBounds(RECT { left: 0, top: 0, right: w, bottom: h });
            let _ = c.SetIsVisible(g.visible);
        }
    }
}

fn with_guest<R>(id: u32, f: impl FnOnce(&mut Guest) -> R) -> Option<R> {
    GUESTS.with(|g| g.borrow_mut().get_mut(&id).map(f))
}

/// Run on the guest's WebView2 once it exists.
fn when_ready(id: u32, f: impl FnOnce(&ICoreWebView2Controller, &ICoreWebView2) + 'static) {
    let mut f = Some(f);
    let ready = with_guest(id, |g| match (&g.controller, &g.core) {
        (Some(c), Some(w)) => Some((c.clone(), w.clone())),
        _ => {
            if let Some(f) = f.take() {
                g.pending.push(Box::new(f));
            }
            None
        }
    })
    .flatten();
    // Called with the list unlocked (the call may come back here).
    if let (Some((c, w)), Some(f)) = (ready, f) {
        f(&c, &w);
    }
}

/// Run on the UI thread and get the result back.
async fn on_ui<R: Send + 'static>(app: &AppHandle, f: impl FnOnce() -> R + Send + 'static) -> Result<R, String> {
    let (tx, rx) = oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())
}

fn rect_of(v: &Value) -> (i32, i32, i32, i32) {
    let n = |i: usize| crate::util::num(&v[i]).round() as i32;
    (n(0), n(1), n(2), n(3))
}

/// A new view: { id, src, partition, ua, rect: [x, y, w, h] (physical px), radius, visible }.
pub async fn create(app: &AppHandle, a: Value) -> Result<Value, String> {
    let _ = APP.set(app.clone());
    let id = a["id"].as_u64().unwrap_or(0) as u32;
    let src = a["src"].as_str().unwrap_or("").to_string();
    let partition = a["partition"].as_str().unwrap_or("").to_string();
    // will-attach-webview: only the known pages, starting where they should.
    let Some(kind) = kind_of(&partition) else { return Ok(json!(false)) };
    if !kind.start.is_match(&src) {
        return Ok(json!(false));
    }
    let main = app.get_webview_window("main").ok_or("no window")?;
    let parent = SendBox(HWND(main.hwnd().map_err(|e| e.to_string())?.0));
    // The launcher's own WebView2 environment (one browser process for all);
    // TV mode creates a separate TVWebView environment with browser extensions enabled.
    let (etx, erx) = oneshot::channel::<SendBox<Option<ICoreWebView2Environment>>>();
    let tv = partition.starts_with("persist:tv-");
    let extension = if tv { crate::tv::extension(app).await } else { None };
    if tv {
        let path = crate::launcher(app).dirs.data.join("TVWebView");
        on_ui(app, move || unsafe {
            let options = webview2_com::CoreWebView2EnvironmentOptions::default();
            options.set_are_browser_extensions_enabled(true);
            let options: ICoreWebView2EnvironmentOptions = options.into();
            let handler = webview2_com::CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |_, env| {
                let _ = etx.send(SendBox(env));
                Ok(())
            }));
            CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &HSTRING::from(path.as_os_str()), &options, &handler)
        }).await?.map_err(|e| e.to_string())?;
    } else {
    let mut etx = Some(etx);
    main.with_webview(move |w| unsafe {
        let env = w.controller().CoreWebView2().ok().and_then(|c| c.cast::<ICoreWebView2_2>().ok()).and_then(|c| c.Environment().ok());
        if let Some(t) = etx.take() {
            let _ = t.send(SendBox(env));
        }
    })
    .map_err(|e| e.to_string())?;
    }
    let env = erx.await.map_err(|e| e.to_string())?.get().ok_or("no WebView2 environment")?;
    let env = SendBox(env);
    let ua = if tv { crate::tv::AGENT } else { a["ua"].as_str().unwrap_or("") }.to_string();
    let rect = rect_of(&a["rect"]);
    let radius = crate::util::num(&a["radius"]).round() as i32;
    let visible = a["visible"] != false;
    let profile = partition.trim_start_matches("persist:").to_string();
    let browser_guest = partition == "persist:browser";
    on_ui(app, move || unsafe {
        let env = env.get();
        let parent = parent.get();
        let Ok(container) = CreateWindowExW(WINDOW_EX_STYLE(0), container_class(), PCWSTR::null(), WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS, rect.0, rect.1, rect.2.max(1), rect.3.max(1), Some(parent), None, None, None) else {
            return;
        };
        GUESTS.with(|g| {
            if let Some(old) = g.borrow_mut().insert(id, Guest { container, controller: None, core: None, url: src.clone(), rect, radius, visible, pending: Vec::new() }) {
                if let Some(c) = old.controller {
                    let _ = c.Close();
                }
                let _ = DestroyWindow(old.container);
            }
        });
        with_guest(id, |g| place(g));
        let hosts = kind.hosts;
        let handler = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |err, controller| {
            if err.is_err() {
                event(id, "did-fail-load", json!({}));
                return Ok(());
            }
            let Some(controller) = controller else { return Ok(()) };
            let Ok(core) = controller.CoreWebView2() else { return Ok(()) };
            // Gone already (the setup moved on while it was being made).
            if GUESTS.with(|g| !g.borrow().contains_key(&id)) {
                let _ = controller.Close();
                return Ok(());
            }
            setup_guest(id, &controller, &core, hosts.clone(), &ua, &src, tv, browser_guest, extension.as_deref());
            let pending = with_guest(id, |g| {
                g.controller = Some(controller.clone());
                g.core = Some(core.clone());
                place(g);
                std::mem::take(&mut g.pending)
            })
            .unwrap_or_default();
            for f in pending {
                f(&controller, &core);
            }
            Ok(())
        }));
        let made = (|| -> windows::core::Result<()> {
            let env10 = env.cast::<ICoreWebView2Environment10>()?;
            let opts = env10.CreateCoreWebView2ControllerOptions()?;
            opts.SetProfileName(&HSTRING::from(profile.as_str()))?;
            if let Ok(o3) = opts.cast::<ICoreWebView2ControllerOptions3>() {
                // The page box's own color until the page paints.
                let _ = o3.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR { R: 0x1b, G: 0x1e, B: 0x26, A: 255 });
            }
            env10.CreateCoreWebView2ControllerWithOptions(container, &opts, &handler)
        })();
        if tv && made.is_err() { event(id, "did-fail-load", json!({})); }
        else if made.is_err() {
            let _ = env.CreateCoreWebView2Controller(container, &handler);
        }
    })
    .await?;
    Ok(json!(true))
}

struct SendBox<T>(T);
unsafe impl<T> Send for SendBox<T> {}
impl<T> SendBox<T> {
    /// Moves the whole box into a closure (not just its field).
    fn get(self) -> T {
        self.0
    }
}

unsafe fn setup_guest(id: u32, controller: &ICoreWebView2Controller, core: &ICoreWebView2, hosts: Regex, ua: &str, src: &str, tv: bool, allow_clipboard: bool, extension: Option<&std::path::Path>) {
    let mut token = 0i64;
    if let Ok(settings) = core.Settings() {
        let _ = settings.SetAreDevToolsEnabled(cfg!(debug_assertions));
        let _ = settings.SetIsStatusBarEnabled(false);
        let _ = settings.SetIsZoomControlEnabled(false);
        if let Ok(s2) = settings.cast::<ICoreWebView2Settings2>() {
            if !ua.is_empty() {
                let _ = s2.SetUserAgent(&HSTRING::from(ua));
            }
        }
        if let Ok(s5) = settings.cast::<ICoreWebView2Settings5>() {
            let _ = s5.SetIsPinchZoomEnabled(false);
        }
        if let Ok(s6) = settings.cast::<ICoreWebView2Settings6>() {
            let _ = s6.SetIsSwipeNavigationEnabled(false);
        }
    }
    // will-navigate / will-redirect: only its own sites; links anywhere else
    // open in the default browser (redirects elsewhere just stop).
    let h = hosts.clone();
    let _ = core.add_NavigationStarting(
        &NavigationStartingEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut uri = PWSTR::null();
            args.Uri(&mut uri)?;
            let uri = take_pwstr(uri);
            let mut redirected = windows::core::BOOL::default();
            let _ = args.IsRedirected(&mut redirected);
            if !allowed(&h, &uri) {
                args.SetCancel(true)?;
                if !redirected.as_bool() && (uri.starts_with("http://") || uri.starts_with("https://")) {
                    crate::winapi::open_external(&uri);
                }
                return Ok(());
            }
            with_guest(id, |g| g.url = uri.clone());
            event(id, "did-start-navigation", json!({ "url": uri, "isMainFrame": true, "isInPlace": false }));
            Ok(())
        })),
        &mut token,
    );
    // A page asking for a new window (Steam's sign-in, say): in this same view when allowed.
    let h = hosts.clone();
    let _ = core.add_NewWindowRequested(
        &NewWindowRequestedEventHandler::create(Box::new(move |wv, args| {
            let Some(args) = args else { return Ok(()) };
            let mut uri = PWSTR::null();
            args.Uri(&mut uri)?;
            let uri = take_pwstr(uri);
            args.SetHandled(true)?;
            if allowed(&h, &uri) {
                if let Some(wv) = wv {
                    let _ = wv.Navigate(&HSTRING::from(uri.as_str()));
                }
            } else if uri.starts_with("http://") || uri.starts_with("https://") {
                crate::winapi::open_external(&uri);
            }
            Ok(())
        })),
        &mut token,
    );
    let _ = core.add_PermissionRequested(
        &PermissionRequestedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let mut kind = COREWEBVIEW2_PERMISSION_KIND_UNKNOWN_PERMISSION;
                let _ = args.PermissionKind(&mut kind);
                let state = if allow_clipboard && kind == COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ {
                    COREWEBVIEW2_PERMISSION_STATE_ALLOW
                } else {
                    COREWEBVIEW2_PERMISSION_STATE_DENY
                };
                args.SetState(state)?;
            }
            Ok(())
        })),
        &mut token,
    );
    let _ = core.add_DocumentTitleChanged(
        &DocumentTitleChangedEventHandler::create(Box::new(move |wv, _| {
            if let Some(wv) = wv {
                let mut t = PWSTR::null();
                if wv.DocumentTitle(&mut t).is_ok() {
                    let title = take_pwstr(t);
                    event(id, "title", json!({ "title": title }));
                }
            }
            Ok(())
        })),
        &mut token,
    );
    let _ = core.add_SourceChanged(
        &SourceChangedEventHandler::create(Box::new(move |wv, _| {
            if let Some(wv) = wv {
                let mut s = PWSTR::null();
                if wv.Source(&mut s).is_ok() {
                    let s = take_pwstr(s);
                    with_guest(id, |g| g.url = s.clone());
                    event(id, "url", json!({ "url": s }));
                }
            }
            Ok(())
        })),
        &mut token,
    );
    if let Ok(c2) = core.cast::<ICoreWebView2_2>() {
        let _ = c2.add_DOMContentLoaded(
            &DOMContentLoadedEventHandler::create(Box::new(move |_, _| {
                event(id, "dom-ready", json!({}));
                Ok(())
            })),
            &mut token,
        );
    }
    let _ = core.add_NavigationCompleted(
        &NavigationCompletedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let mut ok = windows::core::BOOL::default();
                let _ = args.IsSuccess(&mut ok);
                if !ok.as_bool() {
                    event(id, "did-fail-load", json!({ "isMainFrame": true }));
                }
            }
            Ok(())
        })),
        &mut token,
    );
    // The page closed itself (window.close(): the end of Steam's sign-in pop-up).
    let _ = core.add_WindowCloseRequested(
        &WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
            event(id, "close", json!({}));
            Ok(())
        })),
        &mut token,
    );
    // Passkeys: a page can still ask for one without PublicKeyCredential (see
    // the WebAuth switch). DevTools' virtual authenticators take those requests
    // in its place, and with none added they fail quietly.
    cdp(core, "WebAuthn.enable", r#"{"enableUI":false}"#, |_| {});
    let _ = controller.SetIsVisible(true);
    if tv {
        if let Some(path) = extension {
            let install = || -> windows::core::Result<()> {
                let profile = core.cast::<ICoreWebView2_13>()?.Profile()?.cast::<ICoreWebView2Profile7>()?;
                let view = core.clone();
                let url = HSTRING::from(src);
                let handler = webview2_com::ProfileAddBrowserExtensionCompletedHandler::create(Box::new(move |err, ext| {
                    let mut enabled = windows::core::BOOL::default();
                    if let Some(e) = ext { let _ = e.IsEnabled(&mut enabled); }
                    if err.is_err() || !enabled.as_bool() { event(id, "filter-unavailable", json!({})); }
                    navigate_tv(id, &view, &url);
                    Ok(())
                }));
                profile.AddBrowserExtension(&HSTRING::from(path.as_os_str()), &handler)
            };
            if install().is_ok() { return; }
        }
        event(id, "filter-unavailable", json!({}));
        navigate_tv(id, core, &HSTRING::from(src));
        return;
    }
    let _ = core.Navigate(&HSTRING::from(src));
}

// Register the TV-specific format check before the first player script runs.
// No script is registered on the launcher or sign-in guest controllers.
unsafe fn navigate_tv(id: u32, core: &ICoreWebView2, url: &HSTRING) {
    if !GUESTS.with(|g| g.borrow().contains_key(&id)) { return; }
    let view = core.clone();
    let target = url.clone();
    let handler = webview2_com::AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(Box::new(move |_, _| {
        if GUESTS.with(|g| g.borrow().contains_key(&id)) {
            let _ = view.Navigate(&target);
        }
        Ok(())
    }));
    if core.AddScriptToExecuteOnDocumentCreated(&HSTRING::from(crate::tv::TV_COMPAT), &handler).is_err() {
        let _ = core.Navigate(url);
    }
}

unsafe fn cdp(core: &ICoreWebView2, method: &str, params: &str, done: impl FnOnce(String) + 'static) {
    let mut done = Some(done);
    let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |_, res: String| {
        if let Some(d) = done.take() {
            d(res);
        }
        Ok(())
    }));
    let _ = core.CallDevToolsProtocolMethod(&HSTRING::from(method), &HSTRING::from(params), &handler);
}

/// Where the box is now, and whether the live page shows there.
pub async fn bounds(app: &AppHandle, a: Value) -> Result<Value, String> {
    let id = a["id"].as_u64().unwrap_or(0) as u32;
    let rect = rect_of(&a["rect"]);
    let radius = crate::util::num(&a["radius"]).round() as i32;
    let visible = a["visible"] != false;
    on_ui(app, move || {
        with_guest(id, |g| {
            g.rect = rect;
            g.radius = radius;
            g.visible = visible;
            place(g);
        });
    })
    .await?;
    Ok(Value::Null)
}

pub async fn destroy(app: &AppHandle, id: u32) -> Result<Value, String> {
    on_ui(app, move || {
        if let Some(g) = GUESTS.with(|g| g.borrow_mut().remove(&id)) {
            unsafe {
                if let Some(c) = &g.controller {
                    let _ = c.Close();
                }
                let _ = DestroyWindow(g.container);
            }
        }
    })
    .await?;
    Ok(Value::Null)
}

pub async fn navigate(app: &AppHandle, id: u32, url: String) -> Result<Value, String> {
    on_ui(app, move || {
        when_ready(id, move |_, core| unsafe {
            let _ = core.Navigate(&HSTRING::from(url.as_str()));
        });
    })
    .await?;
    Ok(Value::Null)
}

pub async fn reload(app: &AppHandle, id: u32) -> Result<Value, String> {
    on_ui(app, move || {
        when_ready(id, |_, core| unsafe {
            let _ = core.Reload();
        });
    })
    .await?;
    Ok(Value::Null)
}

pub async fn history_nav(app: &AppHandle, id: u32, forward: bool) -> Result<Value, String> {
    let (tx, rx) = oneshot::channel::<bool>();
    let tx = SendBox(Some(tx));
    on_ui(app, move || {
        let mut tx = tx;
        let found = with_guest(id, |_| ()).is_some();
        if !found {
            if let Some(t) = tx.0.take() {
                let _ = t.send(false);
            }
            return;
        }
        when_ready(id, move |_, core| unsafe {
            let mut can = windows::core::BOOL::default();
            let ok = if forward {
                core.CanGoForward(&mut can).is_ok() && can.as_bool() && core.GoForward().is_ok()
            } else {
                core.CanGoBack(&mut can).is_ok() && can.as_bool() && core.GoBack().is_ok()
            };
            if let Some(t) = tx.0.take() {
                let _ = t.send(ok);
            }
        });
    })
    .await?;
    Ok(json!(rx.await.unwrap_or(false)))
}

/// executeJavaScript: the script's value (JSON).
pub async fn exec(app: &AppHandle, id: u32, code: String) -> Result<Value, String> {
    let (tx, rx) = oneshot::channel::<String>();
    let tx = SendBox(Some(tx));
    on_ui(app, move || {
        let mut tx = tx;
        let found = with_guest(id, |_| ()).is_some();
        if !found {
            return;
        }
        when_ready(id, move |_, core| unsafe {
            let mut tx = tx.0.take();
            let handler = ExecuteScriptCompletedHandler::create(Box::new(move |_, res: String| {
                if let Some(t) = tx.take() {
                    let _ = t.send(res);
                }
                Ok(())
            }));
            let _ = core.ExecuteScript(&HSTRING::from(code.as_str()), &handler);
        });
    })
    .await?;
    let res = tokio::time::timeout(std::time::Duration::from_secs(10), rx).await.map_err(|_| "The page didn't answer.".to_string())?.map_err(|_| "The page is gone.".to_string())?;
    Ok(serde_json::from_str(&res).unwrap_or(Value::Null))
}

pub async fn zoom(app: &AppHandle, id: u32, factor: f64) -> Result<Value, String> {
    on_ui(app, move || {
        when_ready(id, move |c, _| unsafe {
            let _ = c.SetZoomFactor(factor);
        });
    })
    .await?;
    Ok(Value::Null)
}

/// sendInputEvent (mouseMove, mouseDown, mouseUp, mouseWheel, keyDown, keyUp at view
/// coordinates), through the DevTools protocol.
pub async fn input(app: &AppHandle, id: u32, ev: Value, zoom: f64) -> Result<Value, String> {
    let z = if zoom > 0.0 { zoom } else { 1.0 };
    let x = crate::util::num(&ev["x"]) / z;
    let y = crate::util::num(&ev["y"]) / z;
    let (method, params) = match ev["type"].as_str().unwrap_or("") {
        "keyDown" | "keyUp" => {
            let key = ev["key"].as_str().unwrap_or("");
            let vk = match key {
                "Enter" => 13,
                "Escape" => 27,
                "ArrowLeft" => 37,
                "ArrowUp" => 38,
                "ArrowRight" => 39,
                "ArrowDown" => 40,
                "Backspace" => 8,
                "MediaTrackNext" => 176,
                "MediaTrackPrevious" => 177,
                "MediaPlayPause" => 179,
                "MediaRewind" => 227,
                "MediaFastForward" => 228,
                _ => return Ok(Value::Null),
            };
            ("Input.dispatchKeyEvent", json!({"type":ev["type"], "key":key, "code":key, "windowsVirtualKeyCode":vk, "nativeVirtualKeyCode":vk}))
        }
        "mouseMove" => ("Input.dispatchMouseEvent", json!({ "type": "mouseMoved", "x": x, "y": y })),
        "mouseDown" => ("Input.dispatchMouseEvent", json!({ "type": "mousePressed", "x": x, "y": y, "button": ev["button"].as_str().unwrap_or("left"), "buttons": 1, "clickCount": ev["clickCount"].as_i64().unwrap_or(1) })),
        "mouseUp" => ("Input.dispatchMouseEvent", json!({ "type": "mouseReleased", "x": x, "y": y, "button": ev["button"].as_str().unwrap_or("left"), "clickCount": ev["clickCount"].as_i64().unwrap_or(1) })),
        // Electron's wheel delta is the other way round (negative scrolls down).
        "mouseWheel" => ("Input.dispatchMouseEvent", json!({ "type": "mouseWheel", "x": x, "y": y, "deltaX": -crate::util::num(&ev["deltaX"]), "deltaY": -crate::util::num(&ev["deltaY"]) })),
        _ => return Ok(Value::Null),
    };
    cdp_call(app, id, method, params.to_string()).await
}

pub async fn insert_text(app: &AppHandle, id: u32, text: String) -> Result<Value, String> {
    cdp_call(app, id, "Input.insertText", json!({ "text": text }).to_string()).await
}

async fn cdp_call(app: &AppHandle, id: u32, method: &'static str, params: String) -> Result<Value, String> {
    let (tx, rx) = oneshot::channel::<String>();
    let tx = SendBox(Some(tx));
    on_ui(app, move || {
        when_ready(id, move |_, core| unsafe {
            let mut tx = tx;
            cdp(core, method, &params, move |r| {
                if let Some(t) = tx.0.take() {
                    let _ = t.send(r);
                }
            });
        });
    })
    .await?;
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), rx).await;
    Ok(Value::Null)
}

/// focus(): keyboard focus into the page; blur(): back to the launcher.
pub async fn focus(app: &AppHandle, id: u32, on: bool) -> Result<Value, String> {
    if on {
        on_ui(app, move || {
            when_ready(id, |c, _| unsafe {
                let _ = c.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            });
        })
        .await?;
    } else if let Some(w) = app.get_webview_window("main") {
        let _ = w.with_webview(|w| unsafe {
            let _ = w.controller().MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
        });
    }
    Ok(Value::Null)
}

/// A picture of the page as it is now (JPEG data URL): shown in its place
/// while something of the launcher's is drawn over it.
pub async fn snapshot(app: &AppHandle, id: u32) -> Result<Value, String> {
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    let (tx, rx) = oneshot::channel::<Option<Vec<u8>>>();
    let tx = SendBox(Some(tx));
    on_ui(app, move || {
        let mut tx = tx;
        let ok = with_guest(id, |g| g.core.clone()).flatten();
        let Some(core) = ok else {
            if let Some(t) = tx.0.take() {
                let _ = t.send(None);
            }
            return;
        };
        unsafe {
            let Ok(stream) = CreateStreamOnHGlobal(Default::default(), true) else {
                if let Some(t) = tx.0.take() {
                    let _ = t.send(None);
                }
                return;
            };
            let s2 = stream.clone();
            let handler = CapturePreviewCompletedHandler::create(Box::new(move |err| {
                let bytes = if err.is_ok() { read_stream(&s2) } else { None };
                if let Some(t) = tx.0.take() {
                    let _ = t.send(bytes);
                }
                Ok(())
            }));
            let _ = core.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG, &stream, &handler);
        }
    })
    .await?;
    let bytes = tokio::time::timeout(std::time::Duration::from_secs(2), rx).await.ok().and_then(|r| r.ok()).flatten();
    Ok(bytes.map(|b| json!(format!("data:image/jpeg;base64,{}", crate::util::base64(&b)))).unwrap_or(Value::Null))
}

unsafe fn read_stream(stream: &windows::Win32::System::Com::IStream) -> Option<Vec<u8>> {
    use windows::Win32::System::Com::{STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};
    let mut st = STATSTG::default();
    stream.Stat(&mut st, STATFLAG_NONAME).ok()?;
    let len = st.cbSize as usize;
    stream.Seek(0, STREAM_SEEK_SET, None).ok()?;
    let mut buf = vec![0u8; len];
    let mut read = 0u32;
    let _ = stream.Read(buf.as_mut_ptr() as *mut _, len as u32, Some(&mut read));
    buf.truncate(read as usize);
    Some(buf)
}

/// What the renderer's <webview> asks for (channel "web:*").
pub async fn dispatch(app: &AppHandle, op: &str, a: Value) -> Result<Value, String> {
    let id = a["id"].as_u64().unwrap_or(0) as u32;
    match op {
        "create" => create(app, a).await,
        "bounds" => bounds(app, a).await,
        "destroy" => destroy(app, id).await,
        "navigate" => navigate(app, id, a["url"].as_str().unwrap_or("").to_string()).await,
        "reload" => reload(app, id).await,
        "back" => history_nav(app, id, false).await,
        "forward" => history_nav(app, id, true).await,
        "exec" => exec(app, id, a["code"].as_str().unwrap_or("").to_string()).await,
        "zoom" => zoom(app, id, crate::util::num(&a["factor"])).await,
        "input" => input(app, id, a["ev"].clone(), crate::util::num(&a["zoom"])).await,
        "insertText" => insert_text(app, id, a["text"].as_str().unwrap_or("").to_string()).await,
        "focus" => focus(app, id, a["on"] != false).await,
        "snapshot" => snapshot(app, id).await,
        _ => Err(format!("Unknown web request {op}")),
    }
}

#[allow(dead_code)]
fn _unused() -> LRESULT {
    LRESULT(0)
}

#[cfg(test)]
mod tests {
    use super::kind_of;

    #[test]
    fn steam_store_requires_scoped_profiles_and_account_urls() {
        let kind = kind_of("persist:steamstore-p1-76561198000000000").unwrap();
        assert!(kind.start.is_match("https://store.steampowered.com/account/preferences"));
        assert!(!kind.start.is_match("https://store.steampowered.com.example/account/"));
        assert!(kind_of("persist:steamstore-p2-none").is_some());
        for key in ["persist:steamstore", "persist:steamstore-p1", "persist:steamstore-../-1", "persist:steamstore-P1-1"] {
            assert!(kind_of(key).is_none());
        }
    }
}
