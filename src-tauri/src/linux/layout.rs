// SPDX-License-Identifier: AGPL-3.0-only
//! PadLayout.Frame coordinates and button values are shared with the Windows
//! editor. Compile a layout on change, not on every evdev report.
use serde_json::{json, Value};

const NAMES: [&str; 17] = [
    "up", "down", "left", "right", "start", "back", "ls", "rs", "lb", "rb", "a", "b", "x", "y",
    "touch", "lt", "rt",
];
const BITS: [u32; 17] = [
    1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 4096, 8192, 16384, 32768, 65536, 131072, 262144,
];
fn target(v: &Value, name: &str, fallback: u32) -> u32 {
    match v[name].as_str() {
        Some("off") => 0,
        Some(s) => NAMES
            .iter()
            .position(|&n| n == s)
            .map(|i| BITS[i])
            .unwrap_or(fallback),
        None => fallback,
    }
}
fn pct(v: &Value, name: &str, default: f64, min: f64, max: f64) -> f64 {
    v[name].as_f64().unwrap_or(default).clamp(min, max) / 100.
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Frame {
    pub buttons: u32,
    pub sticks: [[f64; 2]; 2],
    pub triggers: [u8; 2],
}
impl Frame {
    fn press(&mut self, bit: u32, amount: u8) {
        match bit {
            131072 => self.triggers[0] = self.triggers[0].max(amount),
            262144 => self.triggers[1] = self.triggers[1].max(amount),
            _ => self.buttons |= bit,
        }
    }
    pub fn json(self) -> Value {
        json!({"Buttons":self.buttons,"LX":self.sticks[0][0],"LY":self.sticks[0][1],
            "RX":self.sticks[1][0],"RY":self.sticks[1][1],"L":self.triggers[0],"R":self.triggers[1]})
    }
}
struct Response {
    start: f64,
    end: f64,
    floor: f64,
    ceiling: f64,
    power: f64,
}
impl Response {
    fn new(v: &Value) -> Self {
        let start = pct(v, "inner", 0., 0., 99.).max(pct(v, "buffer", 0., 0., 99.));
        let end = pct(v, "outer", 100., (start * 100. + 1.).min(100.), 100.);
        let ceiling = pct(v, "max", 100., 1., 100.);
        let floor = pct(v, "anti", 0., 0., 100.).min(ceiling);
        let power = match v["curve"].as_str() {
            Some("aggressive") => 0.5,
            Some("relaxed") => 1.5,
            Some("wide") => 2.,
            Some("extraWide") => 3.,
            Some("custom") => pct(v, "power", 100., 10., 400.),
            _ => 1.,
        };
        Self {
            start,
            end,
            ceiling,
            floor,
            power,
        }
    }
    fn shape(&self, value: f64, edge: f64) -> f64 {
        let limit = self.end * edge;
        let inner = self.start.min(limit * 0.99);
        if value <= inner {
            return 0.;
        }
        if value >= limit {
            return self.ceiling;
        }
        let x = (value - inner) / (limit - inner);
        self.floor
            + (self.ceiling - self.floor)
                * if self.power == 1. {
                    x
                } else {
                    x.powf(self.power)
                }
    }
}
struct Stick {
    response: Response,
    output: usize,
    bypass: bool,
    cross: bool,
    square: bool,
    sin: f64,
    cos: f64,
    sx: f64,
    sy: f64,
    ring: u32,
    invert: bool,
    radius: f64,
    threshold: f64,
    four: bool,
    dirs: [u32; 4],
}
impl Stick {
    fn new(v: &Value, index: usize) -> Self {
        let response = Response::new(v);
        let output = match v["output"].as_str() {
            Some("left") => 0,
            Some("right") => 1,
            Some("dpad") => 2,
            Some("off") => 3,
            _ => index,
        };
        let angle = v["rotation"]
            .as_f64()
            .unwrap_or_default()
            .clamp(-180., 180.)
            .to_radians();
        let (sin, cos) = angle.sin_cos();
        let sx = pct(v, "scaleX", 100., 0., 200.) * if v["invertX"] == true { -1. } else { 1. };
        let sy = pct(v, "scaleY", 100., 0., 200.) * if v["invertY"] == true { -1. } else { 1. };
        let square = v["shape"] == "square";
        let bypass = !square
            && v["shape"] != "circle"
            && sx == 1.
            && sy == 1.
            && angle == 0.
            && response.start == 0.
            && response.end == 1.
            && response.floor == 0.
            && response.ceiling == 1.
            && response.power == 1.;
        Self {
            response,
            output,
            bypass,
            square,
            cross: v["shape"] == "cross",
            sin,
            cos,
            sx,
            sy,
            ring: target(v, "ring", 0),
            invert: v["invertRing"] == true,
            radius: pct(v, "radius", 76., 1., 100.),
            threshold: pct(v, "threshold", 50., 1., 100.),
            four: v["four"] == true,
            dirs: std::array::from_fn(|i| target(v, NAMES[i], BITS[i])),
        }
    }
    fn apply(&self, [x, y]: [f64; 2], out: &mut Frame) {
        let (x, y) = if self.bypass {
            (x, y)
        } else {
            let a = (x * self.cos + y * self.sin) * self.sx;
            let b = (y * self.cos - x * self.sin) * self.sy;
            if self.cross {
                (
                    a.signum() * self.response.shape(a.abs(), 1.),
                    b.signum() * self.response.shape(b.abs(), 1.),
                )
            } else {
                let length = (a * a + b * b).sqrt();
                let reach = if self.square {
                    a.abs().max(b.abs())
                } else {
                    length
                };
                let scale = if reach == 0. {
                    0.
                } else {
                    self.response.shape(reach, reach / length) / reach
                };
                (a * scale, b * scale)
            }
        };
        let distance = if self.square {
            x.abs().max(y.abs())
        } else {
            (x * x + y * y).sqrt()
        };
        if self.ring != 0 && (distance + 1e-12 >= self.radius) != self.invert {
            out.press(self.ring, 255);
        }
        if self.output < 2 {
            let axis = &mut out.sticks[self.output];
            axis[0] = (axis[0] + x).clamp(-1., 1.);
            axis[1] = (axis[1] + y).clamp(-1., 1.);
        } else if self.output == 2 && distance >= self.threshold {
            let (ax, ay) = (x.abs(), y.abs());
            if if self.four {
                ax >= ay
            } else {
                ax > ay * 0.41421356
            } {
                out.press(self.dirs[if x < 0. { 2 } else { 3 }], 255);
            }
            if if self.four {
                ay > ax
            } else {
                ay > ax * 0.41421356
            } {
                out.press(self.dirs[usize::from(y < 0.)], 255);
            }
        }
    }
}
struct Trigger {
    response: Response,
    output: u32,
    soft: u32,
    full: u32,
    threshold: f64,
    click: f64,
}
impl Trigger {
    fn new(v: &Value, index: usize) -> Self {
        Self {
            response: Response::new(v),
            output: target(v, "output", BITS[15 + index]),
            soft: target(v, "soft", 0),
            full: target(v, "full", 0),
            threshold: pct(v, "threshold", 15., 1., 100.),
            click: pct(v, "click", 95., 1., 100.),
        }
    }
    fn apply(&self, input: u8, out: &mut Frame) {
        let t = self.response.shape(input as f64 / 255., 1.);
        if matches!(self.output, 131072 | 262144) {
            out.press(self.output, (t * 255.).round_ties_even() as u8);
        } else if t >= self.threshold {
            out.press(self.output, 255);
        }
        if t >= self.threshold {
            out.press(self.soft, 255);
        }
        if t >= self.click {
            out.press(self.full, 255);
        }
    }
}
pub struct Layout {
    targets: [u32; 15],
    sticks: [Stick; 2],
    triggers: [Trigger; 2],
}
impl Layout {
    pub fn new(layouts: &Value, game: &str, family: &str) -> Self {
        let custom = &layouts["games"][game][family];
        let v = if !game.is_empty() && custom.is_object() {
            custom
        } else {
            &layouts[family]
        };
        let v = if v["disabled"] == true {
            &Value::Null
        } else {
            v
        };
        Self {
            targets: std::array::from_fn(|i| target(&v["buttons"], NAMES[i], BITS[i])),
            sticks: [Stick::new(&v["left"], 0), Stick::new(&v["right"], 1)],
            triggers: [Trigger::new(&v["lt"], 0), Trigger::new(&v["rt"], 1)],
        }
    }
    pub fn apply(&self, input: Frame) -> Frame {
        let mut out = Frame::default();
        for (i, &target) in self.targets.iter().enumerate() {
            if input.buttons & BITS[i] != 0 {
                out.press(target, 255);
            }
        }
        for i in 0..2 {
            self.sticks[i].apply(input.sticks[i], &mut out);
            self.triggers[i].apply(input.triggers[i], &mut out);
        }
        for mask in [3, 12] {
            if out.buttons & mask == mask {
                out.buttons &= !mask;
            }
        }
        out
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn override_and_square_gate() {
        let cfg = json!({"xbox":{"buttons":{"a":"b"}},"games":{"rl":{"xbox":{"left":{"shape":"square","ring":"rb"}}}}});
        let input = Frame {
            sticks: [[0.71, 0.71], [0., 0.]],
            buttons: 4096,
            ..Default::default()
        };
        assert_eq!(
            Layout::new(&cfg, "other", "xbox").apply(input).buttons,
            8192
        );
        let mapped = Layout::new(&cfg, "rl", "xbox").apply(input);
        assert_eq!(mapped.sticks[0], [1., 1.]);
        assert_eq!(mapped.buttons, 4096 | 512);
    }
    #[test]
    fn thresholds_and_opposites() {
        let cfg = json!({"ps":{"buttons":{"x":"rt","a":"down"},"lt":{"output":"off","soft":"up","full":"y"},
            "left":{"shape":"cross","buffer":20,"anti":25,"curve":"wide","invertY":true}}});
        let input = Frame {
            sticks: [[0.19, -0.6], [0., 0.]],
            buttons: 4096 | 16384,
            triggers: [255, 0],
        };
        let out = Layout::new(&cfg, "", "ps").apply(input);
        assert_eq!(out.triggers, [0, 255]);
        assert_eq!(out.buttons, 32768);
        assert_eq!(out.sticks[0][0], 0.);
        assert!((out.sticks[0][1] - 0.4375).abs() < 1e-8);
    }
}
