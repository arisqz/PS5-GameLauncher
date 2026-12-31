// SPDX-License-Identifier: AGPL-3.0-only
//! NetworkManager. Passwords go to stdin only, never command arguments or logs.
use super::system::{input, run, valid_mac, Answer};
use serde_json::{json, Value};

fn fields(line: &str) -> Vec<String> {
    let mut out = vec![];
    let mut field = String::new();
    let mut escape = false;
    for ch in line.chars() {
        if escape {
            field.push(ch);
            escape = false
        } else if ch == '\\' {
            escape = true
        } else if ch == ':' {
            out.push(std::mem::take(&mut field))
        } else {
            field.push(ch)
        }
    }
    out.push(field);
    out
}
async fn devices() -> Result<Vec<Vec<String>>, String> {
    let text = run("nmcli", &["-t", "-f", "DEVICE,TYPE,STATE,CON-UUID", "device", "status"]).await?;
    Ok(text.lines().map(fields).filter(|r| r.len() == 4).collect())
}
pub async fn status() -> Answer {
    let info = devices().await?;
    let conn = info.iter().find(|r| r[2].starts_with("connected") && r[1] != "loopback");
    let level = match run("nmcli", &["-t", "networking", "connectivity"]).await?.as_str() {
        "full" => "internet",
        "limited" | "portal" => "limited",
        _ if conn.is_some() => "local",
        "none" => "offline",
        _ => "unknown",
    };
    Ok(json!({"level":level,"kind":conn.map(|r|&r[1])}))
}
fn networks(text: &str, saved: &[(String, String)], active: &str) -> Vec<Value> {
    let mut list = Vec::<Value>::new();
    for row in text.lines().map(fields) {
        let [in_use, bssid, name, signal, security] = row.as_slice() else {
            continue;
        };
        if name.is_empty() || !valid_mac(bssid) {
            continue;
        }
        let connected = in_use == "*";
        let profile = saved.iter().find(|(uuid, ssid)| ssid == name && (!connected || uuid == active));
        let auth = if security.is_empty() || security == "--" {
            "open"
        } else if security.contains("802.1X") || security.contains("WEP") {
            "other"
        } else if security.contains("WPA3") {
            "WPA3SAE"
        } else if security.contains("WPA") {
            "WPA2PSK"
        } else {
            "other"
        };
        let item = json!({"name":name,"profile":profile.map(|p|&p.0),"key":bssid,"available":true,"saved":profile.is_some(),"connected":connected,"auth":auth,"connectable":true,"signal":signal.parse::<u32>().unwrap_or(0)});
        if let Some(old) = list.iter_mut().find(|r| r["name"] == *name && r["auth"] == auth) {
            if connected || (old["connected"] != true && old["signal"].as_u64() < item["signal"].as_u64()) {
                *old = item
            }
        } else {
            list.push(item)
        }
    }
    for (uuid, ssid) in saved {
        if !list.iter().any(|r| r["profile"] == *uuid) {
            list.push(json!({"name":ssid,"profile":uuid,"key":uuid,"available":false,"saved":true,"connected":false}))
        }
    }
    list
}
async fn saved_profiles() -> Result<Vec<(String, String)>, String> {
    let text = run("nmcli", &["-t", "-f", "UUID,TYPE", "connection", "show"]).await?;
    let mut list = vec![];
    for row in text
        .lines()
        .map(fields)
        .filter(|r| matches!(r.get(1).map(String::as_str), Some("802-11-wireless" | "wifi")))
    {
        if let Ok(ssid) = run(
            "nmcli",
            &[
                "--escape",
                "no",
                "-g",
                "802-11-wireless.ssid",
                "connection",
                "show",
                "uuid",
                &row[0],
            ],
        )
        .await
        {
            list.push((row[0].clone(), ssid))
        }
    }
    Ok(list)
}
pub async fn wifi(v: &Value) -> Answer {
    let op = v["op"].as_str().unwrap_or("");
    let devs: Vec<_> = devices().await?.into_iter().filter(|d| d[1] == "wifi").collect();
    if devs.is_empty() && matches!(op, "scan" | "list") {
        return Ok(json!([]));
    }
    let saved = saved_profiles().await?;
    let mut out = vec![];
    for dev in devs {
        let iface = &dev[0];
        if !matches!(op, "list" | "scan") && v["adapter"] != *iface {
            continue;
        }
        let text = input(
            "nmcli",
            &[
                "-t",
                "-f",
                "IN-USE,BSSID,SSID,SIGNAL,SECURITY",
                "device",
                "wifi",
                "list",
                "ifname",
                iface,
                "--rescan",
                if op == "scan" { "yes" } else { "no" },
            ],
            None,
            20,
        )
        .await?;
        let rows = networks(&text, &saved, &dev[3]);
        if matches!(op, "list" | "scan") {
            out.push(json!({"id":iface,"name":iface,"networks":rows,"warning":if dev[2]=="unavailable"{Some("Enable Wi-Fi in your desktop settings.")}else{None}}));
            continue;
        }
        let row = rows
            .iter()
            .find(|r| r["key"] == v["key"] && r["profile"] == v["profile"])
            .ok_or("Wi-Fi list changed. Scan again.")?;
        let uuid = row["profile"].as_str();
        match op {
            "disconnect" if row["connected"] == true => {
                run("nmcli", &["device", "disconnect", iface]).await?;
            }
            "forget" => {
                run("nmcli", &["connection", "delete", "uuid", uuid.ok_or("Network is not saved.")?]).await?;
            }
            "connect" if row["available"] == true => {
                if let Some(id) = uuid {
                    input(
                        "nmcli",
                        &["--wait", "35", "connection", "up", "uuid", id, "ifname", iface],
                        None,
                        40,
                    )
                    .await?;
                } else {
                    let bssid = row["key"].as_str().ok_or("Missing access point")?;
                    let pw = if row["auth"] == "open" {
                        None
                    } else {
                        Some(v["password"].as_str().ok_or("A password is required.")?)
                    };
                    input(
                        "nmcli",
                        &["--ask", "--wait", "35", "device", "wifi", "connect", bssid, "ifname", iface],
                        pw,
                        40,
                    )
                    .await?;
                }
            }
            _ => return Err("Unsupported Wi-Fi action.".into()),
        }
        return Ok(json!(true));
    }
    if !matches!(op, "scan" | "list") {
        return Err("Wi-Fi adapter unavailable.".into());
    }
    Ok(json!(out))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn escaped_ssid_and_saved_profiles() {
        let n = networks(
            "*:00\\:aa\\:11\\:22\\:33\\:44:my\\:wifi:60:WPA2\n:00\\:aa\\:11\\:22\\:33\\:55:my\\:wifi:95:WPA2",
            &[("a".into(), "my:wifi".into()), ("b".into(), "Other".into())],
            "a",
        );
        assert_eq!(n.len(), 2);
        assert_eq!(n[0]["profile"], "a");
        assert_eq!(n[0]["signal"], 60);
        assert_eq!(n[1]["available"], false);
    }
}
