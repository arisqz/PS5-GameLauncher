//! Snapshot taken on the blocking pool only when exporting a report.
use super::*;
use windows::core::{Interface, GUID, PCWSTR};
use windows::Win32::Graphics::{Dxgi::*, Gdi::*};
use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use winreg::{enums::HKEY_LOCAL_MACHINE, RegKey};

pub(super) fn snapshot() -> Value {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    let build = std::env::current_exe()
        .and_then(std::fs::File::open)
        .and_then(|mut f| std::io::copy(&mut f, &mut hash))
        .ok()
        .map(|_| format!("{:x}", hash.finalize()));
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let read = |key: &str, name: &str| hklm.open_subkey(key).ok()?.get_value::<String, _>(name).ok();
    let os = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    let mut ram = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    let memory = unsafe { GlobalMemoryStatusEx(&mut ram) }.ok().map(|_| {
        json!({
            "totalMB": ram.ullTotalPhys >> 20, "availableMB": ram.ullAvailPhys >> 20
        })
    });
    json!({
        "windows": { "release": read(os, "DisplayVersion"), "build": read(os, "CurrentBuildNumber"),
            "revision": hklm.open_subkey(os).ok().and_then(|k| k.get_value::<u32, _>("UBR").ok()) },
        "cpu": read(r"HARDWARE\DESCRIPTION\System\CentralProcessor\0", "ProcessorNameString"),
        "ram": memory, "adapters": adapters(), "executableSha256":build,
    })
}

fn adapters() -> Vec<Value> {
    let mut list = Vec::new();
    unsafe {
        let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else {
            return list;
        };
        let usage = Gpu::open_counter(windows::core::w!("\\GPU Adapter Memory(*)\\Dedicated Usage"))
            .map(|g| g.values())
            .unwrap_or_default();
        for n in 0..16 {
            let Ok(a) = factory.EnumAdapters1(n) else { break };
            let Ok(d) = a.GetDesc1() else { continue };
            if d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
                continue;
            }
            let key = format!("luid_0x{:08x}_0x{:08x}_", d.AdapterLuid.HighPart, d.AdapterLuid.LowPart);
            let used = usage
                .iter()
                .find(|(k, _)| k.to_lowercase().starts_with(&key))
                .map(|(_, v)| (*v as u64) >> 20);
            // DXGI exposes the user-mode driver version for IID_IDXGIDevice.
            let driver = a
                .CheckInterfaceSupport(&GUID::from_u128(0x54ec77fa_1377_44e6_8c32_88fd5f44c84c))
                .ok()
                .map(|v| format!("{}.{}.{}.{}", (v >> 48) & 65535, (v >> 32) & 65535, (v >> 16) & 65535, v & 65535));
            let mut displays = Vec::new();
            for index in 0..32 {
                let Ok(out) = a.EnumOutputs(index) else { break };
                let Ok(desc) = out.GetDesc() else { continue };
                if !desc.AttachedToDesktop.as_bool() {
                    continue;
                }
                let rect = desc.DesktopCoordinates;
                let hdr = out
                    .cast::<IDXGIOutput6>()
                    .ok()
                    .and_then(|o| o.GetDesc1().ok())
                    .map(|o| o.ColorSpace == Common::DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020);
                let mut mode = DEVMODEW {
                    dmSize: std::mem::size_of::<DEVMODEW>() as u16,
                    ..Default::default()
                };
                let hz = EnumDisplaySettingsW(PCWSTR(desc.DeviceName.as_ptr()), ENUM_CURRENT_SETTINGS, &mut mode)
                    .as_bool()
                    .then_some(mode.dmDisplayFrequency);
                let mut x = 0;
                let mut y = 0;
                use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
                let scale = GetDpiForMonitor(desc.Monitor, MDT_EFFECTIVE_DPI, &mut x, &mut y)
                    .ok()
                    .map(|_| x * 100 / 96);
                displays.push(
                    json!({"x":rect.left,"y":rect.top,"width":rect.right-rect.left,"height":rect.bottom-rect.top,
                    "refreshHz":hz,"scalePercent":scale,"hdr":hdr}),
                );
            }
            list.push(
                json!({"model": String::from_utf16_lossy(&d.Description).trim_end_matches('\0'), "driver":driver,
                "vramMB": d.DedicatedVideoMemory >> 20, "dedicatedUsedMB":used, "displays":displays}),
            );
        }
    }
    list
}

#[test]
fn hardware_fields() {
    let v = snapshot();
    assert!(v["ram"]["totalMB"].as_u64().unwrap() > 0);
    assert!(v["windows"]["build"].is_string());
    assert!(v["cpu"].is_string());
    for a in v["adapters"].as_array().unwrap() {
        println!(
            "Driver available {}, VRAM available {}, active displays {}",
            a["driver"].is_string(),
            a["dedicatedUsedMB"].is_number(),
            a["displays"].as_array().unwrap().len()
        );
    }
}
