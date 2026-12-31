// SPDX-License-Identifier: AGPL-3.0-only
//! Opt-in evdev -> uinput route, scoped to a single launched game.
//! Both the grab and virtual device are owned by file descriptions. Closing
//! them releases the controller even if the launcher exits unexpectedly.
use super::{
    controller::{controls, events, sony, text},
    layout::{Frame, Layout},
};
use crate::{setting, util::send};
use serde_json::{json, Value};
use std::{
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    os::{fd::AsRawFd, unix::fs::OpenOptionsExt},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, AtomicUsize, Ordering::*},
    thread,
    time::{Duration, Instant},
};
use tauri::AppHandle;

use super::rumble;
pub(super) const NAME: &str = "PS5GL Virtual ";

#[derive(Clone, Copy, Debug, PartialEq)]
enum Model {
    Xbox,
    DualShock,
    DualSense,
}
impl Model {
    fn select(game: &Value, default: &Value) -> Self {
        let configured = match game["padEmulation"].as_str() {
            Some("xbox360" | "dualsense" | "dualshock4") => game["padEmulation"].as_str(),
            _ => default.as_str(),
        };
        match configured {
            Some("dualshock4") => Self::DualShock,
            Some("dualsense") => Self::DualSense,
            _ => Self::Xbox,
        }
    }
    fn identity(self) -> (&'static str, [u16; 4]) {
        match self {
            Self::Xbox => ("Xbox 360", [3, 0x045e, 0x028e, 0x0114]),
            Self::DualShock => ("DualShock 4", [3, 0x054c, 0x09cc, 0x8111]),
            Self::DualSense => ("DualSense", [3, 0x054c, 0x0ce6, 0x8111]),
        }
    }
    fn ps(self) -> bool {
        self != Self::Xbox
    }
}
const ACCESS:&str="Virtual output needs write access to /dev/uinput. Check your Linux input permissions or choose Real Controller.";
static ACTIVE: AtomicBool = AtomicBool::new(false);
static STOPPING: AtomicBool = AtomicBool::new(false);
static REV: AtomicUsize = AtomicUsize::new(0);
static COUNT: AtomicUsize = AtomicUsize::new(0);
pub fn layout_changed() {
    REV.fetch_add(1, Release);
}
fn device() -> io::Result<File> {
    OpenOptions::new()
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open("/dev/uinput")
}
pub fn check_access() -> Result<(), String> {
    device().map(|_| ()).map_err(|_| ACCESS.to_owned())
}
pub fn status() -> Value {
    json!({"available":check_access().is_ok(),"enabled":COUNT.load(Acquire)>0,"count":COUNT.load(Acquire)})
}
const KEYS: [(u16, u32); 10] = [
    (304, 4096),
    (305, 8192),
    (307, 16384),
    (308, 32768),
    (310, 256),
    (311, 512),
    (314, 32),
    (315, 16),
    (317, 64),
    (318, 128),
];
const AXES: [u16; 8] = [0, 1, 3, 4, 2, 5, 16, 17];
pub(super) fn key(code: u16, ps: bool) -> u32 {
    match code {
        307 if ps => 32768,
        308 if ps => 16384,
        544..=547 => 1 << (code - 544),
        _ => KEYS.iter().find(|k| k.0 == code).map_or(0, |k| k.1),
    }
}
#[derive(Default, Clone, Copy)]
struct Axis {
    raw: i32,
    min: i32,
    max: i32,
}
impl Axis {
    fn signed(self) -> f64 {
        if self.max <= self.min {
            return 0.;
        }
        let center = if self.min < 0 && self.max > 0 {
            0.
        } else {
            ((self.min as f64 + self.max as f64) / 2.).round()
        };
        let raw = self.raw as f64 - center;
        (raw / if raw < 0. {
            center - self.min as f64
        } else {
            self.max as f64 - center
        }
        .max(1.))
        .clamp(-1., 1.)
    }
    fn trigger(self) -> u8 {
        if self.max <= self.min {
            return 0;
        }
        ((self.raw as f64 - self.min as f64) * 255. / (self.max as f64 - self.min as f64)).round()
            as u8
    }
}
#[derive(Default)]
struct Input {
    axes: [Axis; 8],
    buttons: u32,
    ps: bool,
    digital: [bool; 2],
}
impl Input {
    fn event(&mut self, kind: u16, code: u16, value: i32) {
        if kind == 3 {
            if let Some(i) = AXES.iter().position(|&a| a == code) {
                self.axes[i].raw = value;
            }
        } else if kind == 1 {
            if matches!(code, 312 | 313) {
                self.digital[(code - 312) as usize] = value != 0;
            }
            let bit = key(code, self.ps);
            if value != 0 {
                self.buttons |= bit;
            } else {
                self.buttons &= !bit;
            }
        }
    }
    fn snapshot(file: &File, ps: bool) -> io::Result<Self> {
        let mut input = Self {
            ps,
            ..Default::default()
        };
        let mut keys = [0u8; 96];
        // SAFETY: Linux EVIOCGKEY(96) and EVIOCGABS write into matching
        // live buffers, respectively 96 bytes and six signed 32-bit words.
        if unsafe { libc::ioctl(file.as_raw_fd(), 0x80604518, keys.as_mut_ptr()) } < 0 {
            return Err(io::Error::last_os_error());
        }
        for code in (304..319).chain(544..548) {
            input.event(
                1,
                code,
                ((keys[code as usize / 8] >> (code % 8)) & 1) as i32,
            );
        }
        for (i, &code) in AXES.iter().enumerate() {
            let mut range = [0i32; 6];
            if unsafe {
                libc::ioctl(
                    file.as_raw_fd(),
                    0x80184540 + code as libc::c_ulong,
                    range.as_mut_ptr(),
                )
            } >= 0
            {
                input.axes[i] = Axis {
                    raw: range[0],
                    min: range[1],
                    max: range[2],
                };
            } else if i < 2 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(input)
    }
    fn frame(&self) -> Frame {
        let [x, y, rx, ry, lt, rt, h, v] = self.axes;
        let mut buttons = self.buttons;
        for (n, test) in [v.raw < 0, v.raw > 0, h.raw < 0, h.raw > 0]
            .into_iter()
            .enumerate()
        {
            if test {
                buttons |= 1 << n;
            }
        }
        Frame {
            buttons,
            sticks: [[x.signed(), -y.signed()], [rx.signed(), -ry.signed()]],
            triggers: std::array::from_fn(|i| {
                let a = [lt, rt][i];
                if a.max <= a.min && self.digital[i] {
                    255
                } else {
                    a.trigger()
                }
            }),
        }
    }
}
fn source(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
}
pub fn preview(family: &str, layouts: &Value) -> Value {
    let ps = family == "ps";
    if let Some(fd) = super::controller::preview_source(ps) {
        if let Ok(input) = Input::snapshot(&fd, ps) {
            let frame = input.frame();
            let mapped = Layout::new(layouts, "", family).apply(frame);
            return json!({"input":frame.json(),"output":mapped.json()});
        }
    }
    Value::Null
}

// Linux uinput_user_dev (80-byte name, input_id, ff_effects_max,
// max/min/fuzz/flat arrays of ABS_CNT = 64 signed words).
fn output(
    model: Model,
    physical: Option<rumble::Device>,
) -> io::Result<(File, Option<rumble::Control>)> {
    // A write-only uinput ACL can still be used for plain input.
    let duplex = physical.as_ref().and_then(|_| {
        OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open("/dev/uinput")
            .ok()
    });
    let (mut f, physical) = match duplex {
        Some(f) => (f, physical),
        None => (device()?, None),
    };
    let set = |op: libc::c_ulong, code: i32| -> io::Result<()> {
        // SAFETY: UI_SET_*BIT receives a scalar event number, no pointer.
        if unsafe { libc::ioctl(f.as_raw_fd(), op, code) } < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    };
    set(0x40045564, 1)?;
    set(0x40045564, 3)?;
    for (code, _) in KEYS {
        set(0x40045565, code as i32)?;
    }
    set(0x40045565, 316)?; // advertise BTN_MODE for SDL identification, reserve Guide
    if model.ps() {
        set(0x40045565, 312)?;
        set(0x40045565, 313)?;
    }
    let mut data = [0u8; 1116];
    if let Some(ff) = &physical {
        set(0x40045564, 0x15)?;
        set(0x4004556b, 0x50)?;
        data[88..92].copy_from_slice(&ff.slots.to_ne_bytes());
    }
    let (label, identity) = model.identity();
    let name = format!("{NAME}{label}");
    data[..name.len()].copy_from_slice(name.as_bytes());
    for (i, id) in identity.into_iter().enumerate() {
        data[80 + i * 2..82 + i * 2].copy_from_slice(&id.to_ne_bytes());
    }
    for code in AXES {
        set(0x40045567, code as i32)?;
        let (min, max): (i32, i32) = match code {
            16 | 17 => (-1, 1),
            2 | 5 => (0, 255),
            _ if model.ps() => (0, 255),
            _ => (-32768, 32767),
        };
        let base = 92 + code as usize * 4;
        data[base..base + 4].copy_from_slice(&max.to_ne_bytes());
        data[base + 256..base + 260].copy_from_slice(&min.to_ne_bytes());
    }
    f.write_all(&data)?;
    // SAFETY: UI_DEV_CREATE has no argument.
    if unsafe { libc::ioctl(f.as_raw_fd(), 0x5501) } < 0 {
        return Err(io::Error::last_os_error());
    }
    if model.ps() {
        // uinput initializes unsigned axes at zero, which would otherwise
        // leave all four axes at a corner until the first movement.
        let mut initial = Frame::default();
        initial.sticks = [[-1., 1.]; 2];
        write_frame(&mut f, model, initial, Frame::default())?;
    }
    let feedback = physical.map(|pad| pad.start(&f, 0)).transpose()?;
    Ok((f, feedback))
}
fn axes(f: Frame) -> [i32; 8] {
    let [[x, y], [rx, ry]] = f.sticks;
    let axis = |v: f64| (v * if v < 0. { 32768. } else { 32767. }).round() as i32;
    let b = |mask: u32| i32::from(f.buttons & mask != 0);
    [
        axis(x),
        axis(-y),
        axis(rx),
        axis(-ry),
        f.triggers[0] as i32,
        f.triggers[1] as i32,
        b(8) - b(4),
        b(2) - b(1),
    ]
}
fn output_axes(f: Frame, model: Model) -> [i32; 8] {
    let mut values = axes(f);
    if model.ps() {
        for raw in &mut values[..4] {
            *raw = if *raw < 0 {
                128 - (-*raw + 128) / 256
            } else {
                128 + (*raw * 127 + 16383) / 32767
            };
        }
    }
    values
}
fn write_frame(out: &mut impl Write, model: Model, prev: Frame, now: Frame) -> io::Result<()> {
    if now == prev {
        return Ok(());
    }
    let mut buf = [0u8; 24 * 21];
    let mut n = 0;
    let mut event = |kind: u16, code: u16, value: i32| {
        buf[n + 16..n + 18].copy_from_slice(&kind.to_ne_bytes());
        buf[n + 18..n + 20].copy_from_slice(&code.to_ne_bytes());
        buf[n + 20..n + 24].copy_from_slice(&value.to_ne_bytes());
        n += 24;
    };
    for (code, _) in KEYS {
        let mask = key(code, model.ps());
        if (prev.buttons ^ now.buttons) & mask != 0 {
            event(1, code, i32::from(now.buttons & mask != 0));
        }
    }
    if model.ps() {
        for i in 0..2 {
            if (prev.triggers[i] > 0) != (now.triggers[i] > 0) {
                event(1, 312 + i as u16, i32::from(now.triggers[i] > 0));
            }
        }
    }
    let old = output_axes(prev, model);
    for (i, value) in output_axes(now, model).into_iter().enumerate() {
        if old[i] != value {
            event(3, AXES[i], value);
        }
    }
    event(0, 0, 0);
    if n > 24 {
        out.write_all(&buf[..n])?;
    }
    Ok(())
}

#[derive(Default)]
struct Gate {
    held: u32,
    triggers: [bool; 2],
    sticks: [bool; 2],
}
impl Gate {
    fn filter(&mut self, mut frame: Frame, menu: bool) -> Frame {
        if menu {
            self.held = frame.buttons;
        }
        self.held &= frame.buttons;
        frame.buttons &= !self.held;
        for i in 0..2 {
            self.triggers[i] = (menu || self.triggers[i]) && frame.triggers[i] > 8;
            self.sticks[i] =
                (menu || self.sticks[i]) && frame.sticks[i].iter().any(|v| v.abs() > 0.25);
            if self.triggers[i] {
                frame.triggers[i] = 0;
            }
            if self.sticks[i] {
                frame.sticks[i] = [0., 0.];
            }
        }
        if menu {
            Frame::default()
        } else {
            frame
        }
    }
}
struct Route {
    path: PathBuf,
    model: Model,
    feedback: Option<rumble::Control>,
    gain: u8,
    fd: File,
    out: File,
    input: Input,
    layout: Layout,
    last: Frame,
    dropped: bool,
    previous: u32,
    gate: Gate,
    reserved: bool,
}
fn navigation(f: Frame) -> u32 {
    let [x, y] = f.sticks[0];
    let mut mask = f.buttons;
    for (flag, pressed) in [
        (1, y > 0.6),
        (2, y < -0.6),
        (4, x < -0.6),
        (8, x > 0.6),
        (131072, f.triggers[0] > 125),
        (262144, f.triggers[1] > 125),
    ] {
        if pressed {
            mask |= flag;
        }
    }
    mask
}
impl Route {
    fn attach(
        path: PathBuf,
        ps: bool,
        cfg: &Value,
        game: &str,
        model: Model,
        gain: u8,
    ) -> io::Result<Self> {
        let fd = source(&path)?;
        let (out, feedback) = output(model, rumble::Device::probe(&path, &fd))?;
        // SAFETY: EVIOCGRAB takes an integer flag on this gamepad only.
        // On any subsequent error fd drops immediately, releasing the grab.
        if unsafe { libc::ioctl(fd.as_raw_fd(), 0x40044590, 1) } < 0 {
            return Err(io::Error::last_os_error());
        }
        let input = Input::snapshot(&fd, ps)?;
        let frame = input.frame();
        let mut gate = Gate::default();
        gate.filter(frame, true);
        let layout = Layout::new(cfg, game, if ps { "ps" } else { "xbox" });
        Ok(Self {
            path,
            model,
            feedback,
            gain,
            fd,
            out,
            input,
            layout,
            last: Frame::default(),
            dropped: false,
            previous: navigation(frame),
            gate,
            reserved: false,
        })
    }
    fn family(&self) -> &'static str {
        if self.input.ps {
            "ps"
        } else {
            "xbox"
        }
    }
    fn update(&mut self, app: &AppHandle, focused: bool, muted: bool) -> io::Result<()> {
        if let Some(ff) = &mut self.feedback {
            ff.set(if muted { 0 } else { self.gain });
        }
        let mut f = self.input.frame();
        if self.reserved {
            f.buttons &= !32;
        }
        let mask = navigation(f);
        if focused && mask != self.previous {
            if (mask ^ self.previous) & 15 != 0 {
                send(
                    app,
                    "pad:action",
                    json!({"dpad":mask&15,"slot":self.fd.as_raw_fd(),"kind":self.family(),"analog":f.buttons&15==0 && mask&15!=0}),
                );
            }
            for (bit, action) in super::controller::ACTIONS {
                if mask & !self.previous & bit != 0 {
                    send(
                        app,
                        "pad:action",
                        json!({"action":action,"kind":self.family(),"linuxNative":true}),
                    );
                }
            }
        }
        self.previous = mask;
        let filtered = self.gate.filter(f, muted);
        let frame = if muted {
            Frame::default()
        } else {
            self.layout.apply(filtered)
        };
        write_frame(&mut self.out, self.model, self.last, frame)?;
        self.last = frame;
        Ok(())
    }
    fn read(&mut self, app: &AppHandle, focused: bool, pending: &mut Instant) -> io::Result<()> {
        let mut buf = [0u8; 24 * 64];
        let n = self.fd.read(&mut buf)?;
        if n == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        for e in buf[..n].chunks_exact(24) {
            let kind = u16::from_ne_bytes([e[16], e[17]]);
            let code = u16::from_ne_bytes([e[18], e[19]]);
            let value = i32::from_ne_bytes(e[20..24].try_into().unwrap());
            if kind == 0 && code == 3 {
                self.dropped = true;
            }
            if kind == 0 && code == 0 {
                if self.dropped {
                    self.input = Input::snapshot(&self.fd, self.input.ps)?;
                    self.dropped = false;
                    self.reserved = false;
                }
                self.update(app, focused, focused || Instant::now() < *pending)?;
            } else if !self.dropped {
                if kind == 1 && code == 314 && value == 0 {
                    self.reserved = false;
                }
                if kind == 1 && value == 1 {
                    let guide =
                        code == 316 && (focused || setting(app, "guideFocusLauncher") != false);
                    let create = (code == 167 || (code == 314 && self.input.ps))
                        && setting(app, "captureEnabled") == true;
                    if guide || create {
                        if !focused {
                            *pending = Instant::now() + Duration::from_secs(3);
                        }
                        if code == 314 {
                            self.reserved = true;
                        }
                        send(app, "pad:action", if guide { "guide" } else { "create" });
                    }
                }
                self.input.event(kind, code, value);
            }
        }
        Ok(())
    }
}

fn scan(routes: &mut Vec<Route>, cfg: &Value, game: &str, model: Model, gain: u8) -> bool {
    let mut failed = false;
    let mut nodes: Vec<_> = events().into_iter().collect();
    nodes.sort_by(|a, b| a.0.cmp(&b.0));
    for (path, dir) in nodes {
        if routes.iter().any(|p| p.path == path)
            || !controls(&dir)
            || text(&dir, "name").starts_with("Steam Virtual")
        {
            continue;
        }
        match Route::attach(path, sony(&dir), cfg, game, model, gain) {
            Ok(route) => routes.push(route),
            Err(_) => failed = true,
        }
    }
    COUNT.store(routes.len(), Release);
    failed
}
fn run(
    app: AppHandle,
    game: String,
    mut routes: Vec<Route>,
    mut cfg: Value,
    mut rev: usize,
    model: Model,
) {
    let mut gain = rumble::intensity(&app);
    let mut next = Instant::now() + Duration::from_secs(1);
    let mut pending = Instant::now();
    let mut warned = false;
    let mut was_muted = true;
    let mut fds = Vec::new();
    while !STOPPING.load(Acquire) {
        let now = Instant::now();
        let refresh = REV.load(Acquire) != rev;
        if refresh {
            rev = REV.load(Acquire);
            cfg = setting(&app, "padLayouts");
            gain = rumble::intensity(&app);
            for pad in &mut routes {
                pad.gain = gain;
                pad.layout = Layout::new(&cfg, &game, pad.family());
            }
        }
        let before = routes.len();
        if now >= next {
            let failed = scan(&mut routes, &cfg, &game, model, gain);
            if failed && !warned {
                send(
                    &app,
                    "notify",
                    json!({"title":"Controller unavailable","body":"Check gamepad and /dev/uinput access. Another app may be using the gamepad.","icon":"gamepad","error":true}),
                );
            }
            warned = failed;
            next = now + Duration::from_secs(1);
        }
        fds.clear();
        fds.extend(routes.iter().map(|p| libc::pollfd {
            fd: p.fd.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        }));
        // SAFETY: each polled file and the entire slice remain live until return.
        if unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, 16) } < 0 {
            continue;
        }
        #[cfg(feature = "linux-electron")]
        let focused = super::electron::focused();
        #[cfg(not(feature = "linux-electron"))]
        let focused = {
            use tauri::Manager;
            app.get_webview_window("main")
                .is_some_and(|w| w.is_focused().unwrap_or(false))
        };
        if focused {
            pending = Instant::now();
        }
        let mut iter = fds.iter();
        routes.retain_mut(|pad| {
            let flags = iter.next().unwrap().revents;
            let ok = flags & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) == 0
                && (flags & libc::POLLIN == 0 || pad.read(&app, focused, &mut pending).is_ok())
                && (!refresh
                    || pad
                        .update(&app, focused, focused || Instant::now() < pending)
                        .is_ok());
            if !ok {
                send(
                    &app,
                    "pad:action",
                    json!({"dpad":0,"slot":pad.fd.as_raw_fd(),"removed":true}),
                );
            }
            ok
        });
        let muted = focused || Instant::now() < pending;
        // A newly attached controller can receive a game effect before
        // its first input event. Set its gain and neutral gate immediately.
        if was_muted != muted || routes.len() > before {
            routes.retain_mut(|p| p.update(&app, focused, muted).is_ok());
            was_muted = muted;
        }
        COUNT.store(routes.len(), Release);
    }
    for pad in routes {
        send(
            &app,
            "pad:action",
            json!({"dpad":0,"slot":pad.fd.as_raw_fd(),"removed":true}),
        );
    }
}
pub struct Guard(Option<thread::JoinHandle<()>>);
impl Drop for Guard {
    fn drop(&mut self) {
        STOPPING.store(true, Release);
        if let Some(thread) = self.0.take() {
            let _ = thread.join();
        }
        COUNT.store(0, Release);
        ACTIVE.store(false, Release);
    }
}
pub fn start(app: &AppHandle, id: &str, game: &Value) -> Result<Option<Guard>, String> {
    if ACTIVE.load(Acquire) && game["category"] != "media" {
        return Err("Close the game using virtual controllers first.".into());
    }
    if setting(app, "linuxVirtualController") != true
        || game["controllerMode"] == "real"
        || game["category"] == "media"
    {
        return Ok(None);
    }
    check_access()?;
    if ACTIVE.swap(true, AcqRel) {
        return Err("Close the game using virtual controllers first.".into());
    }
    STOPPING.store(false, Release);
    let mut guard = Guard(None);
    let rev = REV.load(Acquire);
    let cfg = setting(app, "padLayouts");
    let mut routes = vec![];
    let model = Model::select(game, &setting(app, "linuxPadEmulation"));
    if scan(&mut routes, &cfg, id, model, rumble::intensity(app)) {
        return Err("Cannot route a gamepad. Check input permissions, close other remappers or select Real Controller.".into());
    }
    let app = app.clone();
    let game = id.to_owned();
    guard.0 = Some(
        thread::Builder::new()
            .name("linux-pad".into())
            .spawn(move || run(app, game, routes, cfg, rev, model))
            .map_err(|e| e.to_string())?,
    );
    Ok(Some(guard))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn neutral_until_release() {
        let mut gate = Gate::default();
        let frame = Frame {
            buttons: 4096,
            sticks: [[0.75, 0.8], [0., 0.]],
            triggers: [201, 0],
        };
        assert_eq!(gate.filter(frame, true), Frame::default());
        assert_eq!(gate.filter(frame, false), Frame::default());
        gate.filter(Frame::default(), false);
        assert_eq!(gate.filter(frame, false), frame);
    }
    #[test]
    fn hat_and_sony_face_buttons() {
        let mut input = Input {
            ps: true,
            ..Default::default()
        };
        input.event(1, 308, 1);
        input.event(3, 17, -1);
        input.event(1, 547, 1);
        assert_eq!(input.frame().buttons, 16384 | 1 | 8);
        assert_eq!(axes(input.frame())[6..], [1, -1]);
        assert_eq!(
            Axis {
                raw: 128,
                min: 0,
                max: 255
            }
            .signed(),
            0.
        );
    }
    #[test]
    fn output_is_delta_then_syn() {
        let mut bytes = vec![];
        let f = Frame {
            buttons: 8192,
            sticks: [[1., 1.], [0., 0.]],
            triggers: [0, 0],
        };
        write_frame(&mut bytes, Model::Xbox, Frame::default(), f).unwrap();
        write_frame(&mut bytes, Model::Xbox, f, f).unwrap();
        assert_eq!(bytes.len(), 24 * 4);
        assert_eq!(&bytes[18..20], &305u16.to_ne_bytes());
        assert_eq!(axes(f)[..2], [32767, -32768]);
        assert!(bytes[72..].iter().all(|&b| b == 0));
    }
    #[test]
    fn playstation_positions_and_per_game_model() {
        let defaults = json!("dualsense");
        assert_eq!(Model::select(&json!({}), &Value::Null), Model::Xbox);
        assert_eq!(Model::select(&json!({}), &defaults), Model::DualSense);
        assert_eq!(
            Model::select(&json!({"padEmulation":"xbox360"}), &defaults),
            Model::Xbox
        );
        let ps = Model::select(&json!({"padEmulation":"dualshock4"}), &defaults);
        assert_eq!(ps, Model::DualShock);
        assert_eq!(
            output_axes(Frame::default(), ps),
            [128, 128, 128, 128, 0, 0, 0, 0]
        );
        let f = Frame {
            buttons: 16384,
            sticks: [[1., 1.], [-1., -1.]],
            triggers: [10, 255],
        };
        assert_eq!(output_axes(f, ps), [255, 0, 0, 255, 10, 255, 0, 0]);
        let mut bytes = vec![];
        write_frame(&mut bytes, ps, Frame::default(), f).unwrap();
        assert_eq!(&bytes[18..20], &308u16.to_ne_bytes());
        assert_eq!(&bytes[42..44], &312u16.to_ne_bytes());
        assert_eq!(&bytes[66..68], &313u16.to_ne_bytes());
    }
}
