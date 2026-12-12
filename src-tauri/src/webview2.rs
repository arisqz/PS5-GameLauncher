//! WebView2 settings that make a page behave like the Electron windows did,
//! and the memory switch used while a game is in front.

use tauri::{Runtime, WebviewWindow};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Settings3, ICoreWebView2Settings5, ICoreWebView2Settings6, ICoreWebView2Settings9, ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
};
use windows::core::Interface;

/// Electron windows have no browser shortcuts (print, find, reload, zoom…),
/// no status bar, no pinch zoom or swipe navigation, and no context menu.
/// `app_region`: CSS -webkit-app-region (the windowed title strip) drags the window.
pub fn tune<R: Runtime>(win: &WebviewWindow<R>, app_region: bool) {
    let _ = win.with_webview(move |w| unsafe { apply(&w.controller(), app_region) });
}

/// Restoring a native window doesn't always give keyboard focus to its page.
pub fn focus_page(win: &WebviewWindow) {
    let hwnd = crate::games::hwnd_of(win);
    let _ = win.with_webview(move |w| unsafe {
        if hwnd != 0 && crate::winapi::foreground_hwnd() == hwnd {
            let _ = w.controller().MoveFocus(webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
        }
    });
}

unsafe fn apply(controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller, app_region: bool) {
    let Ok(core) = controller.CoreWebView2() else { return };
    let Ok(settings) = core.Settings() else { return };
    let _ = settings.SetIsStatusBarEnabled(false);
    let _ = settings.SetAreDefaultContextMenusEnabled(cfg!(debug_assertions));
    let _ = settings.SetIsZoomControlEnabled(false);
    if let Ok(s3) = settings.cast::<ICoreWebView2Settings3>() {
        let _ = s3.SetAreBrowserAcceleratorKeysEnabled(cfg!(debug_assertions));
    }
    if let Ok(s5) = settings.cast::<ICoreWebView2Settings5>() {
        let _ = s5.SetIsPinchZoomEnabled(false);
    }
    if let Ok(s6) = settings.cast::<ICoreWebView2Settings6>() {
        let _ = s6.SetIsSwipeNavigationEnabled(false);
    }
    if app_region {
        if let Ok(s9) = settings.cast::<ICoreWebView2Settings9>() {
            let _ = s9.SetIsNonClientRegionSupportEnabled(true);
        }
    }
}

/// While a game is in front and nothing of the launcher shows, Chromium is
/// asked to give back as much memory as it can (caches, decoded pictures,
/// GPU tiles); it comes back the moment the launcher is needed.
pub fn memory_low<R: Runtime>(win: &WebviewWindow<R>, low: bool) {
    let _ = win.with_webview(move |w| unsafe {
        if let Ok(core) = w.controller().CoreWebView2() {
            if let Ok(c19) = core.cast::<ICoreWebView2_19>() {
                let _ = c19.SetMemoryUsageTargetLevel(if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL });
            }
        }
    });
}

/// A hidden page (IsVisible false) is frozen: no timers or scripts run and
/// WebView2 lets go of what memory it can. Showing it again resumes it.
pub fn suspend<R: Runtime>(win: &WebviewWindow<R>) {
    let _ = win.with_webview(move |w| unsafe {
        if let Ok(core) = w.controller().CoreWebView2() {
            if let Ok(c3) = core.cast::<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3>() {
                let done = webview2_com::TrySuspendCompletedHandler::create(Box::new(|_, _| Ok(())));
                let _ = c3.TrySuspend(&done);
            }
        }
    });
}


/// Folders WebView2 serves itself under a host name (protocol::FOLDERS):
/// the browser process reads them from disk, with nothing passing through
/// the launcher's main thread. Any page in the window may read them (CORS
/// allowed, for the picture worker's fetch).
///
/// A page only gets the mappings that were there before it started loading
/// (WebView2: "resource loaders for the current page might have already been
/// created"). A window made with its page loading straight away got them or
/// not depending on timing: some starts had no game art and no sound pack
/// for the whole session. So a new window starts on about:blank (Tauri then
/// loads nothing) and `then_load` is its page, loaded once the folders are mapped.
pub fn map_folders<R: Runtime>(win: &WebviewWindow<R>, folders: Vec<(&'static str, std::path::PathBuf)>, then_load: Option<tauri::Url>) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2_3, COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_ALLOW};
    let fallback = win.clone();
    let page = then_load.clone();
    let done = win.with_webview(move |w| unsafe {
        let core = w.controller().CoreWebView2().ok();
        if let Some(c3) = core.as_ref().and_then(|c| c.cast::<ICoreWebView2_3>().ok()) {
            for (host, path) in &folders {
                let host = windows::core::HSTRING::from(*host);
                let _ = c3.ClearVirtualHostNameToFolderMapping(&host);
                if let Err(e) = c3.SetVirtualHostNameToFolderMapping(&host, &windows::core::HSTRING::from(path.as_os_str()), COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_ALLOW) {
                    eprintln!("folder mapping {host} -> {}: {e}", path.display());
                }
            }
        }
        if let Some(url) = then_load {
            let loaded = core.is_some_and(|c| c.Navigate(&windows::core::HSTRING::from(url.as_str())).is_ok());
            if !loaded {
                // Through Tauri instead (from another thread: this runs inside its message handling).
                std::thread::spawn(move || {
                    let _ = fallback.navigate(url);
                });
            }
        }
    });
    if done.is_err() {
        if let Some(url) = page {
            let _ = win.navigate(url);
        }
    }
}
