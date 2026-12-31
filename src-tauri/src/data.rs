//! Where the launcher keeps its files.
//!
//! Release builds use the same folder as the Electron version
//! (%APPDATA%\PS5 Game Launcher), so switching over keeps the library,
//! settings and artwork. Debug builds use their own folder and fill it once
//! with a copy of the Electron data, so development never touches the real
//! files.

#[cfg(windows)]
use std::{fs, path::Path};
use std::path::PathBuf;

#[cfg(windows)]
fn appdata() -> PathBuf {
    PathBuf::from(std::env::var_os("APPDATA").unwrap_or_default())
}

/// --user-data-dir=<folder> (as with Electron): a separate instance for testing.
pub fn arg_data_dir() -> Option<PathBuf> {
    std::env::args().find_map(|a| a.strip_prefix("--user-data-dir=").map(PathBuf::from))
}

/// Where WebView2 keeps its own files (cache, local storage).
#[cfg(windows)]
pub fn webview_dir() -> PathBuf {
    match arg_data_dir() {
        Some(d) => d.join("WebView2"),
        None => PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap_or_default()).join("PS5 Game Launcher").join("WebView2"),
    }
}

#[cfg(windows)]
pub fn data_dir() -> PathBuf {
    if let Some(d) = arg_data_dir() {
        return d;
    }
    if cfg!(debug_assertions) {
        appdata().join("PS5 Game Launcher (Tauri dev)")
    } else {
        appdata().join("PS5 Game Launcher")
    }
}

#[cfg(target_os = "linux")]
pub fn data_dir() -> PathBuf {
    if let Some(dir) = arg_data_dir().filter(|d| !d.as_os_str().is_empty()) {
        return std::path::absolute(&dir).expect("Invalid launcher data directory");
    }
    if std::env::args().any(|a| a == "--portable") {
        return crate::linux::executable().with_file_name("data");
    }
    let base = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).filter(|p| p.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from).filter(|p| p.is_absolute()).map(|p| p.join(".local/share")))
        .expect("Set HOME, XDG_DATA_HOME or --user-data-dir");
    base.join(if cfg!(debug_assertions) { "ps5-game-launcher-dev" } else { "ps5-game-launcher" })
}

pub struct Dirs {
    pub data: PathBuf,
    pub art: PathBuf,
    pub avatars: PathBuf,
    pub sounds: PathBuf,
}

impl Dirs {
    pub fn new(data: PathBuf) -> Self {
        Self {
            art: data.join("artwork"),
            avatars: data.join("avatars"),
            sounds: data.join("soundpacks"),
            data,
        }
    }
}

/// Debug builds only: copy the Electron version's data the first time.
#[cfg(windows)]
pub fn import_electron_data(dir: &Path) {
    if !cfg!(debug_assertions) || dir.exists() {
        return;
    }
    let src = appdata().join("PS5 Game Launcher");
    let _ = fs::create_dir_all(dir);
    if !src.exists() {
        return;
    }
    for f in ["settings.json", "library.json", "discord.json"] {
        let _ = fs::copy(src.join(f), dir.join(f));
    }
    for d in ["artwork", "avatars", "soundpacks"] {
        copy_dir(&src.join(d), &dir.join(d));
    }
}

#[cfg(windows)]
fn copy_dir(from: &Path, to: &Path) {
    let Ok(entries) = fs::read_dir(from) else { return };
    let _ = fs::create_dir_all(to);
    for e in entries.flatten() {
        let p = e.path();
        if p.is_dir() {
            copy_dir(&p, &to.join(e.file_name()));
        } else {
            let _ = fs::copy(&p, to.join(e.file_name()));
        }
    }
}

/// Copy a file, or a folder with everything in it.
#[cfg(windows)]
pub fn copy_dir_or_file(from: &Path, to: &Path) {
    if from.is_dir() {
        copy_dir(from, to);
    } else {
        let _ = fs::copy(from, to);
    }
}
