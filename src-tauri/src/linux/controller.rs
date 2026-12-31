// SPDX-License-Identifier: AGPL-3.0-only
//! Non-exclusive Guide/Create and D-pad input from gamepad nodes.
//! The kernel's hid-playstation driver owns reports.
use crate::{setting, util::send};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::{fd::AsRawFd, unix::fs::OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, Weak,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

static STOP: AtomicBool = AtomicBool::new(false);
static PADS: Mutex<Vec<Value>> = Mutex::new(Vec::new());
static ACTIVE: Mutex<Option<PathBuf>> = Mutex::new(None);
// Share the reader's descriptor only for instantaneous EVIOCG* snapshots.
// The live tester never drains input events or scans sysfs at frame rate.
static SOURCES: Mutex<Vec<(PathBuf, bool, Weak<File>)>> = Mutex::new(Vec::new());
pub(super) fn preview_source(ps: bool) -> Option<Arc<File>> {
    let active = ACTIVE.lock().unwrap();
    SOURCES.lock().unwrap().iter()
        .filter(|(_, sony, _)| *sony == ps)
        .filter_map(|(path, _, weak)| Some((active.as_ref() == Some(path), weak.upgrade()?)))
        .max_by_key(|(active, _)| *active).map(|(_, file)| file)
}
pub(super) const ACTIONS: [(u32,&str);12] = [
    (16,"options"),(32,"select"),(64,"l3"),(128,"r3"),(256,"l1"),(512,"r1"),
    (4096,"confirm"),(8192,"back"),(16384,"x"),(32768,"y"),(131072,"l2"),(262144,"r2"),
];

fn focused(app: &AppHandle) -> bool {
    #[cfg(feature = "linux-electron")]
    { let _ = app; super::electron::focused() }
    #[cfg(not(feature = "linux-electron"))]
    { app.get_webview_window("main").is_some_and(|w| w.is_focused().unwrap_or(false)) }
}
pub fn info() -> Value {
    json!(*PADS.lock().unwrap())
}
pub(super) fn text(p: &Path, key: &str) -> String {
    fs::read_to_string(p.join(key)).unwrap_or_default().trim().to_owned()
}
fn capability(mask: &str, bit: usize) -> bool {
    mask.split_whitespace()
        .rev()
        .nth(bit / 64)
        .and_then(|word| u64::from_str_radix(word, 16).ok())
        .is_some_and(|word| word & (1u64 << (bit % 64)) != 0)
}
pub(super) fn controls(p: &Path) -> bool {
    let keys = text(p, "capabilities/key");
    let axes = text(p, "capabilities/abs");
    capability(&keys, 0x130) && capability(&keys, 0x131) && capability(&axes, 0) && capability(&axes, 1)
        && !capability(&keys, 30) && !capability(&keys, 28)
        && !text(p, "name").starts_with(super::virtual_pad::NAME)
}
fn action(code: u16, value: i32, sony: bool) -> Option<&'static str> {
    if value != 1 {
        return None;
    }
    match code {
        0x13c => Some("guide"),
        167 => Some("create"),
        0x13a if sony => Some("create"),
        _ => None,
    }
}
pub(super) fn sony(dir: &Path) -> bool {
    text(dir, "id/vendor") == "054c" && matches!(text(dir, "id/product").as_str(), "0ce6" | "0df2")
}
fn hid(dir: &Path) -> Option<PathBuf> {
    fs::canonicalize(dir)
        .ok()?
        .ancestors()
        .find(|p| p.file_name().unwrap_or_default().to_string_lossy().contains(":054C:"))
        .map(Path::to_owned)
}
fn under(dir: &str, device: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| fs::canonicalize(p).is_ok_and(|s| s.starts_with(device)))
        .collect()
}
fn led(device: &Path) -> Option<PathBuf> {
    under("/sys/class/leds", device)
        .into_iter()
        .find(|d| text(d, "multi_index") == "red green blue")
}
fn set_led(device: &Path, color: &str) -> Result<(), String> {
    if color.is_empty() {
        return Ok(());
    }
    let rgb = match color {
        "blue" => "0 45 255",
        "white" => "180 180 180",
        "purple" => "115 15 255",
        "red" => "255 0 0",
        "off" => "0 0 0",
        _ => return Err("Unknown light bar colour.".into()),
    };
    let led = led(device).ok_or("Light bar not exposed by this driver.")?;
    fs::write(led.join("multi_intensity"), rgb).map_err(|_| "Light bar access is unavailable for this account.".to_string())?;
    if text(&led, "brightness") == "0" && color != "off" {
        fs::write(led.join("brightness"), "255").map_err(|e| e.to_string())?;
    }
    Ok(())
}
pub fn color(value: &str) -> Result<Value, String> {
    let mut changed = false;
    for dir in events().values().filter(|d| sony(d) && controls(d)) {
        if let Some(h) = hid(dir) {
            set_led(&h, value)?;
            changed = true
        }
    }
    if changed {
        Ok(json!(true))
    } else {
        Err("Connect a DualSense controller.".into())
    }
}
fn describe(dir: &Path) -> Value {
    let ps = sony(dir);
    let model = if !ps {
        "xbox"
    } else if text(dir, "id/product") == "0df2" {
        "edge"
    } else {
        "dualsense"
    };
    let mut out = json!({"name":text(dir,"name"),"model":model,"connection":if text(dir,"id/bustype")=="0005"{"bluetooth"}else{"usb"}});
    if let Some(root) = hid(dir) {
        out["lightbar"] = json!(led(&root).is_some());
        for p in under("/sys/class/power_supply", &root) {
            if let Ok(n) = text(&p, "capacity").parse::<u8>() {
                out["battery"] = json!(n.min(100));
                out["power"] = json!(text(&p, "status").to_lowercase());
                break;
            }
        }
    }
    out
}
pub(super) fn events() -> HashMap<PathBuf, PathBuf> {
    fs::read_dir("/sys/class/input")
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("event"))
        .map(|e| (Path::new("/dev/input").join(e.file_name()), e.path().join("device")))
        .collect()
}
// Do not wake the launcher on every axis sample. EVIOCSMASK only
// affects our own file descriptor and does not grab or change the device.
fn filter_axes(fd: &File) {
    #[repr(C)]
    struct Mask {
        kind: u32,
        bytes: u32,
        ptr: u64,
    }
    for kind in [2, 3, 4] {
        // Keep only ABS_HAT0X/Y. Never wake on sticks, triggers or sensors.
        let bits = if kind == 3 { 3u64 << 16 } else { 0 };
        let mask = Mask {
            kind,
            bytes: 8,
            ptr: std::ptr::addr_of!(bits) as u64,
        };
        // SAFETY: Linux copies the 16-byte input_mask and reads the referenced
        // eight bytes during the ioctl. Both objects remain live for the call.
        unsafe {
            libc::ioctl(fd.as_raw_fd(), 0x40104593, &mask);
        }
    }
}
// Linux exposes D-pads as ABS_HAT0X/Y or BTN_DPAD_* (up/down/left/right).
// Track both so devices publishing both encodings produce a single edge.
#[derive(Default)]
struct Dpad {
    hat: u8,
    keys: u8,
}
impl Dpad {
    fn mask(&self) -> u8 {
        self.hat | self.keys
    }
    fn update(&mut self, kind: u16, code: u16, value: i32) -> bool {
        let old = self.mask();
        match (kind, code) {
            (3, 16 | 17) => {
                let shift = if code == 16 { 2 } else { 0 };
                let dir = match value.cmp(&0) {
                    std::cmp::Ordering::Less => 1,
                    std::cmp::Ordering::Greater => 2,
                    _ => 0,
                };
                self.hat = (self.hat & !(3 << shift)) | (dir << shift);
            }
            (1, 0x220..=0x223) => {
                let bit = 1 << (code - 0x220);
                if value == 0 { self.keys &= !bit; } else { self.keys |= bit; }
            }
            (0, 3) => *self = Self::default(), // SYN_DROPPED
            _ => return false,
        }
        old != self.mask()
    }
}
struct Pad {
    fd: Arc<File>,
    sony: bool,
    dir: PathBuf,
    dpad: Dpad,
    forwarded: bool,
}
impl Pad {
    fn disconnect(&self, app: &AppHandle) {
        send(app, "pad:action", json!({"dpad":0,"slot":self.fd.as_raw_fd(),"removed":true}));
    }
}
pub fn start(app: AppHandle) {
    STOP.store(false, Ordering::Relaxed);
    std::thread::spawn(move || {
        let mut pads = HashMap::<PathBuf, Pad>::new();
        let mut next = Instant::now();
        let mut battery = next;
        let mut last = None;
        while !STOP.load(Ordering::Relaxed) {
            if Instant::now() >= next {
                let nodes = events();
                pads.retain(|p, pad| {
                    if nodes.contains_key(p) {
                        return true;
                    }
                    pad.disconnect(&app);
                    false
                });
                for (path, dir) in nodes {
                    if pads.contains_key(&path) || !controls(&dir) {
                        continue;
                    }
                    if let Ok(fd) = OpenOptions::new().read(true).custom_flags(libc::O_NONBLOCK).open(&path) {
                        filter_axes(&fd);
                        let ps = sony(&dir);
                        if ps {
                            if let (Some(h), Some(c)) = (hid(&dir), setting(&app, "linuxLightbar").as_str()) {
                                let _ = set_led(&h, c);
                            }
                        }
                        let fd = Arc::new(fd);
                        pads.insert(path, Pad { fd, sony: ps, dir, dpad: Dpad::default(), forwarded: false });
                    }
                }
                {
                    let mut sources = SOURCES.lock().unwrap();
                    sources.retain(|(path, _, weak)| pads.contains_key(path) && weak.strong_count() > 0);
                    for (path, pad) in &pads {
                        if !sources.iter().any(|(p, _, _)| p == path) {
                            sources.push((path.clone(), pad.sony, Arc::downgrade(&pad.fd)));
                        }
                    }
                }
                next = Instant::now() + Duration::from_secs(3);
                if last != Some(pads.len()) || Instant::now() >= battery {
                    let mut list: Vec<_> = pads.values().map(|p| describe(&p.dir)).collect();
                    list.sort_by_key(|p| p["name"].to_string());
                    let mut old = PADS.lock().unwrap();
                    if *old != list {
                        *old = list;
                        send(&app, "dualsense:state", &*old)
                    }
                    last = Some(pads.len());
                    battery = Instant::now() + Duration::from_secs(15);
                }
            }
            let mut fds: Vec<_> = pads
                .values()
                .map(|p| libc::pollfd {
                    fd: p.fd.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                })
                .collect();
            let timeout = next.saturating_duration_since(Instant::now()).as_millis() as i32;
            // SAFETY: poll writes only the supplied pollfd slice, whose files remain open.
            if unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, timeout) } <= 0 {
                continue;
            }
            let mut dead = vec![];
            for ((path, pad), fd) in pads.iter_mut().zip(fds) {
                if fd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0 {
                    dead.push(path.clone());
                    continue;
                }
                if fd.revents & libc::POLLIN == 0 {
                    continue;
                }
                // x86_64 input_event = timeval (16), type, code, value.
                let mut buf = [0u8; 24 * 64];
                let Ok(n) = (&*pad.fd).read(&mut buf) else { continue };
                for ev in buf[..n].chunks_exact(24) {
                    let kind = u16::from_ne_bytes([ev[16], ev[17]]);
                    let code = u16::from_ne_bytes([ev[18], ev[19]]);
                    let v = i32::from_ne_bytes(ev[20..24].try_into().unwrap());
                    if pad.dpad.update(kind, code, v) {
                        if pad.dpad.mask() != 0 {
                            *ACTIVE.lock().unwrap() = Some(path.clone());
                        }
                        // Never raise a window or forward navigation over a game.
                        let forward = if pad.dpad.mask() == 0 { pad.forwarded } else { focused(&app) };
                        if forward {
                            pad.forwarded = pad.dpad.mask() != 0;
                            send(&app, "pad:action", json!({"dpad":pad.dpad.mask(),"slot":pad.fd.as_raw_fd(),"kind":if pad.sony {"ps"} else {"xbox"}}));
                        }
                        continue;
                    }
                    if kind != 1 {
                        continue;
                    }
                    if v == 1 {
                        *ACTIVE.lock().unwrap() = Some(path.clone());
                        if focused(&app) && !(code == 314 && pad.sony && setting(&app, "captureEnabled") == true) {
                            let bit = super::virtual_pad::key(code, pad.sony);
                            if let Some((_, name)) = ACTIONS.iter().find(|(b,_)| *b == bit) {
                                send(&app, "pad:action", json!({"linuxFallback":true,"action":name,"kind":if pad.sony {"ps"} else {"xbox"}}));
                            }
                        }
                    }
                    let Some(key) = action(code, v, pad.sony) else { continue };
                    if key == "create"
                        && (setting(&app, "captureEnabled") != true
                            || crate::launcher(&app).monitor.list().as_array().is_none_or(|a| a.is_empty()))
                    {
                        continue;
                    }
                    if key == "guide" && setting(&app, "guideFocusLauncher") == false && !focused(&app) { continue; }
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.unminimize();
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                    send(&app, "pad:action", key);
                }
            }
            for path in dead {
                if let Some(pad) = pads.remove(&path) {
                    pad.disconnect(&app);
                }
            }
        }
    });
}
pub fn stop() {
    STOP.store(true, Ordering::Relaxed);
}

// Use Linux FF_RUMBLE through the kernel driver, without taking exclusive access.
pub async fn rumble(strength: f64, duration: u64) -> Result<Value, String> {
    let path = ACTIVE.lock().unwrap().clone().ok_or("No active gamepad.")?;
    let dir = Path::new("/sys/class/input").join(path.file_name().unwrap()).join("device");
    if !controls(&dir) || !capability(&text(&dir, "capabilities/ff"), 0x50) {
        return Ok(json!(false));
    }
    let mut file = OpenOptions::new().read(true).write(true).open(path).map_err(|e| e.to_string())?;
    let ms = duration.clamp(10, 250) as u16;
    let gain = (strength.clamp(0., 1.) * 65535.) as u16;
    // Linux x86_64 struct ff_effect, union starts at byte 16. id=-1 allocates.
    let mut effect = [0u16; 24];
    effect[0] = 0x50;
    effect[1] = u16::MAX;
    effect[5] = ms;
    effect[8] = gain / 2;
    effect[9] = gain;
    // SAFETY: EVIOCSFF reads/writes exactly 48 bytes and returns the effect ID.
    if unsafe { libc::ioctl(file.as_raw_fd(), 0x40304580, effect.as_mut_ptr()) } < 0 {
        return Ok(json!(false));
    }
    let mut ev = [0u8; 24];
    ev[16..18].copy_from_slice(&0x15u16.to_ne_bytes());
    ev[18..20].copy_from_slice(&effect[1].to_ne_bytes());
    ev[20] = 1;
    file.write_all(&ev).map_err(|e| e.to_string())?;
    tokio::time::sleep(Duration::from_millis(ms as u64 + 10)).await;
    drop(file);
    Ok(json!(true))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dpad_supports_hats_keys_and_mirrored_events() {
        let mut d = Dpad::default();
        for (i, (axis, sign)) in [(17,-1),(17,1),(16,-1),(16,1)].into_iter().enumerate() {
            assert!(d.update(3, axis, sign));
            assert_eq!(d.mask(), 1 << i);
            assert!(!d.update(1, 0x220 + i as u16, 1));
            assert!(!d.update(3, axis, 0));
            assert!(d.update(1, 0x220 + i as u16, 0));
            assert_eq!(d.mask(), 0);
        }
        assert!(!d.update(3, 0, 30000));
        assert!(d.update(1, 0x220, 1));
        assert!(d.update(3, 16, 1));
        assert_eq!(d.mask(), 9);
        assert!(d.update(0, 3, 0));
        assert_eq!(d.mask(), 0);
    }
    #[test]
    fn only_controller_key_down() {
        assert_eq!(action(0x13c, 1, false), Some("guide"));
        assert_eq!(action(167, 1, false), Some("create"));
        assert_eq!(action(0x13a, 1, false), None);
        assert_eq!(action(0x13c, 2, true), None);
        assert_eq!(action(0x13a, 1, true), Some("create"));
        assert!(capability("1000000000000 0 0 0 0", 0x130));
        assert!(!capability("1 0", 0x130));
    }
}
