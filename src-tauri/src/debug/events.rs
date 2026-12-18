//! Use categories instead of raw errors, paths, command arguments or device names.
use super::*;

pub(super) fn category(error: &str) -> &'static str {
    let lower = error.to_ascii_lowercase();
    for (needle, label) in [
        ("timed out", "timeout"),
        ("timeout", "timeout"),
        ("denied", "access-denied"),
        ("not found", "not-found"),
        ("not available", "unavailable"),
        ("unavailable", "unavailable"),
        ("exited", "exited"),
        ("crashing", "crash"),
        ("cancel", "cancelled"),
        ("invalid", "invalid"),
        ("disconnect", "disconnected"),
        ("not connected", "disconnected"),
        ("not running", "not-running"),
        ("not installed", "missing-installation"),
        ("unsupported", "unsupported"),
        ("refused", "refused"),
        ("not supported", "unsupported"),
        ("failed to decode", "decode"),
        ("network", "network"),
        ("disk", "storage"),
        ("permission", "access-denied"),
        ("stopped", "stopped"),
    ] {
        if lower.contains(needle) {
            return label;
        }
    }
    "other"
}

pub fn failure(source: &str, operation: &str, error: &str) {
    if on() {
        let os_code = error
            .split_once("(os error ")
            .and_then(|(_, tail)| tail.split_once(')')?.0.parse::<i32>().ok());
        note(
            "error",
            json!({"component": source, "operation":operation,"category":category(error), "osCode":os_code}),
        );
    }
}

pub fn http(service: &str, status: u16) {
    if on() {
        note(
            "network",
            json!({"service":service, "status":status, "ok": status<400, "limited":status==429}),
        );
    }
}
pub fn network_error(service: &str, e: &reqwest::Error) {
    if on() {
        let kind = if e.is_timeout() {
            "timeout"
        } else if e.is_connect() {
            "connection"
        } else if e.is_body() {
            "body"
        } else {
            "request"
        };
        note("network", json!({"service":service,"category":kind,"ok":false}));
    }
}
pub fn cache(result: &str) {
    if on() {
        note(
            "cache",
            json!({"result":result, "ok": !matches!(result, "write-failed"|"undersized"|"invalid-content-type")}),
        );
    }
}

pub(super) fn audio(data: &Value) -> Value {
    let devices = data.as_array();
    let default = devices.and_then(|a| a.iter().find(|d| d["default"] == true));
    let kind = default.map(|d| {
        let name = format!("{} {} {}", d["name"], d["desc"], d["adapter"]).to_ascii_lowercase();
        ["bluetooth", "hdmi", "usb", "headphone", "headset", "speaker", "display", "digital"]
            .into_iter()
            .find(|k| name.contains(k))
            .unwrap_or("other")
    });
    json!({"outputs":devices.map(Vec::len),"defaultTypeHint":kind})
}

pub fn helper(cmd: &str, result: &Result<Value, String>) {
    let data = match result {
        Err(e) => return failure("helper", cmd, e),
        Ok(v) => v,
    };
    match cmd {
        "bt" | "btScan" | "btScanResults" => {
            let devices: Vec<_> = data["devices"]
                .as_array()
                .into_iter()
                .flatten()
                .take(32)
                .map(|v| json!({"kind":v["kind"], "le":v["le"], "connected":v["connected"],"audio":v["audio"]}))
                .collect();
            note("bluetooth", json!({"enabled":data["on"],"devices":devices}));
        }
        "audioOutputs" => note("audio", audio(data)),
        "btPair" | "btConnect" | "btDisconnect" | "btUnpair" | "btRadio" | "setAudioOutput" | "focusProc" | "focusWindow" => {
            note(
                "helper",
                json!({"operation":cmd,"ok":data!=false && data.get("error").is_none_or(Value::is_null)}),
            );
        }
        "passthrough" | "passthroughConfig" | "passthroughMute" => {
            note(
                "controller",
                json!({"operation":cmd,"enabled":data["enabled"],"muted":data["muted"],
                "output":data["xboxOutput"],"slot":data["xboxSlot"],"error":data["error"].as_str().map(category)}),
            );
        }
        _ => {}
    }
}

pub(super) fn select(v: &Value, fields: &[&str]) -> Value {
    Value::Object(fields.iter().filter_map(|&k| v.get(k).map(|x| (k.to_string(), x.clone()))).collect())
}

pub(super) async fn controllers(app: &AppHandle) -> Value {
    let mut result = crate::controller::diagnostic_layouts(app);
    let status = match launcher(app).system.request("diagnosticPads", json!({}), 2500).await {
        Ok(v) => v,
        Err(e) => {
            result["helperFailure"] = json!(category(&e));
            return result;
        }
    };
    let mut snapshot = select(
        &status,
        &[
            "enabled",
            "muted",
            "devices",
            "hidhide",
            "viiper",
            "xbox",
            "xboxOutput",
            "xboxSlot",
            "xboxReclaiming",
            "emulation",
            "hiddenXboxCount",
            "inverse",
        ],
    );
    snapshot["error"] = json!(status["error"].as_str().map(category));
    snapshot["xinputSlots"] = status["xinputSlots"].clone();
    for field in ["pads", "routes"] {
        let pads: Vec<_> = status[field]
            .as_array()
            .into_iter()
            .flatten()
            .map(|p| {
                select(
                    p,
                    &["kind", "bluetooth", "gameOutputs", "states", "failed", "physicalSlot", "virtualSlot"],
                )
            })
            .collect();
        snapshot[field] = Value::Array(pads);
    }
    result["passthrough"] = snapshot;
    result["slotBase"] = json!(0);
    result
}

pub(super) fn capture(app: &AppHandle) -> Value {
    let state = crate::obs::public_state(app);
    let mut out = select(&state, &["enabled", "installed", "status", "replay", "recording", "hooked", "version"]);
    out["error"] = json!(state["error"].as_str().map(category));
    let encoders = crate::obs::encoder_list(app);
    out["available"] = Value::Array(
        encoders["encoders"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|v| select(v, &["id", "codec", "hw"]))
            .collect(),
    );
    out
}

pub(super) fn window(app: &AppHandle) -> Value {
    let front = winapi::foreground_hwnd();
    let owner = if front == 0 {
        "none"
    } else if front == crate::games::main_hwnd(app) {
        "main"
    } else if front == crate::overlay::hwnd(app) {
        "overlay"
    } else {
        "external"
    };
    json!({"foreground":owner,"overlay":crate::overlay::visible(app),"mode":crate::overlay::mode(app),
        "minimized":crate::games::main_minimized(app),"asleep":crate::games::asleep(app)})
}
