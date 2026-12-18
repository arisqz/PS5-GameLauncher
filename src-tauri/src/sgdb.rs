//! SteamGridDB (port of main/sgdb.js): browsing in the artwork picker, and
//! the lookups behind the automatic artwork (metadata::sgdb_candidates).
//!
//! The user's own key comes first (Settings › Library › Artwork, or picked
//! up by the first-time setup from SteamGridDB's API page). Without one the
//! launcher uses its built-in access: a small Cloudflare Worker
//! (cloudflare/sgdb-proxy) that holds a key, so nobody has to make one.

use serde_json::{json, Value};
use std::{path::Path, sync::LazyLock, time::Duration};
use sha2::{Digest, Sha256};

const API: &str = "https://www.steamgriddb.com/api/v2";

/// The built-in access: the Worker's address, without a trailing slash
/// (e.g. "https://ps5-launcher-sgdb.example.workers.dev"). Empty = none, and
/// SteamGridDB then needs the user's own key. PS5L_SGDB_PROXY overrides it.
const PROXY: &str = "https://ps5-launcher-sgdb.ps5gamelauncher.workers.dev";

/// How the launcher gets to SteamGridDB.
pub enum Access {
    /// The user's own API key, straight to SteamGridDB.
    Key(String),
    /// The built-in Worker (its address).
    Proxy(String),
}

/// The user's key (None when there is none).
fn key_for(user_key: &str) -> Option<String> {
    let k = user_key.trim();
    (!k.is_empty()).then(|| k.to_string())
}

/// The built-in Worker's address, if this build has one.
pub fn proxy() -> Option<String> {
    static P: LazyLock<Option<String>> = LazyLock::new(|| {
        let env = std::env::var("PS5L_SGDB_PROXY").ok().filter(|v| !v.trim().is_empty());
        valid_proxy(env.as_deref().unwrap_or(PROXY))
    });
    P.clone()
}

fn valid_proxy(s: &str) -> Option<String> {
    let s = s.trim().trim_end_matches('/');
    let u = tauri::Url::parse(s).ok()?;
    let local = matches!(u.host_str(), Some("127.0.0.1" | "localhost"));
    let ok = (u.scheme() == "https" || (u.scheme() == "http" && local)) && u.username().is_empty() && u.password().is_none() && u.query().is_none() && u.fragment().is_none();
    ok.then(|| s.to_string())
}

/// The user's key if there is one, else the built-in access (None: neither).
pub fn access(user_key: &str) -> Option<Access> {
    key_for(user_key).map(Access::Key).or_else(|| proxy().map(Access::Proxy))
}

fn type_for(kind: &str) -> Result<&'static str, String> {
    match kind {
        "grid" | "capsule" => Ok("grids"),
        "hero" => Ok("heroes"),
        "logo" => Ok("logos"),
        _ => Err("Unsupported artwork type.".into()),
    }
}

pub(crate) fn asset_url(v: &Value) -> Option<String> {
    let u = tauri::Url::parse(v.as_str()?).ok()?;
    let host = u.host_str()?.to_lowercase();
    let cdn = host.strip_prefix("cdn").and_then(|r| r.strip_suffix(".steamgriddb.com")).is_some_and(|d| d.chars().all(|c| c.is_ascii_digit()));
    (u.scheme() == "https" && cdn && u.username().is_empty() && u.password().is_none()).then(|| u.to_string())
}

fn positive_id(v: &Value) -> Result<i64, String> {
    let n = crate::util::num(v);
    if n.fract() != 0.0 || n <= 0.0 || n > 9007199254740991.0 || !(v.is_number() || v.is_string()) {
        return Err("Invalid SteamGridDB ID.".into());
    }
    Ok(n as i64)
}

const LOAD_FAILED: &str = "SteamGridDB could not load this item. Please try again.";

/// GET an API endpoint ("/games/steam/620"); its `data` on success. `retries`:
/// how often to wait and try again when SteamGridDB (or the Worker's limit)
/// says it's busy. Background work waits longer than the picker does.
pub async fn get(access: &Access, endpoint: &str, retries: u32) -> Result<Value, String> {
    let mut attempt = 0;
    loop {
        let req = match access {
            Access::Key(key) => crate::metadata::client().get(format!("{API}{endpoint}")).bearer_auth(key.trim()),
            Access::Proxy(base) => crate::metadata::client().get(format!("{base}/api/v2{endpoint}")),
        };
        let res = req
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .inspect(|r| crate::debug::http("sgdb", r.status().as_u16()))
            .inspect_err(|e| crate::debug::network_error("sgdb", e))
            .map_err(|_| "Could not reach SteamGridDB. Check your connection and try again.".to_string())?;
        let status = res.status().as_u16();
        if status == 429 && attempt < retries {
            attempt += 1;
            let after = res.headers().get(reqwest::header::RETRY_AFTER).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok()).unwrap_or(5);
            let cap = if retries > 1 { 20 } else { 4 };
            tokio::time::sleep(Duration::from_secs(after.clamp(1, cap))).await;
            continue;
        }
        match (access, status) {
            (Access::Key(_), 401 | 403) => return Err("SteamGridDB rejected the API key. Check it in Settings.".into()),
            (Access::Proxy(_), 401 | 403 | 502 | 503) => return Err("The launcher’s SteamGridDB access isn’t working right now. Try again later, or add your own API key in Settings.".into()),
            (_, 429) => return Err("SteamGridDB is busy. Please wait a moment and try again.".into()),
            (_, s) if !(200..300).contains(&s) => return Err(LOAD_FAILED.into()),
            _ => {}
        }
        let j: Value = res.json().await.map_err(|_| LOAD_FAILED.to_string())?;
        if !crate::util::truthy(&j["success"]) {
            return Err(LOAD_FAILED.into());
        }
        return Ok(j["data"].clone());
    }
}

const HOUR: Duration = Duration::from_secs(3600);
const MAX_AGE: Duration = Duration::from_secs(7 * 86400);
const MAX_BYTES: u64 = 512 * 1024;

// Keep proxy data separate from downloaded images so a bulk artwork refresh
// can reuse it. Never write a personal key or cache its validation requests.
pub async fn cached_get(access: &Access, endpoint: &str, retries: u32, data_dir: &Path, refresh: bool) -> Result<Value, String> {
    let Access::Proxy(base) = access else { return get(access, endpoint, retries).await };
    let dir = data_dir.join("sgdb-cache");
    static CLEANUP: std::sync::Once = std::sync::Once::new();
    CLEANUP.call_once(|| {
        let dir = dir.clone();
        tokio::task::spawn_blocking(move || {
            let Ok(entries) = std::fs::read_dir(dir) else { return };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().is_some_and(|ext| ext == "json")
                    && entry.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > MAX_AGE)
                {
                    let _ = std::fs::remove_file(path);
                }
            }
        });
    });

    // Concurrent copies of the same game share one fetch. Fixed stripes
    // bound memory even for very large libraries.
    static LOCKS: [tokio::sync::Mutex<()>; 64] = [const { tokio::sync::Mutex::const_new(()) }; 64];
    let hash = Sha256::digest(format!("{base}/api/v2{endpoint}"));
    let _guard = LOCKS[hash[0] as usize % LOCKS.len()].lock().await;
    let path = dir.join(format!("{hash:x}.json"));
    let cached = async {
        let meta = tokio::fs::metadata(&path).await.ok()?;
        let age = meta.modified().ok()?.elapsed().ok()?;
        if age > MAX_AGE || meta.len() > MAX_BYTES {
            return None;
        }
        let raw = tokio::fs::read(&path).await.ok()?;
        Some((age, serde_json::from_slice::<Value>(&raw).ok()?))
    }.await;
    if let Some((age, data)) = &cached {
        let ttl = if endpoint.starts_with("/bundle?") && !data.is_null() { HOUR * 24 } else { HOUR };
        if !refresh && *age < ttl {
            crate::debug::cache("hit");
            return Ok(data.clone());
        }
    }
    crate::debug::cache(if refresh { "refresh" } else { "miss" });
    let data = match get(access, endpoint, retries).await {
        Ok(data) => data,
        Err(e) => return cached.map(|(_, data)| data).filter(|data| !data.is_null()).inspect(|_| crate::debug::cache("stale")).ok_or(e),
    };
    // An upstream failure for one image type must not poison future scans.
    if data["partial"] != true {
        if let Ok(bytes) = serde_json::to_vec(&data) {
            if bytes.len() as u64 <= MAX_BYTES {
                let _ = tokio::task::spawn_blocking(move || crate::util::atomic_write(&path, bytes)).await;
            }
        }
    }
    Ok(data)
}

/// For the picker: the user's key or the built-in access, one short retry.
async fn request(app: &tauri::AppHandle, user_key: &str, endpoint: &str) -> Result<Value, String> {
    let Some(access) = access(user_key) else { return Err("Add a SteamGridDB API key in Settings first.".into()) };
    cached_get(&access, endpoint, 1, &crate::launcher(app).dirs.data, false).await
}

pub async fn search(app: &tauri::AppHandle, key: &str, term: &str) -> Result<Value, String> {
    let term: String = term.trim().chars().take(200).collect();
    if term.is_empty() {
        return Ok(json!([]));
    }
    let data = request(app, key, &format!("/search/autocomplete/{}", crate::util::encode_uri_component(&term))).await?;
    Ok(Value::Array(data.as_array().into_iter().flatten().map(|g| json!({ "id": g["id"], "name": g["name"] })).collect()))
}

pub async fn list(app: &tauri::AppHandle, key: &str, game_id: &Value, kind: &str, page: &Value) -> Result<Value, String> {
    let ty = type_for(kind)?;
    let page = match page {
        Value::Null => 0,
        v => match v.as_i64() {
            Some(p) if p >= 0 && v.as_f64() == Some(p as f64) => p,
            _ => return Err("Invalid artwork page.".into()),
        },
    };
    let dimensions = match kind {
        "grid" => "&dimensions=512x512,1024x1024",
        "capsule" => "&dimensions=600x900",
        _ => "",
    };
    let data = request(app, key, &format!("/{ty}/game/{}?types=static&page={page}{dimensions}", positive_id(game_id)?)).await?;
    Ok(Value::Array(
        data.as_array()
            .into_iter()
            .flatten()
            .filter_map(|a| {
                let url = asset_url(&a["url"])?;
                Some(json!({
                    "id": a["id"], "url": url, "thumb": asset_url(&a["thumb"]).unwrap_or_else(|| url.clone()),
                    "width": a["width"], "height": a["height"],
                    "author": a["author"]["name"].as_str().filter(|n| !n.is_empty()).unwrap_or("Unknown artist"),
                }))
            })
            .collect(),
    ))
}

pub async fn artwork(app: &tauri::AppHandle, key: &str, kind: &str, id: &Value) -> Result<String, String> {
    let data = request(app, key, &format!("/{}/{}", type_for(kind)?, positive_id(id)?)).await?;
    asset_url(&data["url"]).ok_or_else(|| "This artwork is unavailable. Choose another image.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_addresses() {
        assert_eq!(valid_proxy("https://a.example.workers.dev/").as_deref(), Some("https://a.example.workers.dev"));
        assert_eq!(valid_proxy("http://127.0.0.1:8787").as_deref(), Some("http://127.0.0.1:8787"));
        assert_eq!(valid_proxy("http://a.example.workers.dev"), None);
        assert_eq!(valid_proxy("https://u:p@a.example"), None);
        assert_eq!(valid_proxy("https://a.example/?x=1"), None);
        assert_eq!(valid_proxy(""), None);
    }

    #[test]
    fn own_key_wins() {
        assert!(matches!(access(" abc "), Some(Access::Key(k)) if k == "abc"));
    }

    #[tokio::test]
    async fn proxy_bundle_cache_and_refresh() {
        use crate::metadata::sgdb_candidates;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = server.local_addr().unwrap();
        let dir = std::env::temp_dir().join(format!("ps5-sgdb-test-{}-{}", addr.port(), crate::util::now_ms()));
        let access = Access::Proxy(format!("http://{addr}"));
        let mock = tokio::spawn(async move {
            for name in ["first", "fresh", "partial", "fixed"] {
                let (mut client, _) = server.accept().await.unwrap();
                let mut buf = [0; 4096];
                let n = client.read(&mut buf).await.unwrap();
                let request = String::from_utf8_lossy(&buf[..n]);
                assert!(request.starts_with("GET /api/v2/bundle?steam=620&q=Portal%20%26%202 HTTP/1.1"));
                assert!(!request.to_lowercase().contains("authorization:"));
                let body = json!({"success":true,"data":{"id":1,"partial":name=="partial",
                    "hero":[format!("https://cdn2.steamgriddb.com/hero/{name}.png"),"https://other.invalid/img.png"]}}).to_string();
                client.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            }
        });
        let lookup = |refresh| sgdb_candidates(&access, Some("620"), "Portal & 2", &dir, refresh);
        let (first, duplicate) = tokio::join!(lookup(false), lookup(false));
        let first = first.unwrap();
        assert_eq!(first.hero, ["https://cdn2.steamgriddb.com/hero/first.png"]);
        assert_eq!(duplicate.unwrap().hero, first.hero);
        assert_eq!(lookup(false).await.unwrap().hero, first.hero);
        let fresh = lookup(true).await.unwrap();
        assert!(fresh.hero[0].ends_with("/fresh.png"));
        assert_eq!(lookup(false).await.unwrap().hero, fresh.hero);
        let file = std::fs::read_dir(dir.join("sgdb-cache")).unwrap().next().unwrap().unwrap().path();
        std::fs::write(&file, "{").unwrap();
        assert!(lookup(false).await.unwrap().hero[0].ends_with("/partial.png"));
        let fixed = lookup(false).await.unwrap();
        assert!(fixed.hero[0].ends_with("/fixed.png"));
        mock.await.unwrap();
        // The server is gone. An expired but recent entry still works on failure.
        std::fs::File::options().write(true).open(&file).unwrap().set_modified(std::time::SystemTime::now() - HOUR * 25).unwrap();
        assert_eq!(lookup(false).await.unwrap().hero, fixed.hero);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    #[ignore = "uses the deployed SteamGridDB proxy"]
    async fn deployed_bundle_and_legacy_lookup() {
        let dir = std::env::temp_dir().join(format!("ps5-sgdb-live-{}", crate::util::now_ms()));
        let access = Access::Proxy(PROXY.into());
        let game = get(&access, "/games/steam/620", 0).await.unwrap();
        assert!(game["id"].as_u64().is_some());
        let art = crate::metadata::sgdb_candidates(&access, Some("620"), "Portal 2", &dir, false).await.unwrap();
        assert!(!art.hero.is_empty() && !art.grid.is_empty() && !art.capsule.is_empty() && !art.logo.is_empty());
        assert!(dir.join("sgdb-cache").is_dir());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
