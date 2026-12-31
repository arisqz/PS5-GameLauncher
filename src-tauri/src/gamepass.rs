//! PC Game Pass catalog from Microsoft's public, unauthenticated Store endpoints:
//! no sign-in, no API key, no user tokens.
//!
//!  - catalog.gamepass.com/sigls/v2: curated PC Game Pass lists & All PC Games IDs
//!  - displaycatalog.mp.microsoft.com/v7.0/products: titles, art, descriptions,
//!    screenshots, pricing, and bundle contents
//!
//! Images stream directly from Microsoft's CDN in WebView2 (nothing written to
//! the artwork folder). Metadata is cached on disk for 12 hours and dropped from
//! RAM during in-game sleep via `trim_cache()`.

use crate::util::tidy_name;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant, SystemTime},
};
use tauri::AppHandle;

const LIST_ALL_PC: &str = "fdd9e2a7-0fee-49f6-ad69-4354098401ff";
const LIST_MOST_POPULAR: &str = "a884932a-f02b-40c8-a903-a008c23b1df1";
const LIST_RECENTLY_ADDED: &str = "163cdff5-442e-4957-97f5-1050a3546511";
const LIST_LEAVING_SOON: &str = "cc7fc951-d00f-410e-9e02-5e4628e04163";
const LIST_COMING_SOON: &str = "4165f752-d702-49c8-886b-fb57936f6bae";

const CACHE_TTL: Duration = Duration::from_secs(12 * 60 * 60);
const PRODUCT_TTL: Duration = Duration::from_secs(15 * 60);
const PRODUCT_CACHE_CAP: usize = 64;

static SHELVES_MEM: LazyLock<Mutex<Option<(String, Instant, Value)>>> = LazyLock::new(|| Mutex::new(None));
static CATALOG_MEM: LazyLock<Mutex<Option<(String, Instant, Vec<Value>)>>> = LazyLock::new(|| Mutex::new(None));
static PRODUCT_MEM: LazyLock<Mutex<HashMap<String, (Instant, Value)>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Drop in-memory caches during in-game sleep to minimize RAM usage.
pub fn trim_cache() {
    *SHELVES_MEM.lock().unwrap() = None;
    *CATALOG_MEM.lock().unwrap() = None;
    let mut p = PRODUCT_MEM.lock().unwrap();
    p.clear();
    p.shrink_to_fit();
}

fn locale_for(lang: &str) -> &'static str {
    match lang {
        "de" | "german" => "de-de",
        "es" | "spanish" => "es-es",
        "fr" | "french" => "fr-fr",
        "pt" | "brazilian" => "pt-br",
        "ru" | "russian" => "ru-ru",
        "th" | "thai" => "th-th",
        "vi" | "vietnamese" => "vi-vn",
        "zh" | "schinese" => "zh-cn",
        _ => "en-us",
    }
}

fn cache_dir(app: &AppHandle) -> PathBuf {
    crate::launcher(app).dirs.data.join("gamepass-cache")
}

fn read_disk_cache(path: &Path) -> Option<Value> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let age = SystemTime::now().duration_since(modified).ok()?;
    if age >= CACHE_TTL {
        return None;
    }
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_disk_cache(path: &Path, val: &Value) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(bytes) = serde_json::to_vec(val) {
        let _ = crate::util::atomic_write(path, bytes);
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == 12 && id.chars().all(|c| c.is_ascii_alphanumeric())
}

fn is_addon_kind(kind: &str) -> bool {
    matches!(kind.to_ascii_lowercase().as_str(), "consumable" | "durable" | "unmanagedconsumable")
}

fn normalize_img(uri: &str, width: u32) -> String {
    let base = if uri.starts_with("//") {
        format!("https:{uri}")
    } else if uri.starts_with("http://") || uri.starts_with("https://") {
        uri.to_string()
    } else {
        format!("https://{uri}")
    };
    if base.contains('?') {
        format!("{base}&w={width}")
    } else {
        format!("{base}?w={width}")
    }
}

fn find_image(images: &[Value], purpose: &str) -> Option<String> {
    images
        .iter()
        .find(|i| i["ImagePurpose"].as_str().is_some_and(|p| p.eq_ignore_ascii_case(purpose)))
        .and_then(|i| i["Uri"].as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn parse_release_date(p: &Value) -> (String, bool) {
    let raw = p["MarketProperties"][0]["OriginalReleaseDate"].as_str().unwrap_or("");
    let date = raw.get(..10).unwrap_or("");
    if date.len() != 10 {
        return (String::new(), false);
    }
    // Check if release date is in the future (approximate YYYY-MM-DD lexical check against today).
    let today = today_ymd();
    let coming_soon = !today.is_empty() && date > today.as_str();
    (date.to_string(), coming_soon)
}

fn today_ymd() -> String {
    // Simple UTC date from SystemTime without external chrono crate.
    let Ok(dur) = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH) else { return String::new() };
    let days = (dur.as_secs() / 86_400) as i64;
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

fn parse_product_item(p: &Value, force_coming_soon: bool) -> Option<Value> {
    if let Some(kind) = p["ProductKind"].as_str() {
        if is_addon_kind(kind) {
            return None;
        }
    }
    let id = p["ProductId"].as_str().filter(|s| valid_id(s))?.to_uppercase();
    let lp = &p["LocalizedProperties"][0];
    let title = tidy_name(lp["ProductTitle"].as_str().unwrap_or(&id));
    if title.is_empty() {
        return None;
    }
    let imgs = lp["Images"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let poster = find_image(imgs, "Poster").or_else(|| find_image(imgs, "BoxArt"));
    let hero = find_image(imgs, "SuperHeroArt").or_else(|| find_image(imgs, "TitledHeroArt")).or_else(|| find_image(imgs, "BrandedKeyArt"));
    let wide = find_image(imgs, "TitledHeroArt").or_else(|| find_image(imgs, "SuperHeroArt")).or_else(|| find_image(imgs, "FeaturePromotionalSquareArt")).or_else(|| find_image(imgs, "BoxArt"));

    let capsule = poster.as_deref().map(|u| normalize_img(u, 400)).unwrap_or_default();
    let header = wide.as_deref().or(poster.as_deref()).map(|u| normalize_img(u, 640)).unwrap_or_default();
    let hero_url = hero.as_deref().or(wide.as_deref()).or(poster.as_deref()).map(|u| normalize_img(u, 1920)).unwrap_or_default();

    let short = lp["ShortDescription"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| lp["ProductDescription"].as_str().filter(|s| !s.trim().is_empty()))
        .unwrap_or("")
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_string();

    let mut categories = Vec::new();
    if let Some(arr) = p["Properties"]["Categories"].as_array() {
        for c in arr {
            if let Some(s) = c.as_str().filter(|s| !s.is_empty()) {
                categories.push(s.to_string());
            }
        }
    }
    if categories.is_empty() {
        if let Some(s) = p["Properties"]["Category"].as_str().filter(|s| !s.is_empty()) {
            categories.push(s.to_string());
        }
    }

    let developer = lp["DeveloperName"].as_str().unwrap_or("").trim().to_string();
    let publisher = lp["PublisherName"].as_str().unwrap_or("").trim().to_string();
    let (released, date_future) = parse_release_date(p);
    let coming_soon = force_coming_soon || date_future;

    Some(json!({
        "source": "xbox",
        "appid": format!("xbox:{id}"),
        "productId": id,
        "name": title,
        "short": short,
        "developer": developer,
        "publisher": publisher,
        "categories": categories,
        "released": released,
        "comingSoon": coming_soon,
        "gamepass": true,
        "art": {
            "hasCapsule": !capsule.is_empty(),
            "capsule": if capsule.is_empty() { header.clone() } else { capsule },
            "main": header.clone(),
            "header": header,
            "hasHero": !hero_url.is_empty(),
            "hero": hero_url.clone(),
            "hero2x": hero_url.clone(),
            "background": hero_url,
            "logo": "",
        },
        "price": { "gamepass": true },
    }))
}

async fn fetch_sigl_ids(list_id: &str, locale: &str, market: &str) -> Result<Vec<String>, String> {
    let url = format!("https://catalog.gamepass.com/sigls/v2?id={list_id}&language={locale}&market={market}");
    let res = crate::metadata::client().get(&url).timeout(Duration::from_secs(20)).send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("Game Pass catalog answered {}", res.status().as_u16()));
    }
    let arr: Value = res.json().await.map_err(|e| e.to_string())?;
    let mut ids = Vec::new();
    for item in arr.as_array().into_iter().flatten() {
        if let Some(id) = item["id"].as_str().filter(|s| valid_id(s)) {
            ids.push(id.to_uppercase());
        }
    }
    Ok(ids)
}

async fn fetch_products_raw(ids: &[String], locale: &str, market: &str) -> Result<Vec<Value>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    // Fetch batches of 20 with bounded concurrency (4 in flight) so large catalogs load fast.
    let chunks: Vec<Vec<String>> = ids.chunks(20).map(|c| c.to_vec()).collect();
    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(4));
    let mut handles = Vec::with_capacity(chunks.len());
    for chunk in chunks {
        let sem = sem.clone();
        let locale = locale.to_string();
        let market = market.to_string();
        handles.push(tauri::async_runtime::spawn(async move {
            let _permit = sem.acquire_owned().await.ok()?;
            let joined = chunk.join(",");
            let url = format!(
                "https://displaycatalog.mp.microsoft.com/v7.0/products?bigIds={joined}&market={market}&languages={locale},en-us&MS-CV=DGU1mcuYo0WMMp+F.1"
            );
            let res = crate::metadata::client().get(&url).timeout(Duration::from_secs(20)).send().await.ok()?;
            if !res.status().is_success() {
                return None;
            }
            let v: Value = res.json().await.ok()?;
            Some(v["Products"].as_array().cloned().unwrap_or_default())
        }));
    }
    let mut out = Vec::new();
    for h in handles {
        if let Ok(Some(mut batch)) = h.await {
            out.append(&mut batch);
        }
    }
    Ok(out)
}

/// Curated PC Game Pass shelves (Most Popular, Recently Added, Leaving Soon, Coming Soon).
pub async fn shelves(app: &AppHandle, lang: &str) -> Result<Value, String> {
    let locale = locale_for(lang);
    let market = crate::steamstore::country();
    let key = format!("{market}-{locale}");

    if let Some((k, exp, v)) = SHELVES_MEM.lock().unwrap().as_ref() {
        if k == &key && *exp > Instant::now() {
            return Ok(v.clone());
        }
    }
    let disk_path = cache_dir(app).join(format!("shelves-{key}.json"));
    if let Some(cached) = read_disk_cache(&disk_path) {
        *SHELVES_MEM.lock().unwrap() = Some((key, Instant::now() + CACHE_TTL, cached.clone()));
        return Ok(cached);
    }

    let (pop, recent, leaving, coming) = tokio::join!(
        fetch_sigl_ids(LIST_MOST_POPULAR, locale, &market),
        fetch_sigl_ids(LIST_RECENTLY_ADDED, locale, &market),
        fetch_sigl_ids(LIST_LEAVING_SOON, locale, &market),
        fetch_sigl_ids(LIST_COMING_SOON, locale, &market),
    );
    let pop = pop?;
    let recent = recent.unwrap_or_default();
    let leaving = leaving.unwrap_or_default();
    let coming = coming.unwrap_or_default();

    // Limit shelf previews to 24 items each so the first paint is crisp and fast.
    let pop_ids: Vec<String> = pop.into_iter().take(24).collect();
    let recent_ids: Vec<String> = recent.into_iter().take(24).collect();
    let leaving_ids: Vec<String> = leaving.into_iter().take(24).collect();
    let coming_ids: Vec<String> = coming.into_iter().take(24).collect();
    let coming_set: HashSet<String> = coming_ids.iter().cloned().collect();

    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for id in pop_ids.iter().chain(&recent_ids).chain(&leaving_ids).chain(&coming_ids) {
        if seen.insert(id.clone()) {
            unique.push(id.clone());
        }
    }

    let raw = fetch_products_raw(&unique, locale, &market).await?;
    let mut by_id: HashMap<String, Value> = HashMap::new();
    for p in raw {
        let pid = p["ProductId"].as_str().unwrap_or("").to_uppercase();
        if let Some(item) = parse_product_item(&p, coming_set.contains(&pid)) {
            by_id.insert(pid, item);
        }
    }
    let pick = |ids: &[String]| -> Vec<Value> { ids.iter().filter_map(|id| by_id.get(id).cloned()).collect() };

    let out = json!({
        "mostPopular": pick(&pop_ids),
        "recentlyAdded": pick(&recent_ids),
        "leavingSoon": pick(&leaving_ids),
        "comingSoon": pick(&coming_ids),
    });

    write_disk_cache(&disk_path, &out);
    *SHELVES_MEM.lock().unwrap() = Some((key, Instant::now() + CACHE_TTL, out.clone()));
    Ok(out)
}

/// Full PC Game Pass catalog ("All PC Games"), cached for 12 hours on disk.
async fn full_catalog(app: &AppHandle, lang: &str) -> Result<Vec<Value>, String> {
    let locale = locale_for(lang);
    let market = crate::steamstore::country();
    let key = format!("{market}-{locale}");

    if let Some((k, exp, v)) = CATALOG_MEM.lock().unwrap().as_ref() {
        if k == &key && *exp > Instant::now() {
            return Ok(v.clone());
        }
    }
    let disk_path = cache_dir(app).join(format!("catalog-{key}.json"));
    if let Some(cached) = read_disk_cache(&disk_path).and_then(|v| v.as_array().cloned()) {
        *CATALOG_MEM.lock().unwrap() = Some((key, Instant::now() + CACHE_TTL, cached.clone()));
        return Ok(cached);
    }

    let ids = fetch_sigl_ids(LIST_ALL_PC, locale, &market).await?;
    let raw = fetch_products_raw(&ids, locale, &market).await?;
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    for p in raw {
        if let Some(item) = parse_product_item(&p, false) {
            let pid = item["productId"].as_str().unwrap_or("").to_string();
            if seen.insert(pid) {
                items.push(item);
            }
        }
    }
    items.sort_by(|a, b| {
        a["name"]
            .as_str()
            .unwrap_or("")
            .to_lowercase()
            .cmp(&b["name"].as_str().unwrap_or("").to_lowercase())
    });

    write_disk_cache(&disk_path, &Value::Array(items.clone()));
    *CATALOG_MEM.lock().unwrap() = Some((key, Instant::now() + CACHE_TTL, items.clone()));
    Ok(items)
}

/// Paginated, optionally category-filtered browse over the full PC Game Pass catalog.
pub async fn browse(app: &AppHandle, lang: &str, start: usize, count: usize, category: &str) -> Result<Value, String> {
    let all = full_catalog(app, lang).await?;
    let mut cat_counts: HashMap<String, usize> = HashMap::new();
    for it in &all {
        for c in it["categories"].as_array().into_iter().flatten() {
            if let Some(s) = c.as_str().filter(|s| !s.is_empty()) {
                *cat_counts.entry(s.to_string()).or_default() += 1;
            }
        }
    }
    let mut categories: Vec<String> = cat_counts.into_iter().filter(|(_, n)| *n >= 3).map(|(k, _)| k).collect();
    categories.sort_by_key(|c| c.to_lowercase());

    let filtered: Vec<&Value> = if category.trim().is_empty() {
        all.iter().collect()
    } else {
        all.iter()
            .filter(|it| it["categories"].as_array().is_some_and(|cs| cs.iter().any(|c| c.as_str().is_some_and(|s| s.eq_ignore_ascii_case(category)))))
            .collect()
    };
    let total = filtered.len();
    let slice: Vec<Value> = filtered.into_iter().skip(start).take(count.clamp(1, 60)).cloned().collect();
    Ok(json!({ "items": slice, "total": total, "categories": categories }))
}

/// Fast local substring search across the cached PC Game Pass catalog.
pub async fn search(app: &AppHandle, query: &str, lang: &str) -> Result<Value, String> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return Ok(json!({ "items": [] }));
    }
    let all = full_catalog(app, lang).await?;
    let mut exact = Vec::new();
    let mut contains = Vec::new();
    for it in all {
        let name = it["name"].as_str().unwrap_or("").to_lowercase();
        if name.starts_with(&q) {
            exact.push(it);
        } else if name.contains(&q) {
            contains.push(it);
        }
    }
    exact.extend(contains);
    exact.truncate(24);
    Ok(json!({ "items": exact }))
}

/// Full product details for a Game Pass / Microsoft Store product page.
pub async fn product(product_id_raw: &str, lang: &str) -> Result<Value, String> {
    let product_id = product_id_raw.trim().trim_start_matches("xbox:").to_uppercase();
    if !valid_id(&product_id) {
        return Err("Invalid Store product ID".into());
    }
    let locale = locale_for(lang);
    let market = crate::steamstore::country();
    let key = format!("{product_id}:{market}:{locale}");

    if let Some((exp, v)) = PRODUCT_MEM.lock().unwrap().get(&key) {
        if *exp > Instant::now() {
            return Ok(v.clone());
        }
    }

    let url = format!(
        "https://displaycatalog.mp.microsoft.com/v7.0/products?bigIds={product_id}&market={market}&languages={locale},en-us&MS-CV=DGU1mcuYo0WMMp+F.1"
    );
    let res = crate::metadata::client().get(&url).timeout(Duration::from_secs(20)).send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("Microsoft Store answered {}", res.status().as_u16()));
    }
    let v: Value = res.json().await.map_err(|e| e.to_string())?;
    let p = v["Products"].as_array().and_then(|a| a.first()).ok_or_else(|| "Product not found in Microsoft Store".to_string())?;
    let item = parse_product_item(p, false).ok_or_else(|| "Product could not be read".to_string())?;
    let lp = &p["LocalizedProperties"][0];
    let imgs = lp["Images"].as_array().map(Vec::as_slice).unwrap_or(&[]);

    let screenshots: Vec<Value> = imgs
        .iter()
        .filter(|i| i["ImagePurpose"].as_str().is_some_and(|s| s.eq_ignore_ascii_case("Screenshot")))
        .filter_map(|i| i["Uri"].as_str().filter(|s| !s.is_empty()))
        .take(12)
        .map(|u| json!({ "thumb": normalize_img(u, 640), "full": normalize_img(u, 1920) }))
        .collect();

    let about = lp["ProductDescription"].as_str().unwrap_or("").trim().to_string();
    let short = lp["ShortDescription"].as_str().unwrap_or("").trim().to_string();
    let (released, coming_soon) = parse_release_date(p);
    let pfn = p["Properties"]["PackageFamilyName"].as_str().unwrap_or("").to_string();

    let bundle_parts = crate::xboxinstalls::bundle_contents(&product_id).await.map(|parts| {
        parts.into_iter().map(|(id, title)| json!({ "productId": id, "name": title })).collect::<Vec<_>>()
    });

    let mut full_item = item.clone();
    if let Value::Object(ref mut m) = full_item {
        m.insert("screenshots".into(), Value::Array(screenshots.clone()));
    }

    let out = json!({
        "source": "xbox",
        "productId": product_id,
        "pfn": pfn,
        "name": item["name"],
        "short": if short.is_empty() { item["short"].clone() } else { json!(short) },
        "about": about,
        "released": released,
        "comingSoon": coming_soon,
        "gamepass": true,
        "item": full_item,
        "screenshots": screenshots,
        "bundleParts": bundle_parts,
    });

    let now = Instant::now();
    let mut cache = PRODUCT_MEM.lock().unwrap();
    if cache.len() >= PRODUCT_CACHE_CAP {
        cache.retain(|_, (exp, _)| *exp > now);
        while cache.len() >= PRODUCT_CACHE_CAP {
            let Some(oldest) = cache.iter().min_by_key(|(_, (exp, _))| *exp).map(|(k, _)| k.clone()) else { break };
            cache.remove(&oldest);
        }
    }
    cache.insert(key, (now + PRODUCT_TTL, out.clone()));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_gamepass_product() {
        let raw = json!({
            "ProductId": "9nkx70bbcdrn",
            "ProductKind": "Game",
            "Properties": { "Categories": ["Racing & flying"] },
            "MarketProperties": [{ "OriginalReleaseDate": "2021-11-09T00:00:00.0000000Z" }],
            "LocalizedProperties": [{
                "ProductTitle": "Forza Horizon 5®",
                "DeveloperName": "Playground Games",
                "PublisherName": "Xbox Game Studios",
                "ShortDescription": "Your Ultimate Horizon Adventure awaits!",
                "Images": [
                    { "ImagePurpose": "Poster", "Uri": "//store-images.s-microsoft.com/poster.jpg" },
                    { "ImagePurpose": "SuperHeroArt", "Uri": "//store-images.s-microsoft.com/hero.jpg" }
                ]
            }]
        });
        let item = parse_product_item(&raw, false).unwrap();
        assert_eq!(item["productId"], "9NKX70BBCDRN");
        assert_eq!(item["appid"], "xbox:9NKX70BBCDRN");
        assert_eq!(item["source"], "xbox");
        assert_eq!(item["art"]["capsule"], "https://store-images.s-microsoft.com/poster.jpg?w=400");
        assert_eq!(item["art"]["hero"], "https://store-images.s-microsoft.com/hero.jpg?w=1920");
    }

    #[test]
    fn filters_addons() {
        let addon = json!({ "ProductId": "9NBLGGH4R315", "ProductKind": "Durable", "LocalizedProperties": [{ "ProductTitle": "DLC" }] });
        assert!(parse_product_item(&addon, false).is_none());
    }
}
