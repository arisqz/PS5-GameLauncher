//! Interactive SteamGridDB browsing (port of main/sgdb.js). The key is the
//! user's own (Settings › Library › Artwork, or picked up by the first-time
//! setup from SteamGridDB's API page).

use serde_json::{json, Value};
use std::time::Duration;

const API: &str = "https://www.steamgriddb.com/api/v2";

/// The user's key (None when there is none).
pub fn key_for(user_key: &str) -> Option<String> {
    let k = user_key.trim();
    (!k.is_empty()).then(|| k.to_string())
}

fn type_for(kind: &str) -> Result<&'static str, String> {
    match kind {
        "grid" | "capsule" => Ok("grids"),
        "hero" => Ok("heroes"),
        "logo" => Ok("logos"),
        _ => Err("Unsupported artwork type.".into()),
    }
}

fn asset_url(v: &Value) -> Option<String> {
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

async fn request(key: &str, endpoint: &str) -> Result<Value, String> {
    let Some(key) = key_for(key) else { return Err("Add a SteamGridDB API key in Settings first.".into()) };
    let res = crate::metadata::client()
        .get(format!("{API}{endpoint}"))
        .bearer_auth(key.trim())
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|_| "Could not reach SteamGridDB. Check your connection and try again.".to_string())?;
    match res.status().as_u16() {
        401 | 403 => return Err("SteamGridDB rejected the API key. Check it in Settings.".into()),
        429 => return Err("SteamGridDB is busy. Please wait a moment and try again.".into()),
        s if !(200..300).contains(&s) => return Err("SteamGridDB could not load this item. Please try again.".into()),
        _ => {}
    }
    let j: Value = res.json().await.map_err(|_| "SteamGridDB could not load this item. Please try again.".to_string())?;
    if !crate::util::truthy(&j["success"]) {
        return Err("SteamGridDB could not load this item. Please try again.".into());
    }
    Ok(j["data"].clone())
}

pub async fn search(key: &str, term: &str) -> Result<Value, String> {
    let term: String = term.trim().chars().take(200).collect();
    if term.is_empty() {
        return Ok(json!([]));
    }
    let data = request(key, &format!("/search/autocomplete/{}", crate::util::encode_uri_component(&term))).await?;
    Ok(Value::Array(data.as_array().into_iter().flatten().map(|g| json!({ "id": g["id"], "name": g["name"] })).collect()))
}

pub async fn list(key: &str, game_id: &Value, kind: &str, page: &Value) -> Result<Value, String> {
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
    let data = request(key, &format!("/{ty}/game/{}?types=static&page={page}{dimensions}", positive_id(game_id)?)).await?;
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

pub async fn artwork(key: &str, kind: &str, id: &Value) -> Result<String, String> {
    let data = request(key, &format!("/{}/{}", type_for(kind)?, positive_id(id)?)).await?;
    asset_url(&data["url"]).ok_or_else(|| "This artwork is unavailable. Choose another image.".into())
}
