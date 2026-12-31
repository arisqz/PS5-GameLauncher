// SPDX-License-Identifier: AGPL-3.0-only
//! Activate a tracked game through its desktop. Never guess based on a title.
use super::system::{has, input};
use serde_json::Value;
use std::time::Duration;

async fn cmd(bin: &str, args: &[&str]) -> Option<String> {
    input(bin, args, None, 2).await.ok()
}

fn address(v: &Value) -> Option<&str> {
    let a = v["address"].as_str()?;
    let hex = a.strip_prefix("0x")?;
    (!hex.is_empty() && hex.len() <= 16 && hex.bytes().all(|b| b.is_ascii_hexdigit())).then_some(a)
}

fn hypr_client(list: &Value, pid: u32) -> Option<&str> {
    list.as_array()?
        .iter()
        .filter(|w| {
            w["pid"] == pid && w["mapped"] == true && w["hidden"] != true && address(w).is_some()
        })
        .min_by_key(|w| w["focusHistoryID"].as_u64().unwrap_or(u64::MAX))
        .and_then(address)
}

async fn hypr(pid: u32, close: bool) -> Option<bool> {
    let list: Value = serde_json::from_str(&cmd("hyprctl", &["clients", "-j"]).await?).ok()?;
    let id = hypr_client(&list, pid)?;
    // Only the checked hexadecimal address enters the compositor expression.
    let action = if close { "window.close" } else { "focus" };
    let expr = format!("hl.dispatch(hl.dsp.{action}({{window=\"address:{id}\"}}))");
    let answer = cmd("hyprctl", &["eval", &expr]).await;
    if answer.as_deref().map(str::trim) != Some("ok") {
        let name = if close { "closewindow" } else { "focuswindow" };
        let res = cmd("hyprctl", &["dispatch", name, &format!("address:{id}")]).await?;
        if res.trim() != "ok" {
            return Some(false);
        }
    }
    if close {
        return Some(true);
    }
    for _ in 0..5 {
        let active: Value =
            serde_json::from_str(&cmd("hyprctl", &["activewindow", "-j"]).await?).ok()?;
        if active["pid"] == pid && address(&active) == Some(id) {
            return Some(true);
        }
        tokio::time::sleep(Duration::from_millis(45)).await;
    }
    Some(false)
}

fn sway_node(tree: &Value, pid: u32, focused: bool) -> Option<u64> {
    if tree["pid"] == pid && (!focused || tree["focused"] == true) {
        return tree["id"].as_u64();
    }
    ["nodes", "floating_nodes"]
        .iter()
        .filter_map(|k| tree[*k].as_array())
        .flatten()
        .find_map(|child| sway_node(child, pid, focused))
}

async fn sway_tree() -> Option<Value> {
    serde_json::from_str(&cmd("swaymsg", &["-r", "-t", "get_tree"]).await?).ok()
}

async fn sway(pid: u32, close: bool) -> Option<bool> {
    let id = sway_node(&sway_tree().await?, pid, false)?;
    let op = if close { "kill" } else { "focus" };
    let reply: Value =
        serde_json::from_str(&cmd("swaymsg", &["-r", &format!("[con_id={id}] {op}")]).await?)
            .ok()?;
    if reply[0]["success"] != true {
        return Some(false);
    }
    Some(close || sway_node(&sway_tree().await?, pid, true) == Some(id))
}

async fn x11(pid: u32, close: bool) -> Option<bool> {
    if has("xdotool") {
        let pid = pid.to_string();
        let windows = cmd("xdotool", &["search", "--onlyvisible", "--pid", &pid]).await?;
        let id = windows
            .lines()
            .rev()
            .find(|line| line.parse::<u64>().is_ok())?;
        if close {
            // wmctrl requests WM_DELETE_WINDOW. Avoid XDestroyWindow.
            let hex = format!("0x{:x}", id.parse::<u64>().ok()?);
            cmd("wmctrl", &["-i", "-c", &hex]).await?;
            return Some(true);
        }
        cmd("xdotool", &["windowactivate", "--sync", id]).await?;
        return Some(
            cmd("xdotool", &["getactivewindow", "getwindowpid"])
                .await?
                .trim()
                == pid,
        );
    }
    let list = cmd("wmctrl", &["-lp"]).await?;
    let id = list.lines().find_map(|line| {
        let mut words = line.split_whitespace();
        let id = words.next()?.strip_prefix("0x")?;
        if words.nth(1)?.parse::<u32>().ok()? != pid {
            return None;
        }
        u64::from_str_radix(id, 16).ok()
    })?;
    cmd(
        "wmctrl",
        &["-i", if close { "-c" } else { "-a" }, &format!("0x{id:x}")],
    )
    .await?;
    if close {
        return Some(true);
    }
    for _ in 0..5 {
        let result = cmd("xprop", &["-root", "_NET_ACTIVE_WINDOW"]).await?;
        if result
            .split_whitespace()
            .last()
            .and_then(|s| u64::from_str_radix(s.trim_start_matches("0x"), 16).ok())
            == Some(id)
        {
            return Some(true);
        }
        tokio::time::sleep(Duration::from_millis(45)).await;
    }
    Some(false)
}

pub async fn request(pid: u32, close: bool) -> bool {
    if pid == 0 {
        return false;
    }
    if std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some()
        || std::env::var("XDG_CURRENT_DESKTOP")
            .unwrap_or_default()
            .to_lowercase()
            .contains("hyprland")
    {
        if let Some(ok) = hypr(pid, close).await {
            return ok;
        }
    }
    if std::env::var_os("SWAYSOCK").is_some() {
        if let Some(ok) = sway(pid, close).await {
            return ok;
        }
    }
    x11(pid, close).await.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn only_a_mapped_matching_window_can_receive_focus() {
        let clients = json!([
            {"pid":13,"mapped":true,"address":"0xff"},
            {"pid":7,"mapped":true,"address":"0x7);bad"},
            {"pid":7,"mapped":true,"address":"0x10","hidden":true},
            {"pid":7,"mapped":true,"address":"0x1234","focusHistoryID":4},
            {"pid":7,"mapped":true,"address":"0x5678","focusHistoryID":0}
        ]);
        assert_eq!(hypr_client(&clients, 7), Some("0x5678"));
        assert_eq!(hypr_client(&clients, 5), None);
        let tree = json!({"nodes":[{"floating_nodes":[{"id":42,"pid":7,"focused":true}]}]});
        assert_eq!(sway_node(&tree, 7, true), Some(42));
        assert_eq!(sway_node(&tree, 6, false), None);
    }
}
