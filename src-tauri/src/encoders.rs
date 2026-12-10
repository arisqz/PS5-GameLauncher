//! Video encoders for captures (port of main/encoders.js, used by obs.rs):
//! which ones OBS can use on this PC, and what each one can be set to. OBS
//! itself checks the hardware when it starts and lists what works in its log
//! ("Available Encoders"), so the launcher offers exactly those.
//!
//! The settings are the ones OBS's own encoder pages have (texture-amf.cpp,
//! obs-nvenc, obs-qsv11, obs-x264, obs-ffmpeg-av1 in OBS 32), written to the
//! profile's recordEncoder.json.

use serde_json::{json, Value};
use std::{fs, path::Path};

pub const CODECS: [&str; 3] = ["h264", "hevc", "av1"];
const FAMILY_ORDER: [&str; 6] = ["amf", "nvenc", "qsv", "x264", "svt", "aom"];

struct Family {
    label: &'static str,
    hw: bool,
    ids: &'static [(&'static str, &'static [&'static str])],
    rc: Value,
    quality_min: i64,
    preset_key: &'static str,
    bframes_key: Option<&'static str>,
    extras: Value,
}

fn family(name: &str) -> Option<Family> {
    Some(match name {
        "amf" => Family {
            label: "AMD",
            hw: true,
            ids: &[("h264", &["h264_texture_amf"]), ("hevc", &["h265_texture_amf"]), ("av1", &["av1_texture_amf"])],
            rc: json!([["CQP", { "quality": "cqp" }], ["CBR", { "bitrate": true }], ["VBR", { "bitrate": true }], ["VBR_LAT", { "bitrate": true }], ["QVBR", { "quality": "cqp" }], ["HQCBR", { "bitrate": true }], ["HQVBR", { "bitrate": true }]]),
            quality_min: 0,
            preset_key: "preset",
            bframes_key: Some("bf"),
            extras: json!([{ "key": "pre_analysis", "label": "Pre-Analysis", "type": "bool" }]),
        },
        "nvenc" => Family {
            label: "NVIDIA NVENC",
            hw: true,
            ids: &[("h264", &["obs_nvenc_h264_tex", "jim_nvenc"]), ("hevc", &["obs_nvenc_hevc_tex", "jim_hevc_nvenc"]), ("av1", &["obs_nvenc_av1_tex", "jim_av1_nvenc"])],
            rc: json!([["CQP", { "quality": "cqp" }], ["CBR", { "bitrate": true }], ["VBR", { "bitrate": true, "max": true }], ["CQVBR", { "quality": "target_quality", "max": true }], ["lossless", {}]]),
            quality_min: 1,
            preset_key: "preset",
            bframes_key: Some("bf"),
            extras: json!([
                { "key": "tune", "label": "Tuning", "type": "choice", "options": [["hq", "High Quality"], ["uhq", "Ultra High Quality"], ["ll", "Low Latency"], ["ull", "Ultra Low Latency"]] },
                { "key": "multipass", "label": "Multipass", "type": "choice", "options": [["disabled", "Off"], ["qres", "Quarter Resolution"], ["fullres", "Full Resolution"]] },
                { "key": "lookahead", "label": "Look-Ahead", "type": "bool" },
                { "key": "adaptive_quantization", "label": "Psycho Visual Tuning", "type": "bool" },
            ]),
        },
        "qsv" => Family {
            label: "Intel Quick Sync",
            hw: true,
            ids: &[("h264", &["obs_qsv11_v2", "obs_qsv11"]), ("hevc", &["obs_qsv11_hevc"]), ("av1", &["obs_qsv11_av1"])],
            rc: json!([["ICQ", { "quality": "icq_quality" }], ["CQP", { "quality": "cqp" }], ["CBR", { "bitrate": true }], ["VBR", { "bitrate": true, "max": true }]]),
            quality_min: 1,
            preset_key: "target_usage",
            bframes_key: Some("bframes"),
            extras: json!([{ "key": "latency", "label": "Latency", "type": "choice", "options": [["normal", "Normal"], ["low", "Low"], ["ultra-low", "Ultra Low"]] }]),
        },
        "x264" => Family {
            label: "x264 (Software)",
            hw: false,
            ids: &[("h264", &["obs_x264"])],
            rc: json!([["CRF", { "quality": "crf" }], ["CBR", { "bitrate": true }], ["VBR", { "bitrate": true }], ["ABR", { "bitrate": true }]]),
            quality_min: 0,
            preset_key: "preset",
            bframes_key: None,
            extras: json!([{ "key": "tune", "label": "Tuning", "type": "choice", "options": [["", "None"], ["film", "Film"], ["animation", "Animation"], ["grain", "Grain"], ["zerolatency", "Zero Latency"]] }]),
        },
        "svt" => Family {
            label: "SVT-AV1 (Software)",
            hw: false,
            ids: &[("av1", &["ffmpeg_svt_av1"])],
            rc: json!([["CQP", { "quality": "cqp" }], ["CBR", { "bitrate": true }], ["VBR", { "bitrate": true }]]),
            quality_min: 1,
            preset_key: "preset",
            bframes_key: None,
            extras: json!([]),
        },
        "aom" => Family {
            label: "AOM AV1 (Software, Slow)",
            hw: false,
            ids: &[("av1", &["ffmpeg_aom_av1"])],
            rc: json!([["CQP", { "quality": "cqp" }], ["CBR", { "bitrate": true }], ["VBR", { "bitrate": true }]]),
            quality_min: 1,
            preset_key: "preset",
            bframes_key: None,
            extras: json!([]),
        },
        _ => return None,
    })
}

fn quality_max(fam: &str, codec: &str) -> i64 {
    match fam {
        "x264" => 51,
        "svt" | "aom" => 63,
        _ => {
            if codec == "av1" {
                63
            } else {
                51
            }
        }
    }
}

fn presets(fam: &str, codec: &str) -> Value {
    match fam {
        "amf" => {
            let mut v = Vec::new();
            if codec == "av1" {
                v.push(json!(["highQuality", "Highest Quality"]));
            }
            v.extend([json!(["quality", "Quality"]), json!(["balanced", "Balanced"]), json!(["speed", "Speed"])]);
            Value::Array(v)
        }
        "nvenc" => json!([["p1", "P1: Fastest"], ["p2", "P2: Faster"], ["p3", "P3: Fast"], ["p4", "P4: Medium"], ["p5", "P5: Slow"], ["p6", "P6: Slower"], ["p7", "P7: Slowest"]]),
        "qsv" => json!([["TU1", "TU1: Slowest (Best Quality)"], ["TU2", "TU2: Slower"], ["TU3", "TU3: Slow"], ["TU4", "TU4: Balanced"], ["TU5", "TU5: Fast"], ["TU6", "TU6: Faster"], ["TU7", "TU7: Fastest (Best Speed)"]]),
        "x264" => Value::Array(["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow"].iter().map(|p| json!([p, p])).collect()),
        "svt" => json!([[8, "8: Slow"], [9, "9"], [10, "10: Balanced"], [11, "11"], [12, "12: Fast"]]),
        "aom" => json!([[7, "7: Slow"], [8, "8"], [9, "9"], [10, "10: Fastest"]]),
        _ => json!([]),
    }
}

fn profiles(fam: &str, codec: &str) -> Value {
    match (fam, codec) {
        ("amf", "h264") | ("nvenc", "h264") | ("qsv", "h264") | ("x264", _) => json!(["high", "main", "baseline"]),
        ("amf", "av1") => json!(["main"]),
        ("amf", _) | ("svt", _) | ("aom", _) => json!([]),
        ("nvenc", "hevc") | ("qsv", "hevc") => json!(["main", "main10"]),
        _ => json!(["main"]),
    }
}

fn bframes(fam: &str, codec: &str) -> i64 {
    match fam {
        "amf" => {
            if codec == "hevc" {
                0
            } else {
                5
            }
        }
        "nvenc" => 4,
        "qsv" => 3,
        _ => 0,
    }
}

fn defaults(fam: &str, codec: &str) -> Value {
    match fam {
        "amf" => json!({ "rate_control": "CQP", "cqp": if codec == "av1" { 28 } else { 20 }, "bitrate": 40000, "preset": if codec == "av1" { "highQuality" } else { "quality" }, "keyint_sec": 2, "bf": 0, "pre_analysis": false }),
        "nvenc" => json!({ "rate_control": "CQP", "cqp": 20, "target_quality": 20, "bitrate": 40000, "max_bitrate": 60000, "preset": "p5", "tune": "hq", "multipass": "qres", "keyint_sec": 2, "bf": 2, "lookahead": false, "adaptive_quantization": true }),
        "qsv" => json!({ "rate_control": "ICQ", "icq_quality": 20, "cqp": 20, "bitrate": 40000, "max_bitrate": 60000, "target_usage": "TU4", "keyint_sec": 2, "bframes": 3, "latency": "normal" }),
        "x264" => json!({ "rate_control": "CRF", "crf": 20, "bitrate": 40000, "preset": "veryfast", "profile": "high", "tune": "", "keyint_sec": 2 }),
        "svt" => json!({ "rate_control": "CQP", "cqp": 30, "bitrate": 20000, "preset": 10, "keyint_sec": 2 }),
        "aom" => json!({ "rate_control": "CQP", "cqp": 30, "bitrate": 20000, "preset": 10, "keyint_sec": 2 }),
        _ => json!({}),
    }
}

/// id -> (family, codec)
pub fn by_id(id: &str) -> Option<(&'static str, &'static str)> {
    for fam in FAMILY_ORDER {
        let f = family(fam)?;
        for (codec, ids) in f.ids {
            if ids.contains(&id) {
                return Some((fam, codec));
            }
        }
    }
    None
}

/// The "Available Encoders" list from OBS's newest log that has one. None without one.
/// Reads only the first 64 KB of each log (the encoder list is written near OBS startup)
/// instead of pulling multi-megabyte session logs into RAM.
pub fn from_obs_log(obs_dir: &Path) -> Option<Vec<String>> {
    use std::io::Read;
    static LINE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"(?m)^\S*\s*\t?-\s+([\w.-]+)\s+\(").unwrap());
    let dir = obs_dir.join("logs");
    let mut files: Vec<(std::path::PathBuf, std::time::SystemTime)> = fs::read_dir(&dir)
        .ok()?
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().to_lowercase().ends_with(".txt"))
        .filter_map(|e| Some((e.path(), e.metadata().ok()?.modified().ok()?)))
        .collect();
    files.sort_by_key(|a| std::cmp::Reverse(a.1));
    for (f, _) in files.into_iter().take(8) {
        let Ok(file) = fs::File::open(&f) else { continue };
        let mut bytes = Vec::with_capacity(65536);
        if file.take(65536).read_to_end(&mut bytes).is_err() {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let Some(at) = text.find("Available Encoders:") else { continue };
        let end = text[at..].find("Audio Encoders:").map(|e| at + e).filter(|e| *e > 0).unwrap_or_else(|| (at + 4000).min(text.len()));
        let end = (at..=end.min(text.len())).rev().find(|i| text.is_char_boundary(*i)).unwrap_or(at);
        let ids: Vec<String> = LINE.captures_iter(&text[at..end]).map(|c| c[1].to_string()).collect();
        if !ids.is_empty() {
            return Some(ids);
        }
    }
    None
}

/// OBS hasn't run here yet: what it most likely has, from the graphics card's name.
fn guess(gpu: &str) -> Vec<&'static str> {
    let m = |re: &str| regex::Regex::new(&format!("(?i){re}")).unwrap().is_match(gpu);
    let mut ids = vec!["obs_x264", "ffmpeg_svt_av1"];
    if m("nvidia|geforce|rtx|gtx") {
        ids.extend(["obs_nvenc_h264_tex", "obs_nvenc_hevc_tex"]);
        if m(r"rtx\s*[45]0") {
            ids.push("obs_nvenc_av1_tex");
        }
    }
    if m("amd|radeon") {
        ids.extend(["h264_texture_amf", "h265_texture_amf"]);
        if m(r"rx\s*[79]\d{3}") {
            ids.push("av1_texture_amf");
        }
    }
    if m("intel") {
        ids.extend(["obs_qsv11_v2", "obs_qsv11_hevc"]);
        if m("arc") {
            ids.push("obs_qsv11_av1");
        }
    }
    ids
}

/// The encoders to offer: [{ id, family, codec, label, hw }], one per family
/// and codec (the newest id OBS has), hardware first.
pub fn available(obs_dir: &Path, gpu: &str) -> Value {
    let listed = from_obs_log(obs_dir);
    let ids: Vec<String> = listed.clone().unwrap_or_else(|| guess(gpu).into_iter().map(str::to_string).collect());
    let mut out = Vec::new();
    for fam in FAMILY_ORDER {
        let f = family(fam).unwrap();
        for codec in CODECS {
            let Some((_, list)) = f.ids.iter().find(|(c, _)| *c == codec) else { continue };
            if let Some(id) = list.iter().find(|x| ids.iter().any(|i| i == *x)) {
                out.push(json!({ "id": id, "family": fam, "codec": codec, "label": f.label, "hw": f.hw }));
            }
        }
    }
    json!({ "encoders": out, "fromObs": listed.is_some() })
}

/// What the settings page needs for one encoder: its choices and their ranges.
pub fn describe(id: &str) -> Option<Value> {
    let (fam, codec) = by_id(id)?;
    let f = family(fam)?;
    let rate_controls: Vec<Value> = f
        .rc
        .as_array()?
        .iter()
        .map(|p| {
            let mut m = serde_json::Map::new();
            m.insert("value".into(), p[0].clone());
            if let Some(o) = p[1].as_object() {
                for (k, v) in o {
                    m.insert(k.clone(), v.clone());
                }
            }
            Value::Object(m)
        })
        .collect();
    Some(json!({
        "id": id,
        "family": fam,
        "codec": codec,
        "rateControls": rate_controls,
        "qualityMin": f.quality_min,
        "qualityMax": quality_max(fam, codec),
        "presets": presets(fam, codec).as_array().unwrap().iter().map(|p| json!({ "value": p[0], "label": p[1] })).collect::<Vec<_>>(),
        "presetKey": f.preset_key,
        "profiles": profiles(fam, codec),
        "bframes": bframes(fam, codec),
        "bframesKey": f.bframes_key,
        "extras": f.extras,
        "defaults": defaults(fam, codec),
    }))
}

/// The settings OBS gets for an encoder: its defaults with what the user changed.
pub fn settings_for(id: &str, own: &Value) -> Value {
    let Some(d) = describe(id) else { return json!({}) };
    let mut s = d["defaults"].as_object().cloned().unwrap_or_default();
    if let Some(o) = own.as_object() {
        for (k, v) in o {
            s.insert(k.clone(), v.clone());
        }
    }
    let rc = s.get("rate_control").cloned().unwrap_or(Value::Null);
    if !d["rateControls"].as_array().is_some_and(|a| a.iter().any(|r| r["value"] == rc)) {
        s.insert("rate_control".into(), d["defaults"]["rate_control"].clone());
    }
    Value::Object(s)
}

/// Whether a rate control is bitrate-based (the replay buffer is then sized by time, not memory).
pub fn uses_bitrate(id: &str, own: &Value) -> bool {
    let Some(d) = describe(id) else { return false };
    let s = settings_for(id, own);
    d["rateControls"].as_array().and_then(|a| a.iter().find(|r| r["value"] == s["rate_control"])).is_some_and(|r| r["bitrate"] == true)
}
