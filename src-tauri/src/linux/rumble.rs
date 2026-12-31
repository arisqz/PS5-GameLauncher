// SPDX-License-Identifier: AGPL-3.0-only
//! Relay standard Linux FF_RUMBLE to the pad that owns this route. Driver
//! uploads can block, so they never run on the game input reader.
use crate::setting;
use std::{
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    os::{
        fd::AsRawFd,
        unix::{
            fs::{MetadataExt, OpenOptionsExt},
            net::UnixStream,
        },
    },
    path::Path,
    thread,
};
use tauri::AppHandle;

const FF_RUMBLE: u16 = 0x50;
const EV_FF: u16 = 0x15;
const EV_UINPUT: u16 = 0x101;
const SLOTS: usize = 16;
// Linux x86_64 uapi input.h and uinput.h. Reject ABI mismatches at build time.
const _: () = assert!(
    size_of::<libc::ff_effect>() == 48
        && size_of::<libc::uinput_ff_upload>() == 104
        && size_of::<libc::uinput_ff_erase>() == 12
        && size_of::<libc::input_event>() == 24
);

pub fn intensity(app: &AppHandle) -> u8 {
    if setting(app, "vibration") == false {
        return 0;
    }
    match setting(app, "vibrationIntensity").as_str() {
        Some("strong") => 100,
        Some("medium") => 60,
        _ => 30,
    }
}

pub struct Device {
    fd: File,
    pub slots: u32,
}
impl Device {
    pub fn probe(path: &Path, source: &File) -> Option<Self> {
        // Use a separate open description. A stalled upload must never
        // prolong the exclusive input grab after the route has gone away.
        let fd = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(path)
            .ok()?;
        let (a, b) = (source.metadata().ok()?, fd.metadata().ok()?);
        if a.ino() != b.ino() || a.dev() != b.dev() || a.rdev() != b.rdev() {
            return None;
        }
        let mut bits = [0u8; 16];
        let mut count = 0i32;
        // SAFETY: EVIOCGBIT(EV_FF,16) writes at most 16 bytes, EVIOCGEFFECTS
        // writes one signed integer. Both destinations live through the calls.
        if unsafe { libc::ioctl(fd.as_raw_fd(), 0x80104535, bits.as_mut_ptr()) } < 0
            || bits[FF_RUMBLE as usize / 8] & 1 == 0
            || unsafe { libc::ioctl(fd.as_raw_fd(), 0x80044584, &mut count) } < 0
            || count <= 0
        {
            return None;
        }
        Some(Self {
            fd,
            slots: count.min(SLOTS as i32) as u32,
        })
    }
    pub fn start(self, output: &File, gain: u8) -> io::Result<Control> {
        let mut virtual_pad = output.try_clone()?;
        let (tx, mut rx) = UnixStream::pair()?;
        tx.set_nonblocking(true)?;
        thread::Builder::new()
            .name("linux-rumble".into())
            .spawn(move || {
                let mut effects = Effects {
                    fd: self.fd,
                    slots: [None; SLOTS],
                    gain,
                };
                let mut fds =
                    [&rx as &dyn AsRawFd, &virtual_pad as &dyn AsRawFd].map(|f| libc::pollfd {
                        fd: f.as_raw_fd(),
                        events: libc::POLLIN,
                        revents: 0,
                    });
                loop {
                    // SAFETY: both descriptors and pollfd entries outlive poll.
                    if unsafe { libc::poll(fds.as_mut_ptr(), 2, -1) } < 0 {
                        if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                            continue;
                        }
                        break;
                    }
                    if fds
                        .iter()
                        .any(|f| f.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0)
                    {
                        break;
                    }
                    if fds[0].revents & libc::POLLIN != 0 {
                        let mut levels = [0u8; 32];
                        match rx.read(&mut levels) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                for &level in &levels[..n] {
                                    effects.adjust(level);
                                }
                            }
                        }
                    }
                    if fds[1].revents & libc::POLLIN != 0 {
                        let mut buf = [0u8; 24 * 32];
                        let n = match virtual_pad.read(&mut buf) {
                            Ok(0) => break,
                            Ok(n) => n,
                            Err(e)
                                if matches!(
                                    e.kind(),
                                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                                ) =>
                            {
                                continue
                            }
                            Err(_) => break,
                        };
                        for event in buf[..n].chunks_exact(24) {
                            let kind = u16::from_ne_bytes([event[16], event[17]]);
                            let code = u16::from_ne_bytes([event[18], event[19]]);
                            let value = i32::from_ne_bytes(event[20..24].try_into().unwrap());
                            match (kind, code) {
                                (EV_UINPUT, 1) => effects.upload(&virtual_pad, value as u32),
                                (EV_UINPUT, 2) => effects.erase(&virtual_pad, value as u32),
                                (EV_FF, _) => effects.play(code as usize, value),
                                _ => {}
                            }
                        }
                    }
                }
                effects.adjust(0);
                // Dropping the physical fd also erases every effect owned by it.
            })?;
        Ok(Control { tx, gain })
    }
}

// Closing tx wakes the relay without a per-frame timer.
pub struct Control {
    tx: UnixStream,
    gain: u8,
}
impl Control {
    pub fn set(&mut self, level: u8) {
        if level != self.gain && matches!(self.tx.write(&[level]), Ok(1)) {
            self.gain = level;
        }
    }
}

#[derive(Clone, Copy)]
struct Slot {
    original: libc::ff_effect,
    playing: bool,
}
struct Effects {
    fd: File,
    slots: [Option<Slot>; SLOTS],
    gain: u8,
}

fn scale(effect: &libc::ff_effect, gain: u8) -> libc::ff_effect {
    let mut result = *effect;
    // The first two u16 fields of the ff_effect union hold the motors.
    let motor = |v: u64| ((v & 65535) * u64::from(gain) + 50) / 100;
    result.u = [
        motor(effect.u[0]) | (motor(effect.u[0] >> 16) << 16),
        0,
        0,
        0,
    ];
    result
}
fn install(fd: &File, original: &mut libc::ff_effect, gain: u8) -> i32 {
    let mut request = scale(original, gain);
    // SAFETY: EVIOCSFF reads an ff_effect and sets its physical id. Only
    // FF_RUMBLE is accepted, so the union contains no user pointers.
    if unsafe { libc::ioctl(fd.as_raw_fd(), 0x40304580, &mut request) } < 0 {
        return -io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
    }
    original.id = request.id;
    0
}
impl Effects {
    fn assign(&mut self, mut effect: libc::ff_effect) -> i32 {
        if effect.type_ != FF_RUMBLE {
            return -libc::EINVAL;
        }
        let Some(slot) = self.slots.get_mut(effect.id as usize) else {
            return -libc::EINVAL;
        };
        let playing = slot.is_some_and(|s| s.playing);
        effect.id = slot.map_or(-1, |s| s.original.id);
        let rc = install(&self.fd, &mut effect, self.gain);
        if rc == 0 {
            *slot = Some(Slot {
                original: effect,
                playing,
            });
        }
        rc
    }
    fn upload(&mut self, pad: &File, id: u32) {
        // SAFETY: these UAPI structs contain integers only. Each successful
        // UI_BEGIN is paired with UI_END, including failed physical uploads.
        unsafe {
            let mut req: libc::uinput_ff_upload = std::mem::zeroed();
            req.request_id = id;
            if libc::ioctl(pad.as_raw_fd(), 0xc06855c8, &mut req) == 0 {
                req.retval = self.assign(req.effect);
                libc::ioctl(pad.as_raw_fd(), 0x406855c9, &req);
            }
        }
    }
    fn erase(&mut self, pad: &File, id: u32) {
        // SAFETY: begin and end take the checked 12-byte erase record.
        // EVIOCRMFF takes a scalar id obtained from our own EVIOCSFF.
        unsafe {
            let mut req: libc::uinput_ff_erase = std::mem::zeroed();
            req.request_id = id;
            if libc::ioctl(pad.as_raw_fd(), 0xc00c55ca, &mut req) == 0 {
                req.retval = 0;
                if let Some(slot) = self
                    .slots
                    .get_mut(req.effect_id as usize)
                    .and_then(Option::take)
                {
                    libc::ioctl(self.fd.as_raw_fd(), 0x40044581, slot.original.id as i32);
                }
                libc::ioctl(pad.as_raw_fd(), 0x400c55cb, &req);
            }
        }
    }
    fn play(&mut self, id: usize, count: i32) {
        let Some(Some(slot)) = self.slots.get_mut(id) else {
            return;
        };
        if self.gain == 0 && count != 0 {
            return;
        }
        let mut event = [0u8; 24];
        event[16..18].copy_from_slice(&EV_FF.to_ne_bytes());
        event[18..20].copy_from_slice(&slot.original.id.to_ne_bytes());
        event[20..24].copy_from_slice(&count.to_ne_bytes());
        if self.fd.write_all(&event).is_ok() {
            slot.playing = count != 0;
        }
    }
    fn adjust(&mut self, gain: u8) {
        if gain == self.gain {
            return;
        }
        self.gain = gain;
        for i in 0..SLOTS {
            if gain == 0 {
                if self.slots[i].is_some_and(|s| s.playing) {
                    self.play(i, 0);
                }
            } else if let Some(s) = &mut self.slots[i] {
                if install(&self.fd, &mut s.original, gain) != 0 {
                    self.play(i, 0);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scale_independent_motors_preserves_timing() {
        // SAFETY: an ff_effect with all integer fields zeroed is valid.
        let mut effect: libc::ff_effect = unsafe { std::mem::zeroed() };
        effect.type_ = FF_RUMBLE;
        effect.u[0] = 60000 | (32000 << 16);
        effect.replay.length = 200;
        assert_eq!(scale(&effect, 30).u[0], 18000 | (9600 << 16));
        assert_eq!(scale(&effect, 60).u[0], 36000 | (19200 << 16));
        assert_eq!(scale(&effect, 100).u[0], effect.u[0]);
        assert_eq!(scale(&effect, 0).u[0], 0);
        assert_eq!(scale(&effect, 30).replay.length, 200);
    }
}
