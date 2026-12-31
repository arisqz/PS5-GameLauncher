// SPDX-License-Identifier: AGPL-3.0-only
//! Read-only disk information for Home and the file picker.
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::CString;
use std::path::Path;

fn local_mounts(table: &str) -> BTreeSet<String> {
    let mut roots = BTreeSet::from([String::from("/")]);
    for line in table.lines() {
        let mut fields = line.split_ascii_whitespace();
        let (Some(device), Some(mount), Some(fs)) = (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        // Skip pseudo filesystems, remote shares and container bind mounts.
        if !(device.starts_with("/dev/") || matches!(fs, "drvfs" | "9p" | "fuseblk")) {
            continue;
        }
        let path = mount
            .replace(r"\040", " ")
            .replace(r"\011", "\t")
            .replace(r"\134", "\\");
        if path == "/home"
            || path.starts_with("/media/")
            || path.starts_with("/run/media/")
            || (path.starts_with("/mnt/") && !path.starts_with("/mnt/wsl"))
        {
            roots.insert(path);
        }
    }
    roots
}

pub fn mounts() -> BTreeSet<String> {
    local_mounts(&std::fs::read_to_string("/proc/self/mounts").unwrap_or_default())
}

fn drive(root: &str) -> Option<Value> {
    let path = CString::new(root).ok()?;
    let mut stats = std::mem::MaybeUninit::uninit();
    // SAFETY: path is a live NUL-terminated string. statvfs initializes the
    // output structure only on success.
    let stats = unsafe {
        if libc::statvfs(path.as_ptr(), stats.as_mut_ptr()) != 0 {
            return None;
        }
        stats.assume_init()
    };
    let total = stats.f_blocks.saturating_mul(stats.f_frsize);
    let free = stats.f_bavail.saturating_mul(stats.f_frsize);
    Some(json!({
        "root":root, "letter":root, "label":"", "total":total, "free":free,
        "games":0, "count":0, "fsid":stats.f_fsid
    }))
}

// Store manifests already carry installed sizes. Never walk a user's
// library tree or follow links while refreshing the Home storage card.
fn inventory(disks: Vec<Value>, games: &[Value]) -> Value {
    let mut drives: Vec<Value> = vec![];
    let mut roots = BTreeMap::new();
    for mut d in disks {
        let root = d["root"].as_str().unwrap().to_owned();
        // Multiple subvolumes on the same Btrfs filesystem share free space.
        let index = drives
            .iter()
            .position(|v| d["fsid"].as_u64().unwrap_or(0) != 0 && v["fsid"] == d["fsid"])
            .unwrap_or_else(|| {
                let i = drives.len();
                d["mounts"] = json!([]);
                drives.push(d);
                i
            });
        drives[index]["mounts"]
            .as_array_mut()
            .unwrap()
            .push(json!(root));
        roots.insert(root, index);
    }
    let mut seen = BTreeSet::new();
    let mut items = vec![];
    for game in games {
        if game["installed"] == false {
            continue;
        }
        let Some(dir) = ["installDir", "exe", "path"]
            .iter()
            .find_map(|k| game[*k].as_str().filter(|s| Path::new(s).is_absolute()))
        else {
            continue;
        };
        let Some(index) = Path::new(dir)
            .ancestors()
            .find_map(|p| roots.get(p.to_str()?))
        else {
            continue;
        };
        let drive = &mut drives[*index];
        let size = game["sizeOnDisk"]
            .as_u64()
            .or_else(|| game["sizeOnDisk"].as_str()?.parse().ok())
            .unwrap_or_default();
        if size != 0 && seen.insert(dir) {
            drive["games"] = json!(drive["games"].as_u64().unwrap().saturating_add(size));
        }
        drive["count"] = json!(drive["count"].as_u64().unwrap() + 1);
        items.push(json!({"id":game["id"],"name":game["name"],"drive":drive["letter"],"size":size,"deletable":false}));
    }
    items.sort_by_key(|v| std::cmp::Reverse(v["size"].as_u64().unwrap_or_default()));
    json!({"drives":drives, "games":items, "deleting":false})
}
pub fn info(app: &tauri::AppHandle) -> Value {
    let disks = mounts().iter().filter_map(|root| drive(root)).collect();
    crate::library::with_games(app, |games| inventory(disks, games))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mount_names_and_virtual_filesystems() {
        let table = "/dev/sda1 /home ext4 rw 0 0\n/dev/sdb1 /run/media/user/My\\040Games ext4 rw 0 0\nproc /proc proc rw 0 0\nhost:/data /mnt/remote nfs rw 0 0\n";
        let paths: Vec<_> = local_mounts(table).into_iter().collect();
        assert_eq!(paths, ["/", "/home", "/run/media/user/My Games"]);
    }

    #[test]
    fn shared_subvolumes_and_manifest_sizes() {
        let disks=["/","/home","/mnt/games"].map(|p|json!({"root":p,"letter":p,"fsid":if p=="/mnt/games"{2}else{1},"games":0,"count":0}));
        let stats = inventory(
            disks.to_vec(),
            &[
                json!({"installDir":"/home/me/a","sizeOnDisk":"123"}),
                json!({"installDir":"/home/me/a","sizeOnDisk":123}),
                json!({"installDir":"/mnt/games/b","sizeOnDisk":400}),
                json!({"installDir":"/mnt/games2/c","sizeOnDisk":11}),
                json!({"installDir":"/mnt/games/x","sizeOnDisk":9,"installed":false}),
            ],
        );
        assert_eq!(stats["drives"].as_array().unwrap().len(), 2);
        assert_eq!(stats["drives"][0]["games"], 134);
        assert_eq!(stats["drives"][1]["games"], 400);
        assert_eq!(stats["games"][0]["size"], 400);
    }
    #[test]
    fn root_has_disk_space() {
        let disk = drive("/").unwrap();
        let total = disk["total"].as_u64().unwrap();
        assert!(total > 0 && disk["free"].as_u64().unwrap() <= total);
    }
}
