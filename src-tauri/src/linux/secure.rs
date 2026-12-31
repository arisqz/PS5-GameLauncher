// SPDX-License-Identifier: AGPL-3.0-only
//! Optional Web API keys live in the user's Secret Service keyring. JSON
//! stores only a random lookup handle. No plaintext fallback.
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::process::{Command, Stdio};

pub fn seal(value: &str) -> Result<Value, String> {
    let mut bytes = [0u8; 16];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut bytes))
        .map_err(|e| e.to_string())?;
    let id = format!("{:032x}", u128::from_ne_bytes(bytes));
    let err = "Unlock your Secret Service keyring and install secret-tool to save API keys.";
    let mut child = Command::new("secret-tool")
        .args(["store", "--label=PS5 Game Launcher", "ps5gl-id", &id])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .map_err(|_| err)?;
    let sent = child.stdin.take().unwrap().write_all(value.as_bytes());
    if !child.wait().is_ok_and(|s| s.success()) || sent.is_err() {
        return Err(err.into());
    }
    Ok(json!({"enc":"secret-service","id":id}))
}
fn handle(key: &Value) -> Option<&str> {
    if key["enc"] != "secret-service" {
        return None;
    }
    let id = key["id"].as_str()?;
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(id)
}
pub fn replace(key: &mut Value, value: &str) -> Result<(), String> {
    let new = seal(value)?;
    clear(key);
    *key = new;
    Ok(())
}
pub fn clear(key: &Value) {
    if let Some(id) = handle(key) {
        let _ = Command::new("secret-tool").args(["clear", "ps5gl-id", id]).status();
    }
}
pub fn open(key: &Value) -> Option<String> {
    let id = handle(key)?;
    let out = Command::new("secret-tool").args(["lookup", "ps5gl-id", id]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8(out.stdout).ok()?.trim_end().to_owned())
}
pub fn clipboard_text() -> String {
    for (name, args) in [
        ("wl-paste", &["--no-newline"][..]),
        ("xclip", &["-selection", "clipboard", "-out"][..]),
    ] {
        if let Ok(out) = Command::new(name).args(args).output() {
            if out.status.success() {
                return String::from_utf8_lossy(&out.stdout).into_owned();
            }
        }
    }
    String::new()
}
