// SPDX-License-Identifier: AGPL-3.0-only
use super::discovery::{config, data, executable, flatpak, home};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub fn which_any(exe: &str) -> Option<&'static str> {
    let file = Path::new(exe).file_name()?.to_str()?.to_ascii_lowercase();
    let name = file.strip_suffix(".appimage").unwrap_or(&file);
    if ["update", "uninstall", "headless", "-cli", "-tool"]
        .iter()
        .any(|s| name.contains(s))
    {
        return None;
    }
    for (id, names) in [
        ("duckstation", &["duckstation"][..]),
        ("pcsx2", &["pcsx2", "pcsx2-qt"][..]),
        ("dolphin", &["dolphin-emu", "dolphinemu"][..]),
        ("rpcs3", &["rpcs3"][..]),
        ("shadps4", &["shadps4", "shadps4qtlauncher"][..]),
        ("vita3k", &["vita3k"][..]),
        ("cemu", &["cemu"][..]),
        ("azahar", &["azahar"][..]),
        (
            "switch",
            &["eden", "eden-emu", "yuzu", "torzu", "suyu", "citron", "sudachi", "ryujinx"][..],
        ),
        ("switch2", &["lichii"][..]),
    ] {
        if names.iter().any(|n| {
            name == *n || name.ends_with(&format!(".{n}")) || name.starts_with(&format!("{n}-")) || name.starts_with(&format!("{n}_"))
        }) {
            return Some(id);
        }
    }
    None
}

pub fn is_program(exe: &str) -> bool {
    Path::new(exe).is_absolute() && executable(Path::new(exe))
}

pub fn find_builds_sync() -> Vec<String> {
    let mut dirs: Vec<_> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
    dirs.extend([
        home().join("Applications"),
        home().join(".local/bin"),
        data().join("flatpak/exports/bin"),
        PathBuf::from("/var/lib/flatpak/exports/bin"),
    ]);
    let mut out = std::collections::BTreeSet::new();
    dirs.sort();
    dirs.dedup();
    for dir in dirs.into_iter().filter(|d| d.is_absolute()) {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            let exe = path.to_string_lossy();
            if which_any(&exe).is_some() && executable(&path) {
                out.insert(exe.into_owned());
            }
        }
    }
    out.into_iter().collect()
}

fn roots(exe: &str) -> Vec<PathBuf> {
    let path = Path::new(exe);
    if let Some(app) = path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| n.matches('.').count() >= 2 && !n.to_lowercase().ends_with(".appimage"))
    {
        let base = flatpak(app);
        if base.exists() || exe.contains("/flatpak/exports/bin/") {
            return vec![base.join("config"), base.join("data")];
        }
    }
    vec![config(), data()]
}
pub fn switch_dirs(exe: &str, names: &[&str]) -> Vec<String> {
    let mut dirs = vec![];
    for root in roots(exe) {
        for name in names {
            dirs.push(root.join(name).to_string_lossy().into_owned());
        }
    }
    dirs
}
pub fn ryujinx(exe: &str) -> Value {
    for root in roots(exe) {
        let dir = root.join("Ryujinx");
        let Some(config) = std::fs::read(dir.join("Config.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        else {
            continue;
        };
        let dirs: Vec<_> = config["game_dirs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|dir| json!({"path":dir,"deep":true}))
            .collect();
        return json!({"exe":exe,"name":"Ryujinx","userDir":dir,"gameDirs":dirs,"portable":false});
    }
    json!({"exe":exe,"name":"Ryujinx","gameDirs":[],"error":"Start Ryujinx and select a games folder first."})
}

pub fn user_dir(id: &str, exe: &str) -> Option<(String, bool)> {
    let names: &[&str] = match id {
        "duckstation" => &["duckstation", "DuckStation"],
        "pcsx2" => &["PCSX2", "pcsx2"],
        "rpcs3" => &["rpcs3"],
        "shadps4" => &["shadPS4", "shadps4", "shadPS4/user"],
        "dolphin" => &["dolphin-emu"],
        "cemu" => &["Cemu", "cemu"],
        "vita3k" => &["Vita3K/Vita3K", "Vita3K", "vita3k"],
        "azahar" => &["azahar", "Azahar"],
        _ => return None,
    };
    let base = Path::new(exe).parent()?;
    let mut candidates = vec![(base.join("user"), true), (base.to_owned(), true)];
    for root in roots(exe) {
        for name in names {
            candidates.push((root.join(name), false))
        }
    }
    let mut fallback = None;
    for (path, portable) in candidates {
        if !path.is_dir() {
            continue;
        }
        let dir = path.to_string_lossy().into_owned();
        if crate::emus::config_files(id)
            .iter()
            .any(|f| Path::new(&crate::emus::config_path(&dir, f)).is_file())
            || ["dev_hdd0", "ux0", "trophy"].iter().any(|n| path.join(n).is_dir())
        {
            return Some((dir, portable));
        }
        if !portable && fallback.is_none() {
            fallback = Some((dir, false))
        }
    }
    fallback
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_and_flatpak_names() {
        for (file, id) in [
            ("org.duckstation.DuckStation", "duckstation"),
            ("pcsx2-v2.0.AppImage", "pcsx2"),
            ("org.DolphinEmu.dolphin-emu", "dolphin"),
            ("net.rpcs3.RPCS3", "rpcs3"),
            ("Ryujinx", "switch"),
            ("io.github.azahar_emu.Azahar", "azahar"),
        ] {
            assert_eq!(which_any(file), Some(id));
        }
        assert_eq!(which_any("/usr/bin/dolphin"), None);
    }
}
