//! Move only a dedicated standalone install. Store games belong to their installers.
use super::*;
use std::io::{self, Read};
use std::os::windows::fs::MetadataExt;

pub fn moving(app: &AppHandle, id: &str) -> bool {
    st(app).moving.lock().unwrap().as_deref() == Some(id)
}

struct MoveGuard<'a>(&'a Storage);
impl Drop for MoveGuard<'_> {
    fn drop(&mut self) {
        *self.0.moving.lock().unwrap() = None;
        self.0.deleting.store(false, Ordering::SeqCst);
    }
}

fn plain(path: &Path) -> io::Result<fs::Metadata> {
    let m = fs::symlink_metadata(path)?;
    if m.file_attributes() & 0x400 != 0 {
        return Err(io::Error::other("Links and junctions cannot be moved."));
    }
    Ok(m)
}

fn check_path(path: &Path) -> io::Result<()> {
    for p in path.ancestors() {
        plain(p)?;
    }
    Ok(())
}

fn local_disk(path: &str) -> bool {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDriveTypeW(root: *const u16) -> u32;
    }
    let Some(root) = path.get(..3).filter(|s| s.ends_with(":\\")) else {
        return false;
    };
    let root: Vec<u16> = root.encode_utf16().chain([0]).collect();
    matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, 2 | 3)
}

fn destination(source: &Path, drive: &str) -> Result<PathBuf, String> {
    let local = |s: &str| matches!(s.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', b'\\']);
    let src = source.to_string_lossy();
    if !local(drive)
        || !src.get(..3).is_some_and(local)
        || source.parent().is_none()
        || src[..3].eq_ignore_ascii_case(drive)
        || source
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("Choose a different local drive.".into());
    }
    let name = source.file_name().ok_or("Missing game folder name.")?;
    Ok(Path::new(drive).join("Games").join(name))
}

fn relocated(game: &Value, src: &Path, dst: &Path) -> Result<Value, String> {
    if !matches!(game["source"].as_str(), Some("manual" | "folder"))
        || game["launch"]["type"] != "exe"
    {
        return Err("Only standalone PC games can be moved.".into());
    }
    if game["launch"]["args"]
        .as_str()
        .is_some_and(|s| s.to_lowercase().contains(&lower(&src.to_string_lossy())))
    {
        return Err(
            "Remove absolute paths from the launch arguments before moving this game.".into(),
        );
    }
    let mut next = game.clone();
    let rewrite = |field: &mut Value| -> bool {
        let Some(old) = field.as_str() else {
            return false;
        };
        let Ok(rest) = Path::new(old).strip_prefix(src) else {
            return false;
        };
        if rest
            .components()
            .any(|c| !matches!(c, std::path::Component::Normal(_)))
        {
            return false;
        }
        *field = if rest.as_os_str().is_empty() { json!(dst) } else { json!(dst.join(rest)) };
        true
    };
    if !rewrite(&mut next["exe"])
        || !rewrite(&mut next["launch"]["target"])
        || next["exe"] != next["launch"]["target"]
    {
        return Err("The executable is outside the installation folder.".into());
    }
    rewrite(&mut next["launch"]["cwd"]);
    next["installDir"] = json!(dst);
    let link = game["path"]
        .as_str()
        .is_some_and(|p| p.to_lowercase().ends_with(".lnk"));
    if !link {
        if !rewrite(&mut next["path"]) {
            return Err("The game path changed. Scan your library again.".into());
        }
        next["source"] = json!("manual");
        next["relocated"] = json!(true);
        next.as_object_mut().unwrap().remove("folder");
    }
    Ok(next)
}

// Remember exactly which files we copied. Never recursively delete an entire source
// tree. An addition or modification during the move leaves the original in place.
#[derive(PartialEq, Eq, Debug)]
struct Entry {
    relative: PathBuf,
    bytes: u64,
    modified: u64,
    dir: bool,
}

fn inventory(root: &Path) -> io::Result<Vec<Entry>> {
    check_path(root)?;
    let mut out = Vec::new();
    let mut dirs = vec![PathBuf::new()];
    while let Some(sub) = dirs.pop() {
        for entry in fs::read_dir(root.join(&sub))? {
            let entry = entry?;
            let relative = sub.join(entry.file_name());
            let m = plain(&entry.path())?;
            if m.is_dir() {
                dirs.push(relative.clone());
            }
            out.push(Entry {
                relative,
                bytes: m.len(),
                modified: m.last_write_time(),
                dir: m.is_dir(),
            });
        }
    }
    out.sort_by(|a, b| a.relative.cmp(&b.relative));
    Ok(out)
}

fn verify(src: &Path, dst: &Path, entries: &[Entry]) -> io::Result<()> {
    let mut left = vec![0; 1024 * 1024];
    let mut right = vec![0; left.len()];
    for entry in entries.iter().filter(|e| !e.dir) {
        let mut a = fs::File::open(src.join(&entry.relative))?;
        let mut b = fs::File::open(dst.join(&entry.relative))?;
        if a.metadata()?.len() != entry.bytes || b.metadata()?.len() != entry.bytes {
            return Err(io::Error::other("File size changed during the move."));
        }
        loop {
            let n = a.read(&mut left)?;
            if n == 0 {
                break;
            }
            b.read_exact(&mut right[..n])?;
            if left[..n] != right[..n] {
                return Err(io::Error::other("File verification failed."));
            }
        }
    }
    if inventory(src)? != entries {
        return Err(io::Error::other("Game files changed during the move."));
    }
    Ok(())
}

fn copy_verified(src: &Path, dst: &Path, entries: &[Entry]) -> io::Result<()> {
    fs::create_dir(dst)?;
    let result = (|| {
        for entry in entries {
            let path = dst.join(&entry.relative);
            if entry.dir {
                fs::create_dir(path)?;
            } else {
                let from = src.join(&entry.relative);
                plain(&from)?;
                fs::copy(from, path)?;
            }
        }
        verify(src, dst, entries)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(dst);
    }
    result
}

fn remove_original(root: &Path, entries: &[Entry]) -> io::Result<()> {
    if inventory(root)? != entries {
        return Err(io::Error::other("Original files changed."));
    }
    for entry in entries.iter().rev() {
        let p = root.join(&entry.relative);
        if entry.dir {
            fs::remove_dir(p)?;
        } else {
            check_path(&p)?;
            let m = plain(&p)?;
            if m.len() != entry.bytes || m.last_write_time() != entry.modified {
                return Err(io::Error::other("Original file changed."));
            }
            fs::remove_file(p)?;
        }
    }
    fs::remove_dir(root)
}

fn commit(app: &AppHandle, original: &Value, src: &Path, dst: &Path) -> Result<(), String> {
    let l = launcher(app);
    let mut lib = l.library.lock().unwrap();
    let games = lib.data["games"].as_array().ok_or("Library missing.")?;
    let i = games
        .iter()
        .position(|g| g["id"] == original["id"])
        .ok_or("Game no longer in library.")?;
    let current = games[i].clone();
    if ["path", "installDir", "exe", "launch", "source"]
        .iter()
        .any(|k| current[*k] != original[*k])
    {
        return Err("The game's launch settings changed during the move.".into());
    }
    let next = relocated(&current, src, dst)?;
    let link = original["path"]
        .as_str()
        .filter(|p| p.to_lowercase().ends_with(".lnk"))
        .map(Path::new);
    let mut backup = None;
    if let Some(path) = link {
        check_path(path).map_err(|e| e.to_string())?;
        let old = crate::winapi::read_shortcut(path).ok_or("Can't read the game's shortcut.")?;
        if contains(&src.to_string_lossy(), &path.to_string_lossy())
            || Some(old.target.as_str()) != current["exe"].as_str()
        {
            return Err("The shortcut is inside the game folder or its target changed.".into());
        }
        let bytes = fs::read(path).map_err(|e| e.to_string())?;
        let exe = next["exe"].as_str().ok_or("Missing game executable.")?;
        let cwd = next["launch"]["cwd"].as_str().unwrap_or("");
        if crate::winapi::retarget_shortcut(path, exe, cwd).is_err()
            || !crate::winapi::read_shortcut(path)
                .is_some_and(|s| s.target.eq_ignore_ascii_case(exe))
        {
            crate::util::atomic_write(path, bytes)?;
            return Err("Could not update the shortcut.".into());
        }
        backup = Some((path, bytes));
    }
    lib.data["games"][i] = next;
    if let Err(e) = lib.save() {
        lib.data["games"][i] = current;
        if let Some((path, bytes)) = backup {
            crate::util::atomic_write(path, bytes)?;
        }
        return Err(e);
    }
    library::bump_version(app);
    Ok(())
}

fn run(app: &AppHandle, id: &str, drive: &str, expected: &str) -> Result<Value, String> {
    let storage = st(app);
    if storage.deleting.swap(true, Ordering::SeqCst) {
        return Err("Another storage operation is in progress.".into());
    }
    let _guard = MoveGuard(storage);
    *storage.moving.lock().unwrap() = Some(id.to_string());
    let _scan = storage.relocation.blocking_lock();
    let games = library::games(app);
    let game = games
        .iter()
        .find(|g| g["id"] == id)
        .ok_or("Game not found.")?;
    let src = Path::new(expected);
    if !local_disk(expected) || !local_disk(drive) {
        return Err("Choose a local disk.".into());
    }
    for key in ["SystemRoot", "ProgramData", "LOCALAPPDATA", "APPDATA"] {
        if std::env::var(key).is_ok_and(|dir| contains(&dir, expected)) {
            return Err("Can't move a system or application data folder.".into());
        }
    }
    let dst = destination(src, drive)?;
    relocated(game, src, &dst)?;
    let mut protected = protected_paths(app);
    for root in ["ProgramFiles", "ProgramFiles(x86)"]
        .iter()
        .filter_map(|k| std::env::var(k).ok())
    {
        for name in [
            "Common Files",
            "WindowsApps",
            "Windows Defender",
            "Microsoft",
            "Windows NT",
        ] {
            protected.push(crate::util::join(&[&root, name]));
        }
    }
    protected.push(launcher(app).dirs.data.to_string_lossy().to_string());
    if let Ok(exe) = std::env::current_exe() {
        protected.push(exe.to_string_lossy().to_string());
    }
    let check = |list: &[Value]| -> Result<(), String> {
        if launcher(app).monitor.running_or_starting(id) {
            return Err("Close the game first.".into());
        }
        let at = locate(game, list, &protected).ok_or("Installation not found.")?;
        if !at.deletable
            || at.root.as_deref() != Some(expected)
            || !src.is_dir()
            || !Path::new(&exe_of(game)).is_file()
        {
            return Err("Can't verify a dedicated installation folder.".into());
        }
        if list.iter().any(|g| {
            g["id"] != id
                && g["installDir"]
                    .as_str()
                    .is_some_and(|d| !d.is_empty() && contains(d, expected))
        }) {
            return Err("The installation folder is shared.".into());
        }
        Ok(())
    };
    check(&games)?;
    let entries = inventory(src).map_err(|e| e.to_string())?;
    let parent = dst.parent().ok_or("Invalid destination.")?;
    if dst.try_exists().map_err(|e| e.to_string())? {
        return Err("Destination already exists.".into());
    }
    let (_, free) = crate::winapi::disk_space(drive).ok_or("Drive unavailable.")?;
    if entries.iter().map(|e| e.bytes).sum::<u64>() > free {
        return Err("Not enough free space.".into());
    }
    fs::create_dir_all(parent)
        .and_then(|_| check_path(parent))
        .map_err(|e| e.to_string())?;
    copy_verified(src, &dst, &entries).map_err(|e| format!("Original files kept. {e}"))?;
    check(&library::games(app))
        .and_then(|_| commit(app, game, src, &dst))
        .map_err(|e| format!("{e} Both copies kept. New folder: {}", dst.display()))?;
    let warning = check(&library::games(app))
        .map_err(io::Error::other)
        .and_then(|_| remove_original(src, &entries))
        .err()
        .map(|e| {
            format!(
                "Moved to {}. Check the original folder for remaining files. {e}",
                dst.display()
            )
        });
    storage.sizes.lock().unwrap().remove(&lower(expected));
    library::publish(app, true);
    send(app, "storage:changed", Value::Null);
    Ok(json!({ "path": dst, "warning": warning }))
}

pub async fn move_drive(
    app: &AppHandle,
    id: &str,
    drive: &str,
    expected: &str,
) -> Result<Value, String> {
    let allowed = drives(app).await;
    if !allowed
        .as_array()
        .is_some_and(|ds| ds.iter().any(|d| d["root"] == drive))
    {
        return Err("Choose an available drive.".into());
    }
    let (a, id, drive, expected) = (
        app.clone(),
        id.to_owned(),
        drive.to_owned(),
        expected.to_owned(),
    );
    tauri::async_runtime::spawn_blocking(move || run(&a, &id, &drive, &expected))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Value {
        json!({"id":"example","source":"folder","path":r"C:\Games\Demo","exe":r"C:\Games\Demo\bin\demo.exe",
              "folder":r"C:\Games","launch":{"type":"exe","target":r"C:\Games\Demo\bin\demo.exe","cwd":r"C:\Games\Demo\bin","args":"-windowed"},
              "playtime":42,"pinnedHome":true})
    }

    #[test]
    fn move_rewrites_standalone_launch_and_keeps_history() {
        let src = Path::new(r"C:\Games\Demo");
        let dst = destination(src, "D:\\").unwrap();
        let mut game = fixture();
        let next = relocated(&game, src, &dst).unwrap();
        assert_eq!(next["id"], game["id"]);
        assert_eq!(next["source"], "manual");
        assert_eq!(next["path"], r"D:\Games\Demo");
        assert_eq!(next["launch"]["target"], r"D:\Games\Demo\bin\demo.exe");
        assert_eq!(next["launch"]["cwd"], r"D:\Games\Demo\bin");
        assert_eq!(next["playtime"], 42);
        assert_eq!(next["pinnedHome"], true);
        game["path"] = json!(r"C:\Links\Demo.lnk");
        let next = relocated(&game, src, &dst).unwrap();
        assert_eq!(next["source"], "folder");
        assert_eq!(next["path"], game["path"]);
        assert_eq!(next["folder"], game["folder"]);
    }

    #[test]
    fn move_rejects_managed_titles_and_unsafe_paths() {
        let src = Path::new(r"C:\Games\Demo");
        let dst = destination(src, "D:\\").unwrap();
        for d in ["C:\\", r"D:\Other", r"\\server\share", "\\", ""] {
            assert!(destination(src, d).is_err());
        }
        for source in ["steam", "epic", "xbox", "emulator", "ubisoft", "gog"] {
            let mut g = fixture();
            g["source"] = json!(source);
            assert!(relocated(&g, src, &dst).is_err());
        }
        let mut g = fixture();
        g["exe"] = json!(r"C:\Games\Demo2\other.exe");
        assert!(relocated(&g, src, &dst).is_err());
    }

    #[test]
    fn move_verifies_data_and_preserves_unexpected_files() {
        let root =
            std::env::temp_dir().join(format!("ps5gl-move-{}-{}", std::process::id(), now_ms()));
        fs::create_dir(&root).unwrap();
        let src = root.join("source");
        let dst = root.join("destination");
        fs::create_dir_all(src.join("bin")).unwrap();
        let exe = src.join("bin/demo.exe");
        fs::write(&exe, b"fixture").unwrap();
        let files = inventory(&src).unwrap();
        copy_verified(&src, &dst, &files).unwrap();
        assert!(copy_verified(&src, &dst, &files).is_err());
        fs::write(dst.join("bin/demo.exe"), b"corrupt").unwrap();
        assert!(verify(&src, &dst, &files).is_err());
        assert_eq!(fs::read(&exe).unwrap(), b"fixture");
        fs::write(dst.join("bin/demo.exe"), b"fixture").unwrap();
        fs::write(src.join("save.dat"), b"new").unwrap();
        assert!(remove_original(&src, &files).is_err());
        assert!(exe.exists());
        fs::remove_file(src.join("save.dat")).unwrap();
        let files = inventory(&src).unwrap();
        verify(&src, &dst, &files).unwrap();
        remove_original(&src, &files).unwrap();
        assert!(!src.exists());
        assert!(copy_verified(&src, &root.join("failed"), &files).is_err());
        assert!(!root.join("failed").exists());
        assert_eq!(fs::read(dst.join("bin/demo.exe")).unwrap(), b"fixture");
        fs::remove_dir_all(&root).unwrap();
    }
}
