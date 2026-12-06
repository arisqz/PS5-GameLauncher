//! "Start with Windows" (Settings › System › Startup): the per-user Run key,
//! like Electron's app.setLoginItemSettings. Windows starts the launcher with
//! --autostart, so the page can tell that start from a double-click (the PS5's
//! cold boot plays only then: Settings › System › Startup).

use winreg::{enums::HKEY_CURRENT_USER, RegKey};

const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const NAME: &str = "PS5 Game Launcher";
const FLAG: &str = "--autostart";

/// Started by Windows at sign-in (the Run key's entry), not by hand.
pub fn launched_by_windows() -> bool {
    std::env::args().any(|a| a == FLAG)
}

/// A copy with its own data folder (--user-data-dir: scripts/simulate.ps1,
/// test copies) leaves the Run key alone: it belongs to the real launcher,
/// and the copy's exe or toggle would replace or remove its entry.
fn test_copy() -> bool {
    crate::data::arg_data_dir().is_some()
}

/// An entry written before the flag existed gets it (release builds: a debug
/// build mustn't put itself in the Run key).
pub fn refresh() {
    if cfg!(debug_assertions) || test_copy() {
        return;
    }
    let Ok(run) = RegKey::predef(HKEY_CURRENT_USER).open_subkey(RUN) else { return };
    match run.get_value::<String, _>(NAME) {
        Ok(v) if !v.contains(FLAG) => {
            if let Err(e) = set(true) {
                eprintln!("[startup] {e}");
            }
        }
        _ => {}
    }
}

pub fn set(enabled: bool) -> Result<(), String> {
    if test_copy() {
        return Ok(());
    }
    let (run, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(RUN).map_err(|e| e.to_string())?;
    // Release builds: an entry the Electron version left behind (other name,
    // same program) would start the old launcher too.
    if !cfg!(debug_assertions) {
        for (name, value) in run.enum_values().flatten() {
            if name != NAME && value.to_string().to_lowercase().contains("ps5 game launcher.exe") {
                let _ = run.delete_value(&name);
            }
        }
    }
    if enabled {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        run.set_value(NAME, &format!("\"{}\" {FLAG}", exe.display())).map_err(|e| e.to_string())
    } else {
        match run.delete_value(NAME) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        }
    }
}
