// SPDX-License-Identifier: AGPL-3.0-only
//! Only the Guide shortcut, scoped to this OS user and Steam account.
use crate::{scanner, steamowned, vdf};
#[cfg(windows)]
use crate::winapi;
use regex::Regex;
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Write},
    path::Path,
    sync::Mutex,
};
#[cfg(windows)]
use winreg::{enums::*, RegKey};

#[cfg(windows)]
const BAR: &str = r"Software\Microsoft\GameBar";
#[cfg(windows)]
const NEXUS: &str = "UseNexusForGameBarEnabled";
const KEY: &str = "Controller_CheckGuideButton";
const ROOT: &str = "UserLocalConfigStore";
static LOCK: Mutex<()> = Mutex::new(());

#[cfg(windows)]
fn game_bar(disable: bool) -> Result<&'static str, String> {
    let user = RegKey::predef(HKEY_CURRENT_USER);
    if disable {
        let (key, _) = user
            .create_subkey(BAR)
            .map_err(|_| "Could not open Game Bar preferences.")?;
        key.set_value(NEXUS, &0u32)
            .map_err(|_| "Windows could not change the Game Bar shortcut.")?;
    }
    match user
        .open_subkey(BAR)
        .and_then(|k| k.get_value::<u32, _>(NEXUS))
    {
        Ok(0) => Ok("off"),
        Ok(1) => Ok("on"),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok("default"),
        _ => Ok("unknown"),
    }
}

// Change just one value. Never reserialize a VDF with unknown fields, duplicates or comments.
fn inspect(text: &str) -> Option<(&'static str, String)> {
    let parsed = vdf::parse(text);
    let obj = vdf::get_ci(&parsed, &[ROOT])?.as_object()?;
    if obj.is_empty() || !text.trim_end().ends_with('}') {
        return None;
    }
    let re =
        Regex::new(r#"(?im)^[ \t]*"Controller_CheckGuideButton"[ \t]+"([01])"[ \t]*\r?$"#).ok()?;
    let count = text
        .to_ascii_lowercase()
        .matches("\"controller_checkguidebutton\"")
        .count();
    let mut next = text.to_owned();
    let state = match vdf::str_ci(&parsed, &[ROOT, KEY]) {
        Some(val @ ("1" | "0")) if count == 1 => {
            let digit = re.captures(text)?.get(1)?;
            if digit.as_str() != val {
                return None;
            }
            next.replace_range(digit.range(), "0");
            if val == "1" {
                "on"
            } else {
                "off"
            }
        }
        None if count == 0 => {
            let line = if text.contains("\r\n") { "\r\n" } else { "\n" };
            next.insert_str(text.rfind('}')?, &format!("\t\"{KEY}\"\t\t\"0\"{line}"));
            "default"
        }
        _ => return None,
    };
    (vdf::str_ci(&vdf::parse(&next), &[ROOT, KEY]) == Some("0")).then_some((state, next))
}

fn private_file(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.write(true).create_new(true).open(path)
}

fn replace(path: &Path, original: &str, updated: &str) -> Result<(), String> {
    if path.is_symlink() || !path.is_file() {
        return Err("Change this Steam shortcut from Steam settings.".into());
    }
    let temp = path.with_extension("vdf.ps5gl.tmp");
    let mut file = private_file(&temp).map_err(|_| "Cannot prepare the Steam setting.")?;
    let result = (|| {
        file.write_all(updated.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| "Cannot save the Steam setting.")?;
        drop(file);
        if fs::read_to_string(path).ok().as_deref() != Some(original) || steam_running() {
            return Err(
                "Steam started or its settings changed. Exit Steam and check again.".into(),
            );
        }
        // Keep a single backup in the account's own folder, never in launcher data or logs.
        let bak = path.with_extension("vdf.ps5gl.bak");
        match private_file(&bak) {
            Ok(mut backup) => backup
                .write_all(original.as_bytes())
                .and_then(|_| backup.sync_all())
                .map_err(|_| "Cannot back up the Steam setting.")?,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists && bak.is_file() && !bak.is_symlink() => (),
            _ => return Err("Cannot create the Steam backup.".into()),
        }
        fs::rename(&temp, path)
            .map_err(|_| "Could not update Steam. Exit Steam and try again.".to_string())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[cfg(windows)]
fn steam_running() -> bool {
    winapi::processes()
        .iter()
        .any(|(_, _, name)| name.eq_ignore_ascii_case("steam.exe"))
}
#[cfg(target_os = "linux")]
fn steam_running() -> bool {
    ["steam","steamwebhelper"].iter().any(|name| crate::games::program_running(name))
}

pub fn check(disable: &str) -> Result<Value, String> {
    let _guard = LOCK.lock().map_err(|_| "Try again.")?;
    #[cfg(target_os = "linux")]
    let (bar, running, remappers) = ("absent", steam_running(), Vec::<String>::new());
    #[cfg(windows)]
    let bar = game_bar(disable == "gamebar")?;
    let mut state = "absent";
    #[cfg(windows)]
    let processes = winapi::processes();
    #[cfg(windows)]
    let running = processes
        .iter()
        .any(|(_, _, name)| name.eq_ignore_ascii_case("steam.exe"));
    // A running remapper is a hint only. Its active binding isn't public.
    #[cfg(windows)]
    let remappers: Vec<_> = [
        ("DS4Windows.exe", "DS4Windows"),
        ("reWASD.exe", "reWASD"),
        ("JoyToKey.exe", "JoyToKey"),
        ("DSX.exe", "DSX"),
    ]
    .into_iter()
    .filter(|(exe, _)| {
        processes
            .iter()
            .any(|(_, _, name)| name.eq_ignore_ascii_case(exe))
    })
    .map(|(_, label)| label)
    .collect();
    if let Some(dir) = scanner::find_steam_path() {
        state = "unknown";
        if let Some(account) = steamowned::steam_accounts(&dir).0 {
            let path = Path::new(&dir)
                .join("userdata")
                .join(account)
                .join("config/localconfig.vdf");
            if let Ok(text) = fs::read_to_string(&path) {
                if let Some((flag, next)) = inspect(&text) {
                    state = flag;
                    if disable == "steam" && flag != "off" {
                        if running {
                            return Err("Exit Steam completely, then try again.".into());
                        }
                        replace(&path, &text, &next)?;
                        state = "off";
                    }
                }
            }
        }
    }
    Ok(json!({"steam":state,"gamebar":bar,"running":running,"remappers":remappers}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "read-only check of the signed-in user's shortcut flags"]
    fn read_guide_flags() {
        let flags = check("").unwrap();
        println!("Steam {} / Game Bar {}", flags["steam"], flags["gamebar"]);
    }
    #[test]
    fn only_guide_changes() {
        let text = "\"UserLocalConfigStore\"\r\n{\r\n\t\"Controller_CheckGuideButton\"\t\t\"1\"\r\n\t\"Other\" \"1\"\r\n}\r\n";
        let (flag, next) = inspect(text).unwrap();
        assert_eq!(flag, "on");
        assert_eq!(next, text.replacen("\"1\"", "\"0\"", 1));
        assert_eq!(inspect(&next).unwrap().0, "off");
        assert!(inspect(&text.replace("Other", KEY)).is_none());
        assert!(inspect(&text.replace("\"1\"", "\"no\"")).is_none());
        assert!(inspect(text.trim_end_matches(['}', '\r', '\n'])).is_none());
        assert!(inspect(&text.replace("UserLocalConfigStore", "Other")).is_none());
        let (flag, next) = inspect(&text.replace(KEY, "Test")).unwrap();
        assert_eq!(flag, "default");
        assert_eq!(inspect(&next).unwrap().0, "off");
    }
}
