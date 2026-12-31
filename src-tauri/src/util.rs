//! Small helpers that keep the Rust side byte-for-byte compatible with what the
//! Electron version wrote (paths, ids, URL encoding, timestamps).

use serde::Serialize;
use serde_json::Value;
use sha1::{Digest, Sha1};
use std::path::Path;
use tauri::{AppHandle, Emitter, EventTarget};

/// Suppress console windows for background commands on Windows.
pub trait NoWindow {
    fn no_window(&mut self) -> &mut Self;
}

impl NoWindow for std::process::Command {
    fn no_window(&mut self) -> &mut Self {
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(self, 0x0800_0000);
        self
    }
}

impl NoWindow for tokio::process::Command {
    fn no_window(&mut self) -> &mut Self {
        #[cfg(windows)]
        self.creation_flags(0x0800_0000);
        self
    }
}

/// Events that only the launcher window gets (the rest also go to the overlay).
#[cfg(not(all(target_os = "linux", feature = "linux-electron")))]
const MAIN_ONLY: [&str; 5] = ["window:state", "notify", "scan:progress", "navigate", "discord:message"];

/// The counterpart of main.js `send(channel, payload)`.
pub fn send<S: Serialize>(app: &AppHandle, channel: &str, payload: S) {
    let v = serde_json::to_value(payload).unwrap_or(Value::Null);
    send_value(app, channel, v);
}

/// Like `send`, taking an owned `Value` without re-serializing or cloning it.
#[cfg(all(target_os = "linux", feature = "linux-electron"))]
pub fn send_value(_app: &AppHandle, channel: &str, mut v: Value) {
    web_urls(&mut v);
    crate::linux::electron::emit(channel, v);
}

#[cfg(not(all(target_os = "linux", feature = "linux-electron")))]
pub fn send_value(app: &AppHandle, channel: &str, mut v: Value) {
    web_urls(&mut v);
    let main_only = MAIN_ONLY.contains(&channel);
    #[cfg(windows)]
    if crate::debug::on() {
        crate::debug::emit(if main_only { "main" } else { "both" }, channel, &v);
    }
    if main_only {
        let _ = app.emit_to(EventTarget::webview_window("main"), channel, v);
    } else {
        let _ = app.emit_to(EventTarget::webview_window("main"), channel, v.clone());
        let _ = app.emit_to(EventTarget::webview_window("overlay"), channel, v);
    }
}

/// To one window only ("main" or "overlay"), like webContents.send.
pub fn send_to<S: Serialize>(app: &AppHandle, label: &str, channel: &str, payload: S) {
    let mut v = serde_json::to_value(payload).unwrap_or(Value::Null);
    web_urls(&mut v);
    #[cfg(all(target_os = "linux", feature = "linux-electron"))]
    if label == "main" { return crate::linux::electron::emit(channel, v); }
    #[cfg(windows)]
    if crate::debug::on() && channel != "debug:sample" {
        crate::debug::emit(label, channel, &v);
    }
    let _ = app.emit_to(EventTarget::webview_window(label), channel, v);
}

/// Write a file atomically via a sibling `.tmp` file + rename so crashes never
/// leave a truncated/corrupt file on disk.
pub fn atomic_write(path: &Path, data: impl AsRef<[u8]>) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = std::path::PathBuf::from(format!("{}.tmp", path.display()));
    std::fs::write(&tmp, data.as_ref()).map_err(|e| e.to_string())?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        // On Windows, rename over an existing file can occasionally fail if an
        // antivirus/indexer briefly holds a handle; retry once before failing.
        std::thread::sleep(std::time::Duration::from_millis(25));
        if std::fs::rename(&tmp, path).is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err(e.to_string());
        }
    }
    Ok(())
}

/// app://x/y -> the URL the page reaches it at (protocol::web_url) in
/// everything going to the page.
pub fn web_urls(v: &mut Value) {
    match v {
        Value::String(s) if s.starts_with("app://") => *s = crate::protocol::web_url(&s[6..]),
        Value::Array(a) => a.iter_mut().for_each(web_urls),
        Value::Object(m) => m.values_mut().for_each(web_urls),
        _ => {}
    }
}

/// And back for what the page sends (files keep Electron's app:// form).
pub fn app_urls(v: &mut Value) {
    match v {
        Value::String(s) => {
            if let Some(u) = crate::protocol::app_url(s) {
                *s = u;
            }
        }
        Value::Array(a) => a.iter_mut().for_each(app_urls),
        Value::Object(m) => m.values_mut().for_each(app_urls),
        _ => {}
    }
}

/// JavaScript truthiness of a JSON value.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// String(v) for the usual cases (null -> "null", numbers as JS prints them).
pub fn js_str(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0 => format!("{}", f as i64),
            _ => n.to_string(),
        },
        other => other.to_string(),
    }
}

/// Number(v) || 0
pub fn num(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => s.trim().parse::<f64>().unwrap_or(0.0),
        Value::Bool(true) => 1.0,
        _ => 0.0,
    }
}

/// Math.round
pub fn js_round(x: f64) -> i64 {
    (x + 0.5).floor() as i64
}

/// new Date().toISOString()
pub fn iso_now() -> String {
    iso(now_ms())
}

pub fn iso(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    // Civil from days (Howard Hinnant's algorithm).
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{millis:03}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Node's path.win32.normalize: "/" -> "\", no doubled separators, "." and
/// ".." resolved, drive / UNC prefix kept, a trailing separator kept.
#[cfg(windows)]
pub fn normalize(p: &str) -> String {
    if p.is_empty() {
        return ".".into();
    }
    let s = p.replace('/', "\\");
    let (prefix, rest) = if let Some(unc) = s.strip_prefix("\\\\") {
        // \\server\share
        let parts: Vec<&str> = unc.splitn(3, '\\').collect();
        if parts.len() >= 2 {
            (format!("\\\\{}\\{}\\", parts[0], parts[1]), parts.get(2).copied().unwrap_or("").to_string())
        } else {
            (String::new(), s.clone())
        }
    } else if s.len() >= 2 && s.as_bytes()[1] == b':' {
        let abs = s.as_bytes().get(2) == Some(&b'\\');
        (format!("{}{}", &s[..2], if abs { "\\" } else { "" }), s[2..].to_string())
    } else if let Some(rest) = s.strip_prefix('\\') {
        ("\\".to_string(), rest.to_string())
    } else {
        (String::new(), s.clone())
    };
    let absolute = prefix.ends_with('\\');
    let mut out: Vec<&str> = Vec::new();
    for seg in rest.split('\\') {
        match seg {
            "" | "." => {}
            ".." => {
                if out.last().is_some_and(|l| *l != "..") {
                    out.pop();
                } else if !absolute {
                    out.push("..");
                }
            }
            other => out.push(other),
        }
    }
    let mut res = prefix + &out.join("\\");
    if res.is_empty() {
        res = ".".into();
    } else if s.ends_with('\\') && !res.ends_with('\\') {
        res.push('\\');
    }
    res
}

/// POSIX paths are case sensitive. Backslashes are literal filename characters.
#[cfg(target_os = "linux")]
pub fn normalize(p: &str) -> String {
    let absolute = p.starts_with('/');
    let mut parts = Vec::new();
    for part in p.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|s| *s != "..") => { parts.pop(); }
            ".." if absolute => {}
            _ => parts.push(part),
        }
    }
    let mut path = if absolute { String::from("/") } else { String::new() };
    path.push_str(&parts.join("/"));
    if path.is_empty() { path.push('.'); }
    if p.ends_with('/') && !path.ends_with('/') { path.push('/'); }
    path
}

#[cfg(target_os = "linux")]
pub fn dirname(p: &str) -> String {
    match p.trim_end_matches('/').rsplit_once('/') {
        Some((parent, _)) => {
            let parent = parent.trim_end_matches('/');
            if parent.is_empty() { "/".into() } else { parent.into() }
        }
        None if p.starts_with('/') => "/".into(),
        None => ".".into(),
    }
}

#[cfg(target_os = "linux")]
pub fn basename(p: &str) -> String {
    p.trim_end_matches('/').rsplit('/').next().unwrap_or("").into()
}

/// Node's path.join.
pub fn join(parts: &[&str]) -> String {
    let joined: Vec<&str> = parts.iter().copied().filter(|p| !p.is_empty()).collect();
    normalize(&joined.join(std::path::MAIN_SEPARATOR_STR))
}

/// Node's path.resolve for an already absolute path (no trailing separator).
pub fn resolve(p: &str) -> String {
    let n = normalize(p);
    let root_len = if cfg!(windows) && n.len() >= 3 && n.as_bytes()[1] == b':' { 3 } else { 0 };
    if n.len() > root_len.max(1) {
        n.trim_end_matches(std::path::MAIN_SEPARATOR).to_string()
    } else {
        n
    }
}

/// A path that is only a root: "D:", "D:\", "\" or "\\server\share\".
#[cfg(windows)]
fn is_root(p: &str) -> bool {
    let b = p.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return b.len() == 2 || (b.len() == 3 && (b[2] == b'\\' || b[2] == b'/'));
    }
    if p == "\\" || p == "/" {
        return true;
    }
    if let Some(rest) = p.strip_prefix("\\\\").or_else(|| p.strip_prefix("//")) {
        let parts: Vec<&str> = rest.trim_end_matches(['\\', '/']).split(['\\', '/']).collect();
        return parts.len() == 2 && parts.iter().all(|x| !x.is_empty());
    }
    false
}

/// path.win32.dirname: a root is its own parent ("D:\" stays "D:\").
#[cfg(windows)]
pub fn dirname(p: &str) -> String {
    if is_root(p) {
        return p.to_string();
    }
    let n = p.trim_end_matches(['\\', '/']);
    match n.rfind(['\\', '/']) {
        Some(0) => "\\".into(),
        Some(i) if i == 2 && n.as_bytes()[1] == b':' => n[..3].to_string(),
        Some(i) => n[..i].to_string(),
        None => ".".into(),
    }
}

/// path.win32.basename: a root has no name ("D:\" gives "").
#[cfg(windows)]
pub fn basename(p: &str) -> String {
    if is_root(p) {
        return String::new();
    }
    let n = p.trim_end_matches(['\\', '/']);
    n.rsplit(['\\', '/']).next().unwrap_or("").to_string()
}

/// Lower-case extension with the dot (".lnk"), or "".
pub fn extname(p: &str) -> String {
    let b = basename(p);
    match b.rfind('.') {
        Some(i) if i > 0 => b[i..].to_lowercase(),
        _ => String::new(),
    }
}

/// basename without its extension (path.basename(file, path.extname(file))).
pub fn stem(p: &str) -> String {
    let b = basename(p);
    match b.rfind('.') {
        Some(i) if i > 0 => b[..i].to_string(),
        _ => b,
    }
}

pub fn exists(p: &str) -> bool {
    !p.is_empty() && Path::new(p).exists()
}

/// JavaScript's encodeURIComponent.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// scanner.js hashId: prefix + first 12 hex chars of sha1(lowercased string).
pub fn hash_id(prefix: &str, s: &str) -> String {
    let digest = Sha1::digest(s.to_lowercase().as_bytes());
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    format!("{prefix}-{}", &hex[..12])
}

/// scanner.js tidyName.
pub fn tidy_name(name: &str) -> String {
    let no_marks: String = name.chars().filter(|c| !matches!(c, '™' | '®' | '©')).collect();
    no_marks.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Extension with the dot, as written (path.extname).
pub fn extname_raw(p: &str) -> String {
    let b = basename(p);
    match b.rfind('.') {
        Some(i) if i > 0 => b[i..].to_string(),
        _ => String::new(),
    }
}

pub fn base64(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[cfg(test)]
mod tests {
    use super::{basename, dirname};

    #[cfg(target_os = "linux")]
    #[test]
    fn posix_paths() {
        use super::{normalize, resolve, join};
        assert_eq!(normalize("/../../a//b/.././"), "/a/");
        assert_eq!(normalize("../../a/.."), "../..");
        assert_eq!(join(&["/home", "User", "Game Files/"]), "/home/User/Game Files/");
        assert_eq!(resolve("/"), "/");
        assert_eq!(resolve("/games/"), "/games");
        assert_eq!(dirname("/"), "/");
        assert_eq!(dirname("/games/"), "/");
        assert_eq!(dirname("a//b"), "a");
        assert_eq!(basename("/"), "");
        assert_eq!(basename(r"/games/A\B"), r"A\B");
    }

    /// As Node's path.win32.dirname / basename.
    #[test]
    #[cfg(windows)]
    fn paths_like_node() {
        for (p, dir, base) in [
            (r"D:\Games\PC\Red Dead Redemption 2\RDR2.exe", r"D:\Games\PC\Red Dead Redemption 2", "RDR2.exe"),
            (r"D:\Games", r"D:\", "Games"),
            (r"D:\Games\", r"D:\", "Games"),
            (r"D:\", r"D:\", ""),
            ("D:", "D:", ""),
            (r"\\server\share\dir", r"\\server\share", "dir"),
            (r"\\server\share\", r"\\server\share\", ""),
            ("\\", "\\", ""),
            ("file.txt", ".", "file.txt"),
        ] {
            assert_eq!(dirname(p), dir, "dirname({p})");
            assert_eq!(basename(p), base, "basename({p})");
        }
    }
}
