//! Windows' per-user graphics preference for this launcher (port of
//! main/gpu.js). Windows stays the source of truth, so a change in its
//! Settings app shows here too.
//!
//! The pages are drawn by WebView2's own GPU process, which Windows' setting
//! for this program doesn't reach, so the same choice also picks the graphics
//! adapter WebView2 uses (--use-adapter-luid, applied on the next start like
//! the Electron version's).

use serde_json::{json, Value};
use winreg::{enums::HKEY_CURRENT_USER, RegKey};

const KEY: &str = r"Software\Microsoft\DirectX\UserGpuPreferences";

fn exe() -> String {
    std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
}

fn selected(value: &str) -> i64 {
    let mut sel = 0;
    for part in value.split(';') {
        if let Some(n) = part.trim().strip_prefix("GpuPreference=") {
            if let Ok(v @ 0..=2) = n.parse::<i64>() {
                sel = v;
            }
        }
    }
    sel
}

/// The preference (0 Windows decides, 1 power saving, 2 high performance);
/// with `preference`, set it first.
pub fn gpu_preference(preference: Option<&Value>) -> Result<Value, String> {
    let name = exe();
    let err = || "Could not access the Windows GPU preference. Please try again or use Windows Graphics settings.".to_string();
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Some(p) = preference else {
        let value: String = hkcu.open_subkey(KEY).ok().and_then(|k| k.get_value(&name).ok()).unwrap_or_default();
        return Ok(json!({ "supported": true, "preference": selected(&value) }));
    };
    let p = match p.as_i64() {
        Some(v @ 0..=2) if p.as_f64() == Some(v as f64) => v,
        _ => return Err("Invalid GPU preference".into()),
    };
    let (key, _) = hkcu.create_subkey(KEY).map_err(|_| err())?;
    let value: String = key.get_value(&name).unwrap_or_default();
    // Preserve fields owned by Windows or other software in this same value.
    let mut parts: Vec<String> = value.split(';').map(str::trim).filter(|s| !s.is_empty() && !s.starts_with("GpuPreference=")).map(str::to_string).collect();
    if p != 0 {
        parts.push(format!("GpuPreference={p}"));
    }
    if parts.is_empty() {
        let _ = key.delete_value(&name);
    } else {
        key.set_value(&name, &format!("{};", parts.join(";"))).map_err(|_| err())?;
    }
    let value: String = key.get_value(&name).unwrap_or_default();
    Ok(json!({ "supported": true, "preference": selected(&value) }))
}

/// The browser switch for WebView2 that follows the preference ("" when Windows decides).
pub fn adapter_switch() -> String {
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory6, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE, DXGI_GPU_PREFERENCE_MINIMUM_POWER};
    let pref = gpu_preference(None).ok().and_then(|v| v["preference"].as_i64()).unwrap_or(0);
    if pref == 0 {
        return String::new();
    }
    unsafe {
        let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory6>() else { return String::new() };
        let order = if pref == 2 { DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE } else { DXGI_GPU_PREFERENCE_MINIMUM_POWER };
        let Ok(adapter) = factory.EnumAdapterByGpuPreference::<windows::Win32::Graphics::Dxgi::IDXGIAdapter1>(0, order) else { return String::new() };
        let Ok(desc) = adapter.GetDesc1() else { return String::new() };
        format!(" --use-adapter-luid={},{}", desc.AdapterLuid.HighPart, desc.AdapterLuid.LowPart)
    }
}
