//! Windows connectivity and Native Wi-Fi. All requests run on demand off the UI thread.
//! Never pass credentials through a process command line, settings, telemetry or a file.
use serde_json::{json, Value};
use std::{ptr, thread, time::Duration};
use windows::{
    core::{GUID, PCWSTR},
    Networking::Connectivity::{NetworkConnectivityLevel, NetworkInformation},
    Win32::{Foundation::HANDLE, NetworkManagement::WiFi::*},
};

type Result<T> = std::result::Result<T, String>;

pub fn status() -> Value {
    let Ok(profile) = NetworkInformation::GetInternetConnectionProfile() else {
        return json!({"level":"offline"});
    };
    let level = match profile.GetNetworkConnectivityLevel() {
        Ok(NetworkConnectivityLevel::InternetAccess) => "internet",
        Ok(NetworkConnectivityLevel::ConstrainedInternetAccess) => "limited",
        Ok(NetworkConnectivityLevel::LocalAccess) => "local",
        Ok(_) => "offline",
        Err(_) => "unknown",
    };
    let kind = match profile.NetworkAdapter().and_then(|a| a.IanaInterfaceType()) {
        Ok(6) => "ethernet",
        Ok(71) => "wifi",
        _ => "other",
    };
    json!({"level":level, "kind":kind})
}

fn check(code: u32) -> Result<()> {
    match code {
        0 => Ok(()),
        5 => Err("Access denied. Check Windows location permissions for desktop apps and your network policy.".into()),
        1062 | 1060 => Err("The Windows WLAN AutoConfig service is unavailable.".into()),
        0x80342002 => Err("Wi-Fi is off. Turn it on in Windows Settings.".into()),
        _ => Err(format!("Windows Wi-Fi error {code}.")),
    }
}

struct Client(HANDLE);
impl Drop for Client {
    fn drop(&mut self) {
        unsafe {
            WlanCloseHandle(self.0, None);
        }
    }
}

// Native Wifi allocates each variable-length array in one block. Copy out
// the inline tail before freeing it, including on an empty scan.
struct Allocation<T>(*mut T);
impl<T> Drop for Allocation<T> {
    fn drop(&mut self) {
        unsafe {
            WlanFreeMemory(self.0.cast());
        }
    }
}

macro_rules! list {
    ($ty:ty, $field:ident, $fetch:expr) => {{
        let mut p: *mut $ty = ptr::null_mut();
        check(($fetch)(&mut p))?;
        if p.is_null() {
            return Err("Missing Windows Wi-Fi list.".into());
        }
        let _owned = Allocation(p);
        let count = (*p).dwNumberOfItems as usize;
        std::slice::from_raw_parts(ptr::addr_of!((*p).$field).cast::<_>(), count).to_vec()
    }};
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}
fn name(data: &[u16]) -> String {
    String::from_utf16_lossy(&data[..data.iter().position(|&x| x == 0).unwrap_or(data.len())])
}
fn ssid(s: &DOT11_SSID) -> &[u8] {
    &s.ucSSID[..(s.uSSIDLength as usize).min(s.ucSSID.len())]
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02X}")).collect()
}
fn xml(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}
fn security(n: &WLAN_AVAILABLE_NETWORK) -> &'static str {
    match (n.dot11DefaultAuthAlgorithm, n.dot11DefaultCipherAlgorithm) {
        (DOT11_AUTH_ALGO_80211_OPEN, DOT11_CIPHER_ALGO_NONE) if !n.bSecurityEnabled.as_bool() => {
            "open"
        }
        (DOT11_AUTH_ALGO_RSNA_PSK, DOT11_CIPHER_ALGO_CCMP) => "WPA2PSK",
        (DOT11_AUTH_ALGO_WPA3_SAE, DOT11_CIPHER_ALGO_CCMP) => "WPA3SAE",
        _ => "other",
    }
}

fn temporary_profile(n: &WLAN_AVAILABLE_NETWORK, password: &str) -> Result<(String, String)> {
    let auth = security(n);
    let bytes = ssid(&n.dot11Ssid);
    let title = std::str::from_utf8(bytes).map_err(|_| "Use Windows Settings for this network.")?;
    if title.is_empty() || title.chars().any(char::is_control) || auth == "other" {
        return Err("Use Windows Settings for this network.".into());
    }
    let (cipher, key) = if auth == "open" {
        if !password.is_empty() {
            return Err("Network security changed. Scan again.".into());
        }
        ("none", String::new())
    } else {
        let kind = if auth == "WPA2PSK"
            && password.len() == 64
            && password.bytes().all(|c| c.is_ascii_hexdigit())
        {
            "networkKey"
        } else if (8..=63).contains(&password.len())
            && password.bytes().all(|c| (32..=126).contains(&c))
        {
            "passPhrase"
        } else {
            return Err(
                "Use 8 to 63 printable ASCII characters or connect in Windows Settings.".into(),
            );
        };
        ("AES",format!("<sharedKey><keyType>{kind}</keyType><protected>false</protected><keyMaterial>{}</keyMaterial></sharedKey>", xml(password)))
    };
    let profile = format!(
        r#"<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1"><name>{}</name><SSIDConfig><SSID><hex>{}</hex></SSID></SSIDConfig><connectionType>ESS</connectionType><connectionMode>manual</connectionMode><MSM><security><authEncryption><authentication>{auth}</authentication><encryption>{cipher}</encryption><useOneX>false</useOneX></authEncryption>{key}</security></MSM></WLANProfile>"#,
        xml(title),
        hex(bytes)
    );
    Ok((title.to_owned(), profile))
}

impl Client {
    fn open() -> Result<Self> {
        let mut h = HANDLE::default();
        unsafe {
            check(WlanOpenHandle(2, None, &mut 0, &mut h))?;
        }
        Ok(Self(h))
    }

    fn interfaces(&self) -> Result<Vec<WLAN_INTERFACE_INFO>> {
        unsafe {
            Ok(list!(WLAN_INTERFACE_INFO_LIST, InterfaceInfo, |out| {
                WlanEnumInterfaces(self.0, None, out)
            }))
        }
    }

    fn available(&self, id: &GUID) -> Result<Vec<WLAN_AVAILABLE_NETWORK>> {
        unsafe {
            Ok(list!(WLAN_AVAILABLE_NETWORK_LIST, Network, |out| {
                WlanGetAvailableNetworkList(self.0, id, 0, None, out)
            }))
        }
    }

    fn saved(&self, id: &GUID) -> Result<Vec<WLAN_PROFILE_INFO>> {
        unsafe {
            Ok(list!(WLAN_PROFILE_INFO_LIST, ProfileInfo, |out| {
                WlanGetProfileList(self.0, id, None, out)
            }))
        }
    }

    fn current(&self, id: &GUID) -> Result<Option<WLAN_CONNECTION_ATTRIBUTES>> {
        unsafe {
            let mut p = ptr::null_mut();
            let mut size = 0;
            let code = WlanQueryInterface(
                self.0,
                id,
                wlan_intf_opcode_current_connection,
                None,
                &mut size,
                &mut p,
                None,
            );
            if code == 5023 {
                return Ok(None);
            } // ERROR_INVALID_STATE while disconnected
            check(code)?;
            if p.is_null() {
                return Ok(None);
            }
            let _owned = Allocation(p);
            if size < std::mem::size_of::<WLAN_CONNECTION_ATTRIBUTES>() as u32 {
                return Ok(None);
            }
            Ok(Some(*p.cast::<WLAN_CONNECTION_ATTRIBUTES>()))
        }
    }

    fn connect(&self, id: &GUID, n: &WLAN_AVAILABLE_NETWORK, password: &str) -> Result<()> {
        if !n.bNetworkConnectable.as_bool() {
            return Err("Windows cannot connect to this network.".into());
        }
        let (mode, title, profile) = if n.dwFlags & WLAN_AVAILABLE_NETWORK_HAS_PROFILE != 0 {
            let title = name(&n.strProfileName);
            (wlan_connection_mode_profile, title.clone(), title)
        } else {
            let (title, profile) = temporary_profile(n, password)?;
            (wlan_connection_mode_temporary_profile, title, profile)
        };
        let data = wide(&profile);
        let params = WLAN_CONNECTION_PARAMETERS {
            wlanConnectionMode: mode,
            strProfile: PCWSTR(data.as_ptr()),
            dot11BssType: dot11_BSS_type_infrastructure,
            ..Default::default()
        };
        unsafe {
            check(WlanConnect(self.0, id, &params, None))?;
        }
        // WlanConnect only queues the request. Verify the actual network before
        // asking Windows to persist a new per-user profile without overwriting.
        for _ in 0..50 {
            thread::sleep(Duration::from_millis(400));
            let Some(cur) = self.current(id)? else {
                continue;
            };
            if cur.isState != wlan_interface_state_connected
                || ssid(&cur.wlanAssociationAttributes.dot11Ssid) != ssid(&n.dot11Ssid)
            {
                continue;
            }
            if mode == wlan_connection_mode_profile {
                if name(&cur.strProfileName) == title {
                    return Ok(());
                }
                continue;
            }
            if cur.wlanConnectionMode != mode
                || cur.wlanSecurityAttributes.dot11AuthAlgorithm != n.dot11DefaultAuthAlgorithm
            {
                continue;
            }
            let title = wide(&title);
            let flags = WLAN_PROFILE_USER
                | WLAN_PROFILE_CONNECTION_MODE_SET_BY_CLIENT
                | WLAN_PROFILE_CONNECTION_MODE_AUTO;
            let code = unsafe {
                WlanSaveTemporaryProfile(
                    self.0,
                    id,
                    PCWSTR(title.as_ptr()),
                    PCWSTR::null(),
                    flags,
                    false,
                    None,
                )
            };
            return if code == 0 {
                Ok(())
            } else {
                Err("Connected for this session. Windows could not save the profile.".into())
            };
        }
        Err("Could not connect. Check the password and signal, then try again.".into())
    }

    fn rows(&self, id: &GUID) -> Result<Vec<Value>> {
        let saved = self.saved(id)?;
        let mut rows = Vec::new();
        for n in self.available(id)? {
            if n.dot11BssType != dot11_BSS_type_infrastructure || n.dot11Ssid.uSSIDLength == 0 {
                continue;
            }
            let profile = name(&n.strProfileName);
            let bytes = ssid(&n.dot11Ssid);
            rows.push(json!({
                "key":network_id(&n),"name":String::from_utf8_lossy(bytes),"profile":profile,
                "saved":n.dwFlags & WLAN_AVAILABLE_NETWORK_HAS_PROFILE != 0,
                "connected":n.dwFlags & WLAN_AVAILABLE_NETWORK_CONNECTED != 0,
                "signal":n.wlanSignalQuality,"auth":security(&n),"available":true,
                "connectable":n.bNetworkConnectable.as_bool(),
            }));
        }
        for item in saved {
            let profile = name(&item.strProfileName);
            let managed = item.dwFlags & WLAN_PROFILE_GROUP_POLICY != 0;
            if let Some(row) = rows.iter_mut().find(|r| r["profile"] == profile) {
                row["managed"] = json!(managed);
            } else {
                rows.push(json!({"name":profile,"profile":profile,"saved":true,"available":false,"managed":managed}));
            }
        }
        Ok(rows)
    }
}

fn network_id(n: &WLAN_AVAILABLE_NETWORK) -> String {
    format!(
        "{}:{}:{}:{}",
        hex(ssid(&n.dot11Ssid)),
        n.dot11DefaultAuthAlgorithm.0,
        n.dot11DefaultCipherAlgorithm.0,
        name(&n.strProfileName)
    )
}

pub fn wifi(request: Value) -> Result<Value> {
    let client = Client::open()?;
    let adapters = client.interfaces()?;
    let get = |key: &str| request[key].as_str().unwrap_or("");
    let op = get("op");
    if op == "list" || op == "scan" {
        let mut data = Vec::new();
        let scans: Vec<_> = adapters
            .iter()
            .map(|a| {
                if op == "scan" {
                    check(unsafe { WlanScan(client.0, &a.InterfaceGuid, None, None, None) })
                } else {
                    Ok(())
                }
            })
            .collect();
        // Windows refreshes its network list asynchronously. Keep the cached
        // list usable while the adapter completes the scan.
        if op == "scan" && scans.iter().any(|r| r.is_ok()) {
            thread::sleep(Duration::from_secs(4));
        }
        for (a, scan) in adapters.iter().zip(scans) {
            let id = a.InterfaceGuid;
            let mut adapter =
                json!({"id":format!("{id:?}"),"name":name(&a.strInterfaceDescription)});
            if let Err(message) = scan {
                adapter["warning"] = json!(message);
            }
            match client.rows(&id) {
                Ok(rows) => adapter["networks"] = json!(rows),
                Err(message) => adapter["error"] = json!(message),
            }
            data.push(adapter);
        }
        return Ok(json!(data));
    }
    let a = adapters
        .iter()
        .find(|a| format!("{:?}", a.InterfaceGuid) == get("adapter"))
        .ok_or("Wi-Fi adapter unavailable.")?;
    let id = &a.InterfaceGuid;
    if op == "forget" {
        let saved = client.saved(id)?;
        let profile = saved
            .iter()
            .find(|p| {
                name(&p.strProfileName) == get("profile")
                    && p.dwFlags & WLAN_PROFILE_GROUP_POLICY == 0
            })
            .ok_or("This network cannot be forgotten.")?;
        unsafe {
            check(WlanDeleteProfile(
                client.0,
                id,
                PCWSTR(profile.strProfileName.as_ptr()),
                None,
            ))?;
        }
    } else {
        let list = client.available(id)?;
        let n = list
            .iter()
            .find(|n| {
                network_id(n) == get("key") && n.dot11BssType == dot11_BSS_type_infrastructure
            })
            .ok_or("Network changed. Scan again.")?;
        match op {
            "connect" => client.connect(id, n, get("password"))?,
            "disconnect" if n.dwFlags & WLAN_AVAILABLE_NETWORK_CONNECTED != 0 => unsafe {
                check(WlanDisconnect(client.0, id, None))?;
                for _ in 0..12 {
                    thread::sleep(Duration::from_millis(250));
                    if !client.current(id)?.is_some_and(|c| {
                        ssid(&c.wlanAssociationAttributes.dot11Ssid) == ssid(&n.dot11Ssid)
                    }) {
                        return Ok(Value::Null);
                    }
                }
                return Err("Windows is still connected. Check Wi-Fi settings.".into());
            },
            _ => return Err("Network changed. Scan again.".into()),
        }
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn temporary_profiles_preserve_literal_ssid_and_key() {
        let mut n = WLAN_AVAILABLE_NETWORK::default();
        n.dot11Ssid.uSSIDLength = 4;
        n.dot11Ssid.ucSSID[..4].copy_from_slice(b"A&<>");
        n.dot11DefaultAuthAlgorithm = DOT11_AUTH_ALGO_80211_OPEN;
        let (_, open) = temporary_profile(&n, "").unwrap();
        assert!(
            open.contains("41263C3E")
                && open.contains("A&amp;&lt;&gt;")
                && !open.contains("sharedKey")
        );
        assert!(temporary_profile(&n, "password").is_err());
        n.dot11DefaultAuthAlgorithm = DOT11_AUTH_ALGO_RSNA_PSK;
        n.dot11DefaultCipherAlgorithm = DOT11_CIPHER_ALGO_CCMP;
        let id = network_id(&n);
        assert!(temporary_profile(&n, "short").is_err());
        let (_, wpa) = temporary_profile(&n, " A&<>BCD ").unwrap();
        assert!(wpa.contains("> A&amp;&lt;&gt;BCD </keyMaterial>") && wpa.contains("WPA2PSK"));
        n.dot11DefaultAuthAlgorithm = DOT11_AUTH_ALGO_WPA3_SAE;
        assert_ne!(id, network_id(&n));
        assert!(temporary_profile(&n, "password")
            .unwrap()
            .1
            .contains("WPA3SAE"));
        n.dot11DefaultAuthAlgorithm = DOT11_AUTH_ALGO_RSNA;
        assert!(temporary_profile(&n, "password").is_err());
    }

    #[test]
    #[ignore = "read-only smoke test of Windows networking on this host"]
    fn read_status_and_adapters() {
        println!("Status: {}", status());
        match Client::open().and_then(|c| c.interfaces()) {
            Ok(adapters) => println!("Adapters: {}", adapters.len()),
            Err(e) => println!("{e}"),
        }
    }
}
