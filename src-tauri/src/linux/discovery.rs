// SPDX-License-Identifier: AGPL-3.0-only
//! Read-only discovery. Scanning never runs the programs named by a shortcut.
use crate::util::{encode_uri_component, tidy_name};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

pub fn home() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").expect("HOME is required"))
}
fn xdg(key: &str, fallback: &str) -> PathBuf {
    std::env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home().join(fallback))
}
pub fn data() -> PathBuf {
    xdg("XDG_DATA_HOME", ".local/share")
}
pub fn config() -> PathBuf {
    xdg("XDG_CONFIG_HOME", ".config")
}
pub fn flatpak(app: &str) -> PathBuf {
    home().join(".var/app").join(app)
}
fn steam_root(home: &Path, data: &Path) -> Option<PathBuf> {
    [
        data.join("Steam"),
        home.join(".steam/steam"),
        home.join(".steam/root"),
        home.join(".local/share/Steam"),
        home.join(".var/app/com.valvesoftware.Steam/.local/share/Steam"),
        home.join(".var/app/com.valvesoftware.Steam/.steam/steam"),
    ]
    .into_iter()
    .find(|p| p.join("steamapps").is_dir())
}
pub fn find_steam_path() -> Option<String> {
    steam_root(&home(), &data()).map(|p| p.to_string_lossy().into_owned())
}

pub fn executable(p: &Path) -> bool {
    p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}
pub fn program(file: &str) -> Option<PathBuf> {
    let p = Path::new(file);
    if p.is_absolute() {
        return executable(p).then(|| p.to_owned());
    }
    if file.contains('/') || file.is_empty() {
        return None;
    }
    std::env::split_paths(&std::env::var_os("PATH")?)
        .filter(|d| d.is_absolute())
        .map(|dir| dir.join(file))
        .find(|p| executable(p))
}
pub fn argv(s: &str) -> Option<Vec<String>> {
    if s.trim().is_empty() {
        return Some(vec![]);
    }
    glib::shell_parse_argv(s).ok()?.into_iter().map(|a| a.into_string().ok()).collect()
}
fn desktop(file: &Path) -> Option<Value> {
    if file.metadata().ok()?.len() > 1024 * 1024 {
        return None;
    }
    let entry = glib::KeyFile::new();
    entry.load_from_file(file, glib::KeyFileFlags::NONE).ok()?;
    let field = |k| entry.string("Desktop Entry", k).ok().map(|x| x.to_string()).unwrap_or_default();
    if field("Type") != "Application"
        || ["Hidden", "Terminal", "NoDisplay"]
            .iter()
            .any(|k| entry.boolean("Desktop Entry", k).unwrap_or(false))
    {
        return None;
    }
    let name = field("Name");
    let icon = field("Icon");
    let cwd = field("Path");
    let test = field("TryExec");
    if name.is_empty() || (!test.is_empty() && program(&test).is_none()) {
        return None;
    }
    let mut args = argv(&field("Exec"))?.into_iter();
    let exe = program(&args.next()?)?;
    let mut params = vec![];
    for arg in args {
        match arg.as_str() {
            "%f" | "%F" | "%u" | "%U" | "%d" | "%D" | "%n" | "%N" | "%m" | "%v" => {}
            "%i" => {
                if !icon.is_empty() {
                    params.extend(["--icon".to_owned(), icon.clone()])
                }
            }
            "%c" => params.push(name.clone()),
            "%k" => params.push(file.to_str()?.into()),
            _ => params.push(arg.replace("%%", "%")),
        }
    }
    let mut g = json!({"name":name,"exe":exe,"launch":{"type":"desktop","target":exe,"argv":params,"cwd":cwd,"icon":icon}});
    if let Some(id) = params
        .iter()
        .find_map(|s| s.strip_prefix("steam://rungameid/").or_else(|| s.strip_prefix("steam://run/")))
        .filter(|x| x.parse::<u32>().is_ok())
    {
        g["steamAppId"] = json!(id);
        g["launch"] = json!({"type":"steam","appid":id,"target":format!("steam://rungameid/{id}")});
    }
    if Path::new(&icon).is_absolute()
        && Path::new(&icon).is_file()
        && matches!(crate::util::extname(&icon).as_str(), ".png" | ".jpg" | ".jpeg" | ".webp")
    {
        g["localArt"] = json!({"icon":icon});
    }
    Some(g)
}
pub fn describe_file(file: &str, extra: &Map<String, Value>) -> Option<Value> {
    let path = Path::new(file);
    if !path.is_absolute() || !path.is_file() {
        return None;
    }
    let ext = crate::util::extname(file);
    let mut game = if ext == ".desktop" {
        desktop(path)?
    } else {
        if !executable(path) || matches!(ext.as_str(), ".exe" | ".dll" | ".so" | ".lnk" | ".bat" | ".cmd") {
            return None;
        }
        // NTFS/WSL can report every file as executable. Check the header too.
        use std::io::Read;
        let mut header = [0u8; 4];
        let count = fs::File::open(path).ok()?.read(&mut header).ok()?;
        if count < 2 || !(header.starts_with(b"#!") || &header == b"\x7fELF") {
            return None;
        }
        let cwd = path.parent()?;
        json!({"name":tidy_name(&crate::util::stem(file).replace('_'," ")),"exe":file,
            "launch":{"type":"exe","target":file,"args":"","cwd":cwd}})
    };
    game["id"] = json!(format!("linux-{:x}", Sha256::digest(file.as_bytes())));
    game["path"] = json!(file);
    game["installed"] = json!(true);
    game.as_object_mut()?.extend(extra.clone());
    Some(game)
}
pub fn scan_folder(folder: &str) -> Vec<Value> {
    let mut extra = Map::new();
    extra.insert("source".into(), json!("folder"));
    extra.insert("folder".into(), json!(folder));
    fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            if e.file_name().to_string_lossy().starts_with('.') {
                return None;
            }
            describe_file(e.path().to_str()?, &extra)
        })
        .collect()
}

fn installed(file: &Path, provider: &str, config: Option<&Path>) -> Vec<Value> {
    let Some(doc) = fs::read(file).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else {
        return vec![];
    };
    let entries = doc.get("installed").unwrap_or(&doc);
    let rows: Vec<(&str, &Value)> = match entries {
        Value::Array(a) => a.iter().map(|v| ("", v)).collect(),
        Value::Object(o) => o.iter().map(|(k, v)| (k.as_str(), v)).collect(),
        _ => return vec![],
    };
    rows.into_iter()
        .filter_map(|(key, v)| {
            if v["is_dlc"] == true || v["is_installed"] == false {
                return None;
            }
            let id = v
                .get("app_name")
                .or_else(|| v.get("appName"))
                .or_else(|| v.get("id"))
                .map(crate::util::js_str)
                .unwrap_or_else(|| key.to_owned());
            if id.is_empty() || id.starts_with('-') || !id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) {
                return None;
            }
            let dir = v["install_path"].as_str().or_else(|| v["installPath"].as_str())?;
            if !Path::new(dir).is_absolute() || !Path::new(dir).is_dir() {
                return None;
            }
            let name = v["title"].as_str().or_else(|| v["name"].as_str()).unwrap_or(&id);
            let source = if provider == "gog" { "gog" } else { "epic" };
            let launch = if let Some(config) = config {
                json!({"type":"legendary","app":id,"config":config})
            } else {
                json!({"type":"heroic","target":format!("heroic://launch/{provider}/{}",encode_uri_component(&id))})
            };
            let mut game = json!({"id":format!("{source}-{id}"),"name":tidy_name(name),"source":source,
            "installed":true,"installDir":dir,"launch":launch,"sizeOnDisk":v["install_size"]});
            if source == "gog" {
                game["gogId"] = json!(id)
            } else {
                game["epicAppName"] = json!(id);
                game["epicNamespace"] = v["namespace"].clone();
            }
            Some(game)
        })
        .collect()
}

fn lutris(db: &Path) -> Vec<Value> {
    let Ok(conn) = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return vec![];
    };
    let Ok(mut stmt) = conn.prepare("SELECT id,name,directory FROM games WHERE installed=1 AND name IS NOT NULL") else {
        return vec![];
    };
    let Ok(rows) = stmt.query_map([], |r| {
        let id: i64 = r.get(0)?;
        let name: String = r.get(1)?;
        let dir: Option<String> = r.get(2)?;
        Ok(
            json!({"id":format!("lutris-{id}"),"name":name,"source":"lutris","installed":true,"installDir":dir,
            "launch":{"type":"lutris","target":format!("lutris:rungameid/{id}")}}),
        )
    }) else {
        return vec![];
    };
    rows.flatten().collect()
}

pub struct Sources {
    epic: bool,
    gog: bool,
    lutris: bool,
    profile: PathBuf,
}
impl Sources {
    pub fn new(s: &Value, profile: &Path) -> Self {
        Self {
            epic: s["scanEpic"] != false,
            gog: s["scanGog"] != false,
            lutris: s["scanLutris"] != false,
            profile: profile.to_owned(),
        }
    }
    pub fn scan(&self) -> (Vec<Value>, Option<bool>, Option<bool>, Option<bool>, Option<bool>) {
        let mut games = vec![];
        let heroic = flatpak("com.heroicgameslauncher.hgl");
        for dir in [config().join("heroic"), heroic.join("config/heroic"), heroic.join("data/heroic")] {
            if self.epic {
                games.extend(installed(&dir.join("legendaryConfig/legendary/installed.json"), "legendary", None))
            }
            if self.gog {
                games.extend(installed(&dir.join("gog_store/installed.json"), "gog", None))
            }
        }
        if self.epic {
            let custom = std::env::var_os("LEGENDARY_CONFIG_PATH")
                .map(PathBuf::from)
                .filter(|p| p.is_absolute());
            for dir in custom
                .into_iter()
                .chain([self.profile.join("legendary"), config().join("legendary")])
            {
                games.extend(installed(&dir.join("installed.json"), "legendary", Some(&dir)));
            }
        }
        if self.lutris {
            for db in [
                data().join("lutris/pga.db"),
                flatpak("net.lutris.Lutris").join("data/lutris/pga.db"),
            ] {
                if db.is_file() {
                    games.extend(lutris(&db))
                }
            }
        }
        let epic = games.iter().any(|g| g["source"] == "epic");
        let gog = games.iter().any(|g| g["source"] == "gog");
        (games, Some(epic), Some(false), Some(false), Some(gog))
    }
}

pub fn achievement_paths(id: &str, dirs: &[PathBuf]) -> Vec<PathBuf> {
    if id.parse::<u32>().is_err() {
        return Vec::new();
    }
    let mut bases = vec![data(), config(), flatpak("com.valvesoftware.Steam").join("data")];
    let mut roots = std::collections::BTreeSet::new();
    if let Some(steam) = find_steam_path() {
        roots.insert(PathBuf::from(steam).join("steamapps"));
    }
    for d in dirs {
        if let Some(apps) = d.ancestors().find(|p| p.file_name().is_some_and(|n| n == "steamapps")) {
            roots.insert(apps.to_owned());
        }
    }
    let mut result = vec![];
    for root in roots {
        let drive = root.join("compatdata").join(id).join("pfx/drive_c/users");
        bases.push(drive.join("steamuser/AppData/Roaming"));
        for vendor in ["CODEX", "RUNE"] {
            result.push(drive.join("Public/Documents/Steam").join(vendor).join(id).join("achievements.ini"));
        }
    }
    for base in bases {
        for name in ["Goldberg SteamEmu Saves", "GSE Saves"] {
            result.push(base.join(name).join(id).join("achievements.json"));
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture(PathBuf);
    impl Fixture {
        fn new(tag: &str) -> Self {
            let p = std::env::temp_dir().join(format!("psgl-linux-{tag}-{}-{}", std::process::id(), crate::util::now_ms()));
            fs::create_dir(&p).unwrap();
            Self(p)
        }
        fn put(&self, path: &str, data: &str) -> PathBuf {
            let file = self.0.join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, data).unwrap();
            file
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn desktop_argv_and_permissions() {
        let f = Fixture::new("desktop");
        f.put(
            "test.desktop",
            "[Desktop Entry]\nType=Application\nName=Game Name\nIcon=icon\nExec=/bin/echo \"two words\" %c %U %i %% $HOME\n",
        );
        f.put(
            "skip.desktop",
            "[Desktop Entry]\nType=Application\nName=Hidden\nExec=/bin/echo\nHidden=true\n",
        );
        let binary = f.put("Game", "#!/bin/sh\nexit 1\n");
        let fake = f.put("readme", "text");
        fs::set_permissions(fake, fs::Permissions::from_mode(0o755)).unwrap();
        let games = scan_folder(f.0.to_str().unwrap());
        assert_eq!(games.len(), 1);
        assert_eq!(
            games[0]["launch"]["argv"],
            json!(["two words", "Game Name", "--icon", "icon", "%", "$HOME"])
        );
        fs::set_permissions(binary, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(scan_folder(f.0.to_str().unwrap()).len(), 2);
    }
    #[test]
    fn installed_store_formats() {
        let f = Fixture::new("stores");
        let epic = f.put(
            "installed.json",
            &json!({"ABC":{"title":"First","install_path":f.0},"DLC":{"install_path":f.0,"is_dlc":true}}).to_string(),
        );
        assert_eq!(
            installed(&epic, "legendary", None)[0]["launch"]["target"],
            "heroic://launch/legendary/ABC"
        );
        let games = installed(&epic, "legendary", Some(&f.0));
        assert_eq!(games.len(), 1);
        assert_eq!(games[0]["launch"]["app"], "ABC");
        let gog = f.put(
            "gog_store/installed.json",
            &json!({"installed":[{"appName":"222","title":"Second","install_path":f.0}]}).to_string(),
        );
        assert_eq!(installed(&gog, "gog", None)[0]["launch"]["target"], "heroic://launch/gog/222");
        let db = f.0.join("pga.db");
        Connection::open(&db)
            .unwrap()
            .execute_batch(
                "CREATE TABLE games(id INTEGER,name TEXT,directory TEXT,installed INTEGER);
          INSERT INTO games VALUES (9,'Third','/games',1),(10,'Missing',NULL,0);",
            )
            .unwrap();
        let games = lutris(&db);
        assert_eq!(games.len(), 1);
        assert_eq!(games[0]["launch"]["target"], "lutris:rungameid/9");
    }
    #[test]
    fn native_and_flatpak_steam_with_secondary_library() {
        let f = Fixture::new("steam");
        let data = f.0.join("data");
        let flat = ".var/app/com.valvesoftware.Steam/.local/share/Steam";
        let lib = f.0.join("External Games");
        f.put(
            "External Games/steamapps/appmanifest_123.acf",
            r#""AppState" { "appid" "123" "name" "Game Name" "installdir" "My Game" }"#,
        );
        f.put(
            &format!("{flat}/steamapps/libraryfolders.vdf"),
            &format!(r#""libraryfolders" {{ "1" {{ "path" "{}" }} }}"#, lib.display()),
        );
        f.put(
            &format!("{flat}/userdata/42/config/localconfig.vdf"),
            r#""UserLocalConfigStore" { "Software" { "Valve" { "Steam" { "apps" { "123" { "Playtime" "48" } } } } } }"#,
        );
        let root = steam_root(&f.0, &data).unwrap();
        assert_eq!(root, f.0.join(flat));
        let scan = crate::scanner::scan_steam_at(root.to_str().unwrap().into(), false, false).unwrap();
        assert_eq!(scan.games.len(), 1);
        assert_eq!(scan.games[0]["steamPlaytime"], 48);
        assert_eq!(scan.games[0]["installDir"], json!(lib.join("steamapps/common/My Game")));
        fs::create_dir_all(data.join("Steam/steamapps")).unwrap();
        assert_eq!(steam_root(&f.0, &data).unwrap(), data.join("Steam"));
    }
    #[test]
    fn proton_in_secondary_library() {
        let paths = achievement_paths("123", &["/Other/steamapps/common/Test".into()]);
        assert!(paths.contains(&PathBuf::from(
            "/Other/steamapps/compatdata/123/pfx/drive_c/users/steamuser/AppData/Roaming/GSE Saves/123/achievements.json"
        )));
        assert!(achievement_paths("../", &[]).is_empty());
    }
}
