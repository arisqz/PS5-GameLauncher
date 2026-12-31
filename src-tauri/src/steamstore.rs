//! The Steam Store screen's data (renderer/js/views/store.js), from Steam's
//! public store web API: no key, no sign-in, nothing of the user's sent but the
//! language and the PC's region (Windows' Geo setting) for the prices.
//!
//! Pictures aren't fetched here or saved anywhere: the page streams them from
//! Steam's CDN (WebView2's own HTTP cache only), so browsing the store doesn't
//! fill the artwork folder. Buying is Steam's: the page hands the game to the
//! Steam client's store page.
//!
//!  - IStoreQueryService/Query: lists (top sellers, deals, by tag…), with items
//!  - IStoreQueryService/SearchSuggestions: search, with items
//!  - IStoreBrowseService/GetItems: items by app id
//!  - IStoreService/GetTagList: tag names in the language
//!  - store.steampowered.com/api/appdetails: a game's page (editions, about…)
//!  - store.steampowered.com/api/featured: the store's featured games

use crate::util::encode_uri_component;
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

const ASSETS: &str = "https://shared.akamai.steamstatic.com/store_item_assets/";
const TTL: Duration = Duration::from_secs(600);

const CACHE_CAP: usize = 80;
static CACHE: LazyLock<Mutex<HashMap<String, (Instant, Value)>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
#[cfg(target_os = "linux")]
static COUNTRY: LazyLock<String> = LazyLock::new(|| {
    ["LC_ALL","LC_MESSAGES","LANG"].iter().filter_map(|k| std::env::var(k).ok())
        .find_map(|s| s.split_once('_').map(|(_, region)| region.split(['.', '@']).next().unwrap_or("").to_ascii_uppercase())
            .filter(|s| s.len() == 2 && s.chars().all(|c| c.is_ascii_alphabetic())))
        .unwrap_or_else(|| "US".into())
});

#[cfg(windows)]
static COUNTRY: LazyLock<String> = LazyLock::new(|| {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Control Panel\International\Geo")
        .and_then(|k| k.get_value::<String, _>("Name"))
        .ok()
        .filter(|s| s.len() == 2 && s.chars().all(|c| c.is_ascii_alphabetic()))
        .map(|s| s.to_uppercase())
        .unwrap_or_else(|| "US".into())
});

/// Drop expired/cached store responses when going into in-game sleep to free RAM.
pub fn trim_cache() {
    let mut c = CACHE.lock().unwrap();
    c.clear();
    c.shrink_to_fit();
}

/// The store's region: Windows' (Settings › Time & language › Region), else the US.
pub fn country() -> String {
    COUNTRY.clone()
}

/// Steam's language name, as the page sends it (english, german…).
fn lang(l: &str) -> String {
    if !l.is_empty() && l.len() < 24 && l.chars().all(|c| c.is_ascii_lowercase() || c == '_') {
        l.to_string()
    } else {
        "english".into()
    }
}

async fn get(url: &str, ttl: Duration) -> Result<Value, String> {
    let now = Instant::now();
    if let Some((exp, v)) = CACHE.lock().unwrap().get(url) {
        if *exp > now {
            return Ok(v.clone());
        }
    }
    let res = crate::metadata::client().get(url).timeout(Duration::from_secs(20)).send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("Steam answered {}", res.status().as_u16()));
    }
    let v = res.json::<Value>().await.map_err(|e| e.to_string())?;
    let now = Instant::now();
    let mut c = CACHE.lock().unwrap();
    if c.len() >= CACHE_CAP {
        c.retain(|_, (exp, _)| *exp > now);
        while c.len() >= CACHE_CAP {
            // Evict the entry expiring soonest so the cache stays strictly bounded.
            let Some(oldest) = c.iter().min_by_key(|(_, (exp, _))| *exp).map(|(k, _)| k.clone()) else { break };
            c.remove(&oldest);
        }
    }
    c.insert(url.to_string(), (now + ttl, v.clone()));
    Ok(v)
}

fn context(l: &str) -> Value {
    json!({ "language": lang(l), "country_code": country() })
}

/// What a tile needs (full: what the game's page needs too).
fn data_request(full: bool) -> Value {
    json!({
        "include_assets": true,
        "include_basic_info": true,
        "include_release": true,
        "include_all_purchase_options": true,
        "include_reviews": true,
        "include_platforms": true,
        "include_ratings": full,
        "include_screenshots": full,
        "include_trailers": full,
        "include_tag_count": if full { 12 } else { 4 },
    })
}

fn api_url(method: &str, input: &Value) -> String {
    format!("https://api.steampowered.com/{method}/v1/?input_json={}", encode_uri_component(&input.to_string()))
}

fn str_of<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v[k].as_str().filter(|s| !s.is_empty())
}

fn https_url(s: &str) -> String {
    if let Some(rest) = s.strip_prefix("http://") {
        format!("https://{rest}")
    } else {
        s.to_string()
    }
}

fn resolve_trailer_url(fmt: &str, filename: &str) -> String {
    let f = filename.trim();
    if f.starts_with("https://") || f.starts_with("http://") {
        return https_url(f);
    }
    let raw = if fmt.contains("${FILENAME}") {
        fmt.replace("${FILENAME}", f)
    } else if !fmt.is_empty() {
        format!("{}/{}", fmt.trim_end_matches('/'), f.trim_start_matches('/'))
    } else {
        f.to_string()
    };
    if raw.starts_with("https://") || raw.starts_with("http://") {
        https_url(&raw)
    } else if raw.starts_with("store_trailers/") {
        format!("https://video.akamai.steamstatic.com/{raw}")
    } else if raw.starts_with("steam/") {
        format!("{ASSETS}{raw}")
    } else {
        format!("{ASSETS}{}", raw.trim_start_matches('/'))
    }
}

fn resolve_adaptive_url(cdn_path: &str) -> String {
    let p = cdn_path.trim();
    if p.starts_with("https://") || p.starts_with("http://") {
        https_url(p)
    } else if p.starts_with("store_trailers/") {
        format!("https://video.akamai.steamstatic.com/{p}")
    } else if p.starts_with("steam/") {
        format!("{ASSETS}{p}")
    } else {
        format!("https://video.akamai.steamstatic.com/store_trailers/{}", p.trim_start_matches('/'))
    }
}

fn pick_video_variant(arr: Option<&Vec<Value>>, fmt: &str, ext: &str) -> Option<String> {
    let list = arr?;
    for v in list {
        let Some(fname) = v["filename"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let mime = v["type"].as_str().unwrap_or("");
        if fname.to_ascii_lowercase().contains(ext) || mime.to_ascii_lowercase().contains(ext.trim_start_matches('.')) {
            return Some(resolve_trailer_url(fmt, fname));
        }
    }
    None
}

fn parse_browse_trailers(item: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    let tr_obj = &item["trailers"];
    if !tr_obj.is_object() {
        return out;
    }
    for (group_key, is_hl) in [("highlights", true), ("other_trailers", false)] {
        for tr in tr_obj[group_key].as_array().into_iter().flatten() {
            let fmt = str_of(tr, "trailer_url_format").unwrap_or("");
            let id = tr["trailer_id"]
                .as_i64()
                .or_else(|| tr["trailer_base_id"].as_i64())
                .map(|n| n.to_string())
                .unwrap_or_default();
            let name = str_of(tr, "trailer_name").unwrap_or("Trailer").to_string();
            let thumb = str_of(tr, "screenshot_full")
                .or_else(|| str_of(tr, "screenshot_medium"))
                .map(|f| resolve_trailer_url(fmt, f));
            let mp4 = pick_video_variant(tr["trailer_max"].as_array(), fmt, ".mp4");
            let mp4_480 = pick_video_variant(tr["trailer_480p"].as_array(), fmt, ".mp4");
            let webm = pick_video_variant(tr["trailer_max"].as_array(), fmt, ".webm");
            let webm_480 = pick_video_variant(tr["trailer_480p"].as_array(), fmt, ".webm");
            let micro = pick_video_variant(tr["microtrailer"].as_array(), fmt, ".mp4")
                .or_else(|| pick_video_variant(tr["microtrailer"].as_array(), fmt, ".webm"));
            let mut hls: Option<String> = None;
            for ad in tr["adaptive_trailers"].as_array().into_iter().flatten() {
                let enc = ad["encoding"].as_str().unwrap_or("").to_ascii_lowercase();
                if let Some(p) = ad["cdn_path"].as_str().filter(|s| !s.is_empty()) {
                    if enc.contains("hls") && (enc.contains("264") || hls.is_none()) {
                        hls = Some(resolve_adaptive_url(p));
                    }
                }
            }
            if mp4.is_none() && mp4_480.is_none() && webm.is_none() && webm_480.is_none() && micro.is_none() && hls.is_none() {
                continue;
            }
            out.push(json!({
                "id": id,
                "name": name,
                "thumb": thumb,
                "mp4": mp4,
                "mp4_480": mp4_480,
                "webm": webm,
                "webm_480": webm_480,
                "micro": micro,
                "hls": hls,
                "highlight": is_hl,
            }));
        }
    }
    out
}

fn parse_appdetails_movies(d: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    for m in d["movies"].as_array().into_iter().flatten() {
        let id = m["id"]
            .as_i64()
            .map(|n| n.to_string())
            .or_else(|| m["id"].as_str().map(str::to_string))
            .unwrap_or_default();
        let name = str_of(m, "name").unwrap_or("Trailer").to_string();
        let thumb = str_of(m, "thumbnail").map(https_url);
        let mp4 = str_of(&m["mp4"], "max").map(https_url);
        let mp4_480 = str_of(&m["mp4"], "480").map(https_url);
        let webm = str_of(&m["webm"], "max").map(https_url);
        let webm_480 = str_of(&m["webm"], "480").map(https_url);
        let hls = str_of(m, "hls_h264").map(https_url);
        if mp4.is_none() && mp4_480.is_none() && webm.is_none() && webm_480.is_none() && hls.is_none() {
            continue;
        }
        out.push(json!({
            "id": id,
            "name": name,
            "thumb": thumb,
            "mp4": mp4,
            "mp4_480": mp4_480,
            "webm": webm,
            "webm_480": webm_480,
            "micro": Value::Null,
            "hls": hls,
            "highlight": m["highlight"] == true,
        }));
    }
    out
}

fn merge_trailers(mut primary: Vec<Value>, extra: Vec<Value>) -> Vec<Value> {
    for tr in extra {
        let tid = tr["id"].as_str().unwrap_or("");
        let tname = tr["name"].as_str().unwrap_or("");
        let existing = primary.iter_mut().find(|p| {
            let pid = p["id"].as_str().unwrap_or("");
            let pname = p["name"].as_str().unwrap_or("");
            (!tid.is_empty() && !pid.is_empty() && pid == tid)
                || (!tname.is_empty() && pname.eq_ignore_ascii_case(tname))
        });
        if let Some(p) = existing {
            for k in ["thumb", "mp4", "mp4_480", "webm", "webm_480", "micro", "hls"] {
                if p[k].is_null() && !tr[k].is_null() {
                    p[k] = tr[k].clone();
                }
            }
        } else {
            primary.push(tr);
        }
    }
    primary.truncate(10);
    primary
}


/// An item as the page uses it: name, art (Steam CDN URLs), price, rating.
fn slim(item: &Value) -> Option<Value> {
    let appid = item["appid"].as_i64()?;
    if item["success"].as_i64().unwrap_or(1) != 1 {
        return None;
    }
    let name = str_of(item, "name")?;
    let a = &item["assets"];
    let fmt = str_of(a, "asset_url_format").map(str::to_string).unwrap_or_else(|| format!("steam/apps/{appid}/${{FILENAME}}"));
    let u = |k: &str| str_of(a, k).map(|f| format!("{ASSETS}{}", fmt.replace("${FILENAME}", f)));
    let plain = |f: &str| format!("{ASSETS}steam/apps/{appid}/{f}");
    let b = &item["best_purchase_option"];
    let free = item["is_free"] == true;
    let price = if free {
        json!({ "free": true })
    } else if let Some(fin) = str_of(b, "formatted_final_price") {
        let pct = b["discount_pct"].as_i64().unwrap_or(0);
        let hide = b["hide_discount_pct_for_compliance"] == true;
        json!({
            "final": fin,
            "original": if pct > 0 { str_of(b, "formatted_original_price") } else { None },
            "discount": if pct > 0 && !hide { pct } else { 0 },
            "ends": b["active_discounts"][0]["discount_end_date"].as_i64().map(|s| s * 1000),
        })
    } else {
        Value::Null
    };
    let r = &item["release"];
    let coming = r["is_coming_soon"] == true || r["coming_soon_display"].is_string();
    let rev = &item["reviews"]["summary_filtered"];
    let names = |k: &str| {
        item["basic_info"][k].as_array().map(|a| a.iter().filter_map(|x| x["name"].as_str()).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ")).unwrap_or_default()
    };
    let rating = &item["game_rating"];
    Some(json!({
        "appid": appid.to_string(),
        "name": name,
        // 0 game, 1 software, 4 DLC, 6 music…
        "type": item["type"].as_i64().unwrap_or(0),
        "price": price,
        "comingSoon": coming,
        "released": r["steam_release_date"].as_i64().filter(|d| *d > 0).map(|d| d * 1000),
        // The developer's own words ("Coming soon", "To be announced"), else
        // how to show the planned date: date_full, date_month, date_quarter, date_year, text_comingsoon, text_tba.
        "releaseText": str_of(r, "custom_release_date_message"),
        "releaseShow": str_of(r, "coming_soon_display"),
        "review": if rev["review_count"].as_i64().unwrap_or(0) > 0 {
            json!({ "label": rev["review_score_label"], "percent": rev["percent_positive"], "count": rev["review_count"], "score": rev["review_score"] })
        } else { Value::Null },
        "short": item["basic_info"]["short_description"].as_str().unwrap_or(""),
        "developer": names("developers"),
        "publisher": names("publishers"),
        "tags": item["tagids"].clone(),
        "rating": if rating.is_object() { json!({ "rating": rating["rating"], "image": rating["image_url"].as_str().map(|p| format!("https://store.akamai.steamstatic.com/{p}")) }) } else { Value::Null },
        "windows": item["platforms"]["windows"] != false,
        "art": {
            "capsule": u("library_capsule").unwrap_or_else(|| plain("library_600x900.jpg")),
            "capsule2x": u("library_capsule_2x"),
            "hasCapsule": a["library_capsule"].is_string(),
            "header": u("header").unwrap_or_else(|| plain("header.jpg")),
            "main": u("main_capsule"),
            "hero": u("library_hero").unwrap_or_else(|| plain("library_hero.jpg")),
            "hero2x": u("library_hero_2x"),
            "hasHero": a["library_hero"].is_string(),
            "logo": plain("logo.png"),
            "background": u("raw_page_background").or_else(|| u("page_background")),
        },
        "screenshots": item["screenshots"]["all_ages_screenshots"].as_array().map(|l| l.iter().take(12).filter_map(|s| s["filename"].as_str()).map(|f| json!({
            "full": format!("{ASSETS}{f}"),
            "thumb": format!("{ASSETS}{}", f.replacen(".jpg", ".600x338.jpg", 1)),
        })).collect::<Vec<_>>()),
        "trailers": if item["trailers"].is_object() { json!(parse_browse_trailers(item)) } else { Value::Null },
        "editions": item["purchase_options"].as_array().map(|l| l.iter().filter(|o| o["package_group"] == "default" || o["is_edition"] == true).map(|o| json!({
            "packageid": o["packageid"],
            "bundleid": o["bundleid"],
            "name": o["purchase_option_name"],
            "final": o["formatted_final_price"],
            "original": o["formatted_original_price"],
            "discount": if o["hide_discount_pct_for_compliance"] == true { json!(0) } else { o["discount_pct"].clone() },
        })).collect::<Vec<_>>()),
    }))
}

fn slim_list(items: Option<&Vec<Value>>) -> Vec<Value> {
    items.into_iter().flatten().filter_map(slim).collect()
}

/// A list: { start, count, sort, filters } as IStoreQueryService takes them.
pub async fn query(q: &Value, l: &str) -> Result<Value, String> {
    let mut query = Map::new();
    query.insert("start".into(), json!(q["start"].as_u64().unwrap_or(0)));
    query.insert("count".into(), json!(q["count"].as_u64().unwrap_or(24).min(100)));
    query.insert("sort".into(), json!(q["sort"].as_u64().unwrap_or(10)));
    let mut filters = q["filters"].as_object().cloned().unwrap_or_default();
    filters.entry("type_filters").or_insert(json!({ "include_games": true }));
    query.insert("filters".into(), Value::Object(filters));
    let input = json!({ "query": query, "context": context(l), "data_request": data_request(false) });
    let j = get(&api_url("IStoreQueryService/Query", &input), TTL).await?;
    let r = &j["response"];
    Ok(json!({ "total": r["metadata"]["total_matching_records"].as_u64().unwrap_or(0), "items": slim_list(r["store_items"].as_array()) }))
}

/// Items by app id, in that order (ones Steam doesn't know are left out).
pub async fn items(appids: &[String], l: &str) -> Result<Value, String> {
    let mut out = Vec::new();
    let ids: Vec<i64> = appids.iter().filter_map(|a| a.parse::<i64>().ok()).collect();
    for chunk in ids.chunks(50) {
        let input = json!({ "ids": chunk.iter().map(|a| json!({ "appid": a })).collect::<Vec<_>>(), "context": context(l), "data_request": data_request(false) });
        let j = get(&api_url("IStoreBrowseService/GetItems", &input), TTL).await?;
        let mut got: HashMap<String, Value> = HashMap::new();
        for it in slim_list(j["response"]["store_items"].as_array()) {
            got.insert(it["appid"].as_str().unwrap_or("").to_string(), it);
        }
        for a in chunk {
            if let Some(v) = got.remove(&a.to_string()) {
                out.push(v);
            }
        }
    }
    Ok(json!({ "items": out }))
}

/// The store's featured games (its front page's big carousel).
pub async fn featured(l: &str) -> Result<Value, String> {
    let url = format!("https://store.steampowered.com/api/featured/?cc={}&l={}", country(), lang(l));
    let j = get(&url, TTL).await?;
    let mut ids: Vec<String> = Vec::new();
    for k in ["large_capsules", "featured_win"] {
        for it in j[k].as_array().into_iter().flatten() {
            if let Some(id) = it["id"].as_i64() {
                let id = id.to_string();
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
        }
    }
    items(&ids, l).await
}

pub async fn search(term: &str, l: &str) -> Result<Value, String> {
    let term = term.trim();
    if term.is_empty() {
        return Ok(json!({ "items": [] }));
    }
    let input = json!({ "search_term": term, "max_results": 30, "context": context(l), "data_request": data_request(false), "use_spellcheck": true });
    let j = get(&api_url("IStoreQueryService/SearchSuggestions", &input), TTL).await?;
    Ok(json!({ "items": slim_list(j["response"]["store_items"].as_array()) }))
}

/// Tag ids and their names in the language.
pub async fn tags(l: &str) -> Result<Value, String> {
    let url = format!("https://api.steampowered.com/IStoreService/GetTagList/v1/?language={}", lang(l));
    let j = get(&url, Duration::from_secs(86_400)).await?;
    Ok(j["response"]["tags"].clone())
}

/* ------------------------------------------------------------------ */
/* A game's page                                                       */
/* ------------------------------------------------------------------ */

fn decode_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let end = rest.find(';').filter(|e| *e <= 10);
        let Some(end) = end else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let ent = &rest[1..end];
        let ch = match ent {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" | "#39" => Some('\''),
            "nbsp" => Some(' '),
            "trade" => Some('™'),
            "reg" => Some('®'),
            "copy" => Some('©'),
            "mdash" => Some('—'),
            "ndash" => Some('–'),
            "hellip" => Some('…'),
            "rsquo" => Some('’'),
            "lsquo" => Some('‘'),
            "rdquo" => Some('”'),
            "ldquo" => Some('“'),
            _ if ent.starts_with("#x") => u32::from_str_radix(&ent[2..], 16).ok().and_then(char::from_u32),
            _ if ent.starts_with('#') => ent[1..].parse::<u32>().ok().and_then(char::from_u32),
            _ => None,
        };
        match ch {
            Some(c) => {
                out.push(c);
                rest = &rest[end + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Steam's HTML as plain text: paragraphs and list items on their own lines,
/// headings marked with a leading "# ", everything else (images, videos,
/// links) dropped. The page shows it as text, never as HTML.
pub fn html_text(html: &str) -> String {
    let mut out = String::new();
    let mut rest = html;
    while let Some(i) = rest.find('<') {
        out.push_str(&rest[..i]);
        let Some(e) = rest[i..].find('>') else {
            rest = "";
            break;
        };
        let tag = rest[i + 1..i + e].trim().to_lowercase();
        let name: String = tag.trim_start_matches('/').chars().take_while(|c| c.is_ascii_alphanumeric()).collect();
        let closing = tag.starts_with('/');
        match name.as_str() {
            "br" => out.push('\n'),
            "p" | "div" | "ul" | "ol" => out.push_str("\n\n"),
            "li" if !closing => out.push_str("\n• "),
            "h1" | "h2" | "h3" | "h4" | "h5" => out.push_str(if closing { "\n" } else { "\n\n# " }),
            _ => {}
        }
        rest = &rest[i + e + 1..];
    }
    out.push_str(rest);
    let text = decode_entities(&out);
    // Tidy the lines: no trailing spaces, at most one empty line in a row.
    let mut lines: Vec<String> = Vec::new();
    for line in text.lines() {
        let l = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if l.is_empty() && lines.last().is_none_or(|p| p.is_empty()) {
            continue;
        }
        if l == "#" || l == "•" {
            continue;
        }
        lines.push(l);
    }
    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    lines.join("\n")
}

/// Everything the game's page shows: the item (art, price, rating), the
/// editions with their prices, about, details, requirements, add-ons.
pub async fn app(appid: &str, l: &str) -> Result<Value, String> {
    if appid.is_empty() || !appid.chars().all(|c| c.is_ascii_digit()) {
        return Err("Not a Steam app id.".into());
    }
    let input = json!({ "ids": [{ "appid": appid.parse::<i64>().unwrap_or(0) }], "context": context(l), "data_request": data_request(true) });
    let details_url = format!("https://store.steampowered.com/api/appdetails?appids={appid}&cc={}&l={}", country(), lang(l));
    let browse_url = api_url("IStoreBrowseService/GetItems", &input);
    let (browse, details) = tokio::join!(get(&browse_url, TTL), get(&details_url, TTL));
    let item = browse.ok().and_then(|j| j["response"]["store_items"].as_array().and_then(|a| a.first()).and_then(slim));
    let d = details.ok().map(|j| j[appid]["data"].clone()).filter(|d| d.is_object()).unwrap_or(Value::Null);
    if item.is_none() && d.is_null() {
        return Err("This game isn't in the Steam Store.".into());
    }
    let text = |k: &str| d[k].as_str().map(html_text).filter(|s| !s.is_empty());
    let req = |k: &str| d["pc_requirements"][k].as_str().map(html_text).filter(|s| !s.is_empty());
    // Editions and their prices, as Steam offers them for this region.
    let mut editions = Vec::new();
    for g in d["package_groups"].as_array().into_iter().flatten() {
        if g["name"] != "default" {
            continue;
        }
        for s in g["subs"].as_array().into_iter().flatten() {
            let option = s["option_text"].as_str().map(html_text).unwrap_or_default();
            editions.push(json!({
                "packageid": s["packageid"],
                "text": option,
                "description": s["option_description"].as_str().map(html_text).unwrap_or_default(),
                "savings": s["percent_savings"],
                "free": s["is_free_license"] == true || s["can_get_free_license"] == "1",
            }));
        }
    }
    let list = |k: &str, f: &str| d[k].as_array().map(|a| a.iter().filter_map(|x| x[f].as_str()).collect::<Vec<_>>().join(", ")).unwrap_or_default();
    let browse_trailers = item.as_ref().and_then(|it| it["trailers"].as_array().cloned()).unwrap_or_default();
    let trailers = merge_trailers(parse_appdetails_movies(&d), browse_trailers);
    Ok(json!({
        "appid": appid,
        "item": item,
        "trailers": trailers,
        "name": d["name"],
        "type": d["type"],
        "free": d["is_free"] == true,
        "about": text("about_the_game").or_else(|| text("detailed_description")),
        "short": text("short_description"),
        "languages": text("supported_languages"),
        "minimum": req("minimum"),
        "recommended": req("recommended"),
        "legal": text("legal_notice"),
        "developers": d["developers"],
        "publishers": d["publishers"],
        "genres": list("genres", "description"),
        "features": list("categories", "description"),
        "released": d["release_date"]["date"],
        "comingSoon": d["release_date"]["coming_soon"] == true,
        "metacritic": d["metacritic"]["score"],
        "controller": d["controller_support"],
        "dlc": d["dlc"],
        "editions": editions,
        "requiredAge": d["required_age"],
        "achievements": d["achievements"]["total"],
        "price": d["price_overview"].clone(),
    }))
}
