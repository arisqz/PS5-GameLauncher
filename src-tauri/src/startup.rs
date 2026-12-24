//! "Start with Windows" (Settings › System › Startup): the per-user Run key,
//! like Electron's app.setLoginItemSettings. Windows starts the launcher with
//! --autostart, so the page can tell that start from a double-click (the PS5's
//! cold boot plays only then: Settings › System › Startup).

use winreg::{enums::HKEY_CURRENT_USER, RegKey};

const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const NAME: &str = "PS5 Game Launcher";
const FLAG: &str = "--autostart";
const XBOX_FLAG: &str = "--xbox-mode-start";

pub fn mode_only() -> bool {
    std::env::args().any(|a| a == XBOX_FLAG)
}

fn flag(settings: &serde_json::Value) -> Option<&'static str> {
    if settings["launchAtStartup"] == true {
        Some(FLAG)
    } else if settings["xboxModeStartup"] == true {
        Some(XBOX_FLAG)
    } else {
        None
    }
}

/// Started by Windows at sign-in (the Run key's entry), not by hand.
pub fn launched_by_windows() -> bool {
    crate::gaming::started_in_mode() || std::env::args().any(|a| a == FLAG)
}

/// A copy with its own data folder (--user-data-dir: scripts/simulate.ps1,
/// test copies) leaves the Run key alone: it belongs to the real launcher,
/// and the copy's exe or toggle would replace or remove its entry.
fn test_copy() -> bool {
    crate::data::arg_data_dir().is_some()
}

/// Upgrade the old unflagged startup entry. Repair a moved portable copy
/// only if the previous executable no longer exists.
pub fn refresh(settings: &serde_json::Value) {
    if cfg!(debug_assertions) || test_copy() || flag(settings).is_none() {
        return;
    }
    let Ok(run) = RegKey::predef(HKEY_CURRENT_USER).open_subkey(RUN) else {
        return;
    };
    let Ok(v) = run.get_value::<String, _>(NAME) else {
        return;
    };
    let old = v
        .strip_prefix('"')
        .and_then(|s| s.split_once('"'))
        .map(|(p, _)| p);
    if (!v.ends_with(FLAG) && !v.ends_with(XBOX_FLAG))
        || old.is_some_and(|p| !std::path::Path::new(p).is_file())
    {
        if let Err(e) = set(settings) {
            eprintln!("[startup] {e}");
        }
    }
}

pub fn set(settings: &serde_json::Value) -> Result<(), String> {
    if test_copy() {
        return Ok(());
    }
    let (run, _) = RegKey::predef(HKEY_CURRENT_USER)
        .create_subkey(RUN)
        .map_err(|e| e.to_string())?;
    // Only manage this app's own entry. Other startup commands may also
    // reference the launcher (for example a user's automation).
    if let Some(flag) = flag(settings) {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        run.set_value(NAME, &format!("\"{}\" {flag}", exe.display()))
            .map_err(|e| e.to_string())
    } else {
        match run.delete_value(NAME) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        }
    }
}

#[test]
fn desktop_and_xbox_mode_share_one_startup_entry() {
    use serde_json::json;
    assert_eq!(flag(&json!({})), None);
    assert_eq!(flag(&json!({"xboxModeStartup": true})), Some(XBOX_FLAG));
    assert_eq!(flag(&json!({"launchAtStartup": true})), Some(FLAG));
    assert_eq!(
        flag(&json!({"launchAtStartup": true, "xboxModeStartup": true})),
        Some(FLAG)
    );
}
