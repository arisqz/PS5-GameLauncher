//! Windows Xbox Mode integration. Listen for mode transitions without
//! polling, launching Xbox, changing the Windows Home app or switching modes.
use crate::{games, launcher, overlay, setting, util, APP};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

type Query = unsafe extern "system" fn() -> i32;
type Callback = unsafe extern "system" fn(*mut std::ffi::c_void);
type Register = unsafe extern "system" fn(Callback, *mut std::ffi::c_void, *mut isize) -> i32;
type Unregister = unsafe extern "system" fn(isize);

struct GamingApi {
    supported: Query,
    active: Query,
    register: Register,
    unregister: Unregister,
}

// Older Windows builds must still load the EXE. Only import the API set
// after Windows confirms the contract, and keep it loaded for callbacks.
fn api() -> Option<&'static GamingApi> {
    static API: OnceLock<Option<GamingApi>> = OnceLock::new();
    API.get_or_init(|| unsafe {
        #[link(name = "kernel32")]
        extern "system" {
            fn LoadLibraryExW(name: *const u16, file: isize, flags: u32) -> isize;
            fn GetProcAddress(module: isize, name: *const u8) -> *const ();
        }
        let load = |name: &str| LoadLibraryExW(crate::winapi::wide(name).as_ptr(), 0, 0x800); // SYSTEM32
        let base = load("kernelbase.dll");
        if base == 0 {
            return None;
        }
        let check = GetProcAddress(base, c"IsApiSetImplemented".as_ptr().cast());
        if check.is_null() {
            return None;
        }
        let implemented =
            std::mem::transmute::<*const (), unsafe extern "system" fn(*const u8) -> i32>(check);
        if implemented(c"api-ms-win-gaming-experience-l1-1-0".as_ptr().cast()) == 0 {
            return None;
        }
        let module = load("api-ms-win-gaming-experience-l1-1-0.dll");
        if module == 0 {
            return None;
        }
        macro_rules! function {
            ($name:literal, $kind:ty) => {{
                let ptr = GetProcAddress(module, concat!($name, "\0").as_ptr());
                if ptr.is_null() {
                    return None;
                }
                std::mem::transmute::<*const (), $kind>(ptr)
            }};
        }
        Some(GamingApi {
            supported: function!("IsGamingFullScreenExperienceSupported", Query),
            active: function!("IsGamingFullScreenExperienceActive", Query),
            register: function!(
                "RegisterGamingFullScreenExperienceChangeNotification",
                Register
            ),
            unregister: function!(
                "UnregisterGamingFullScreenExperienceChangeNotification",
                Unregister
            ),
        })
    })
    .as_ref()
}

static REGISTRATION: Mutex<isize> = Mutex::new(0);
static LISTENING: AtomicBool = AtomicBool::new(false);
static MANUAL: AtomicBool = AtomicBool::new(false);
static START_THREAD: OnceLock<std::thread::Thread> = OnceLock::new();
static MODE_START: AtomicBool = AtomicBool::new(false);
static RESTORE_WINDOWED: AtomicBool = AtomicBool::new(false);

fn active() -> bool {
    api().is_some_and(|a| unsafe { (a.active)() != 0 })
}

pub fn status() -> Value {
    json!({
        "supported": api().is_some_and(|a| unsafe { (a.supported)() != 0 }),
        "active": active(),
        "listening": LISTENING.load(Ordering::Acquire),
    })
}

pub fn listen(enable: bool) -> Result<(), String> {
    let mut slot = REGISTRATION.lock().unwrap();
    if !enable {
        LISTENING.store(false, Ordering::Release);
        if *slot != 0 {
            if let Some(api) = api() {
                unsafe { (api.unregister)(*slot) };
            }
            *slot = 0;
        }
        return Ok(());
    }
    if *slot != 0 {
        return Ok(());
    }
    let missing = "Xbox Mode is unavailable on this version of Windows.";
    let Some(api) = api() else {
        return Err(missing.into());
    };
    let mut handle = 0;
    unsafe {
        if (api.supported)() == 0 {
            return Err(missing.into());
        }
        let hr = (api.register)(changed, std::ptr::null_mut(), &mut handle);
        if hr < 0 || handle == 0 {
            return Err(format!(
                "Windows couldn’t register Xbox Mode notifications (0x{hr:08X})."
            ));
        }
    }
    *slot = handle;
    LISTENING.store(true, Ordering::Release);
    Ok(())
}

unsafe extern "system" fn changed(_: *mut std::ffi::c_void) {
    if !LISTENING.load(Ordering::Acquire) {
        return;
    }
    if let Some(app) = APP.get() {
        refresh_window(app);
    } else if let Some(thread) = START_THREAD.get() {
        thread.unpark();
    }
}

pub fn manual_start() {
    MANUAL.store(true, Ordering::Release);
    if let Some(thread) = START_THREAD.get() {
        thread.unpark();
    }
}

pub fn started_in_mode() -> bool {
    MODE_START.load(Ordering::Acquire)
}

// The single-instance lock already exists. On a regular desktop sign-in,
// wait here with no Tauri runtime, helper, library, controllers or WebView.
// A double-click wakes this very process through the usual second-start event.
pub fn wait_at_login() -> bool {
    let _ = START_THREAD.set(std::thread::current());
    if let Err(e) = listen(true) {
        eprintln!("[xbox-mode] {e}");
        return MANUAL.load(Ordering::Acquire);
    }
    loop {
        if MANUAL.load(Ordering::Acquire) {
            return true;
        }
        if active() {
            MODE_START.store(true, Ordering::Release);
            return true;
        }
        std::thread::park();
    }
}

pub fn initial_fullscreen(desktop: bool, enabled: bool) -> bool {
    let force = enabled && active();
    RESTORE_WINDOWED.store(force && !desktop, Ordering::Release);
    desktop || force
}

pub fn refresh_window(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(win) = handle.get_webview_window("main") else {
            return;
        };
        let entering = LISTENING.load(Ordering::Acquire) && active();
        let running = launcher(&handle)
            .monitor
            .list()
            .as_array()
            .is_some_and(|games| !games.is_empty());
        if entering {
            if running || overlay::visible(&handle) || std::env::args().any(|a| a == "--windowed") {
                return;
            }
            if !games::is_fullscreen(&handle) && win.set_fullscreen(true).is_ok() {
                RESTORE_WINDOWED.store(true, Ordering::Release);
            }
            crate::winapi::restore_and_show(games::hwnd_of(&win));
            let _ = win.set_focus();
        } else if RESTORE_WINDOWED.swap(false, Ordering::AcqRel)
            && setting(&handle, "fullscreen") != true
        {
            let _ = win.set_fullscreen(false);
        } else {
            return;
        }
        util::send(&handle, "window:state", games::window_state(&handle));
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_registration_round_trip() {
        let status = status();
        println!("Xbox Mode {status}");
        if status["supported"] == true {
            listen(true).unwrap();
            let first = *REGISTRATION.lock().unwrap();
            // Exercise the real second-start event without running the UI.
            if !active() {
                let dir =
                    std::env::temp_dir().join(format!("psgl-xbox-test-{}", std::process::id()));
                assert!(crate::winapi::single_instance(&dir, crate::bring_forward));
                let (tx, rx) = std::sync::mpsc::channel();
                let waiter = std::thread::spawn(move || tx.send(wait_at_login()).unwrap());
                let timeout = std::time::Duration::from_secs(3);
                assert!(rx
                    .recv_timeout(std::time::Duration::from_millis(100))
                    .is_err());
                assert!(!crate::winapi::single_instance(&dir, crate::bring_forward));
                assert!(rx
                    .recv_timeout(timeout)
                    .expect("desktop launch did not wake the listener"));
                waiter.join().unwrap();
                assert!(!started_in_mode());
            }
            assert_ne!(first, 0);
            listen(true).unwrap();
            assert_eq!(first, *REGISTRATION.lock().unwrap());
        } else {
            assert!(listen(true).is_err());
        }
        listen(false).unwrap();
        listen(false).unwrap();
        assert_eq!(*REGISTRATION.lock().unwrap(), 0);
        assert!(!LISTENING.load(Ordering::Acquire));
    }
}
