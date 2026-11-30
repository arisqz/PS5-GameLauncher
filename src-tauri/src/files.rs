//! The launcher's own file browser (port of main/files.js, used by
//! renderer/js/ui/filebrowser.js) instead of Windows' file dialogs and
//! Explorer: folder listings, the places to start from (user folders and
//! drives) and file icons.

use crate::util::{dirname, extname, resolve};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::Path,
    sync::{LazyLock, Mutex},
    time::UNIX_EPOCH,
};

/// Windows' own bookkeeping in drive roots and user folders, never what someone is looking for.
const HIDDEN: [&str; 18] = [
    "$recycle.bin",
    "system volume information",
    "desktop.ini",
    "thumbs.db",
    "pagefile.sys",
    "hiberfil.sys",
    "swapfile.sys",
    "dumpstack.log",
    "dumpstack.log.tmp",
    "config.msi",
    "recovery",
    "documents and settings",
    "$windows.~bt",
    "$windows.~ws",
    "$winreagent",
    "msocache",
    "ntuser.dat",
    "ntuser.ini",
];
const MAX_ENTRIES: usize = 3000;

fn mtime_ms(m: &fs::Metadata) -> f64 {
    m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

/// localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }), near enough:
/// case-insensitive, runs of digits compared by value.
pub fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let (a, b): (Vec<char>, Vec<char>) = (a.to_lowercase().chars().collect(), b.to_lowercase().chars().collect());
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        if a[i].is_ascii_digit() && b[j].is_ascii_digit() {
            let si = i;
            while i < a.len() && a[i].is_ascii_digit() {
                i += 1;
            }
            let sj = j;
            while j < b.len() && b[j].is_ascii_digit() {
                j += 1;
            }
            let na: String = a[si..i].iter().collect::<String>().trim_start_matches('0').to_string();
            let nb: String = b[sj..j].iter().collect::<String>().trim_start_matches('0').to_string();
            let o = na.len().cmp(&nb.len()).then_with(|| na.cmp(&nb));
            if o != Ordering::Equal {
                return o;
            }
        } else {
            // Letters before punctuation is close to ICU's order; compare plainly otherwise.
            let (x, y) = (a[i], b[j]);
            if x != y {
                let rank = |c: char| if c.is_alphanumeric() { 1 } else { 0 };
                return rank(x).cmp(&rank(y)).then(x.cmp(&y));
            }
            i += 1;
            j += 1;
        }
    }
    (a.len() - i).cmp(&(b.len() - j))
}

/// A folder's contents: folders first, then files (only those with one of
/// `exts`, when given). Each with its size and change time.
pub fn list(dir: &str, opts: &Value) -> Result<Value, String> {
    let dir = resolve(dir);
    let rd = fs::read_dir(&dir).map_err(|e| {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            "This folder can’t be opened.".to_string()
        } else {
            "This folder isn’t there any more.".to_string()
        }
    })?;
    let want: Option<Vec<String>> = opts["exts"].as_array().filter(|a| !a.is_empty()).map(|a| a.iter().map(|e| format!(".{}", crate::util::js_str(e).trim_start_matches('.').to_lowercase())).collect());
    let files = opts["files"] != false;
    let mut picked: Vec<(String, bool)> = Vec::new();
    for e in rd.flatten() {
        let Ok(name) = e.file_name().into_string() else { continue };
        let lower = name.to_lowercase();
        if HIDDEN.contains(&lower.as_str()) || lower.starts_with("ntuser.dat") || lower.starts_with("~$") {
            continue;
        }
        let Ok(ft) = e.file_type() else { continue };
        let mut is_dir = ft.is_dir();
        if ft.is_symlink() {
            // Junctions and links: shown as what they point to, when that can be reached.
            match fs::metadata(e.path()) {
                Ok(m) => is_dir = m.is_dir(),
                Err(_) => continue,
            }
        } else if !is_dir && !ft.is_file() {
            continue;
        }
        if !is_dir && (!files || want.as_ref().is_some_and(|w| !w.contains(&extname(&lower)))) {
            continue;
        }
        picked.push((name, is_dir));
    }
    let truncated = picked.len() > MAX_ENTRIES;
    picked.truncate(MAX_ENTRIES);
    let mut entries: Vec<(String, bool, Value)> = picked
        .into_iter()
        .map(|(name, is_dir)| {
            let mut it = json!({ "name": name, "dir": is_dir });
            if let Ok(m) = fs::metadata(Path::new(&dir).join(&name)) {
                it["mtime"] = json!(mtime_ms(&m));
                if !is_dir {
                    it["size"] = json!(m.len());
                }
            }
            (name, is_dir, it)
        })
        .collect();
    entries.sort_by(|a, b| if a.1 == b.1 { natural_cmp(&a.0, &b.0) } else if a.1 { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater });
    let parent = dirname(&dir);
    Ok(json!({ "dir": dir, "parent": if parent == dir { Value::Null } else { json!(parent) }, "entries": entries.into_iter().map(|e| e.2).collect::<Vec<_>>(), "truncated": truncated }))
}

/// Where to start: the user's folders, then every drive.
pub fn places(drives: &Value) -> Value {
    use windows::Win32::UI::Shell::{FOLDERID_Desktop, FOLDERID_Documents, FOLDERID_Downloads, FOLDERID_Music, FOLDERID_Pictures, FOLDERID_Videos};
    let user = [
        (&FOLDERID_Desktop, "Desktop", "display"),
        (&FOLDERID_Downloads, "Downloads", "download"),
        (&FOLDERID_Documents, "Documents", "file"),
        (&FOLDERID_Pictures, "Pictures", "image"),
        (&FOLDERID_Videos, "Videos", "camera"),
        (&FOLDERID_Music, "Music", "music"),
    ];
    let mut out: Vec<Value> = user
        .iter()
        .filter_map(|(id, label, icon)| {
            let p = crate::winapi::known_folder(id)?;
            Path::new(&p).exists().then(|| json!({ "path": p, "label": label, "icon": icon, "kind": "folder" }))
        })
        .collect();
    for d in drives.as_array().into_iter().flatten() {
        let letter = crate::util::js_str(&d["letter"]);
        let label = d["label"].as_str().filter(|l| !l.is_empty()).map(|l| format!("{} ({letter})", l.trim())).unwrap_or(letter);
        out.push(json!({ "path": d["root"], "label": label, "icon": "storage", "kind": "drive", "free": d["free"], "total": d["total"] }));
    }
    Value::Array(out)
}

static ICONS: LazyLock<Mutex<HashMap<String, Option<String>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// A file's own icon (programs, shortcuts) as a data URL.
pub fn icon_of(file: &str) -> Option<String> {
    let key = file.to_lowercase();
    if let Some(v) = ICONS.lock().unwrap().get(&key) {
        return v.clone();
    }
    let url = crate::winapi::file_icon_png(Path::new(file)).map(|png| format!("data:image/png;base64,{}", crate::util::base64(&png)));
    let mut cache = ICONS.lock().unwrap();
    if cache.len() > 500 {
        cache.clear();
    }
    cache.insert(key, url.clone());
    url
}

/// A new folder inside `dir`.
pub fn mkdir(dir: &str, name: &str) -> Result<String, String> {
    let clean = name.trim();
    if clean.is_empty() || clean.contains(['<', '>', ':', '"', '/', '\\', '|', '?', '*']) || clean.chars().all(|c| c == '.') {
        return Err("That name can’t be used for a folder.".into());
    }
    let full = crate::util::join(&[&resolve(dir), clean]);
    fs::create_dir(&full).map_err(|e| e.to_string())?;
    Ok(full)
}

/// What a path is, if it is there.
pub fn kind(p: &str) -> Option<&'static str> {
    if p.is_empty() {
        return None;
    }
    fs::metadata(resolve(p)).ok().map(|m| if m.is_dir() { "dir" } else { "file" })
}

/// Total size of the files in a folder (and below).
pub fn dir_size(d: &Path) -> u64 {
    fs::read_dir(d).map(|rd| rd.flatten().map(|e| if e.file_type().is_ok_and(|t| t.is_dir()) { dir_size(&e.path()) } else { e.metadata().map(|m| m.len()).unwrap_or(0) }).sum()).unwrap_or(0)
}
