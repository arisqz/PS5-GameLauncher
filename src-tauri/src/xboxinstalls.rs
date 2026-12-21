//! Xbox PC games installed in the background, through the Microsoft Store's
//! install service: the one the Xbox app and the Store use themselves
//! (syshelper's storeInstall / storeVolumes / storeQueue / storeControl). No
//! window comes up; the game goes to the drive picked in the launcher's
//! install dialog (one with an app volume: the system drive, or one set up
//! for games in the Xbox app) and shows in the launcher's Downloads, where it
//! can be paused, resumed or cancelled.
//!
//! What else is in the service's queue for an Xbox game in the library (an
//! install started in the Xbox app, a Store update) shows there too. When an
//! item leaves the queue, the library scan (scanner::scan_xbox) has the game.

use crate::util::{now_ms, send};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        LazyLock, Mutex,
    },
    time::Duration,
};
use tauri::AppHandle;

/// How often the queue is read while something of ours is in it, and otherwise.
const FAST_MS: u64 = 1500;
const IDLE_MS: u64 = 20_000;
/// How long an install may wait in `Pending` while another Store item has failed.
const STUCK_PENDING_MS: i64 = 45_000;

#[derive(Clone, Default)]
struct Entry {
    product: String,
    game_id: String,
    name: String,
    /// A first install (not an update or a repair).
    install: bool,
    state: String,
    pct: f64,
    done: f64,
    total: f64,
    hresult: u64,
    speed: f64,
    since: i64,
    /// When `state` first entered `Pending` (0 when not pending).
    pending_since: i64,
    /// When `done` was read.
    at: i64,
    /// Started from the launcher.
    ours: bool,
    /// (when, bytes) over the last few seconds, for the speed.
    samples: VecDeque<(i64, f64)>,
}

/// Bytes per second over the last ~12 s: the Store counts bytes in steps of
/// about 100 MB, so a single poll's difference swings between 0 and a burst.
fn speed_of(samples: &mut VecDeque<(i64, f64)>, last: f64) -> f64 {
    let now = samples.back().map(|s| s.0).unwrap_or(0);
    while samples.len() > 2 && now - samples[0].0 > 12_000 {
        samples.pop_front();
    }
    let (Some(&(t0, d0)), Some(&(t1, d1))) = (samples.front(), samples.back()) else { return last };
    let dt = (t1 - t0) as f64 / 1000.0;
    if dt < 4.0 || d1 < d0 {
        return last;
    }
    (d1 - d0) / dt
}

#[derive(Default)]
struct State {
    /// The queue as last read: Xbox games in the library only.
    entries: Vec<Entry>,
    /// Cancelled from the launcher: no notification when they leave the queue.
    cancelled: HashSet<String>,
    /// "Download failed" was said for these (until they leave the queue).
    failed: HashSet<String>,
    last_sig: String,
    last_publish: i64,
}

static ST: LazyLock<Mutex<State>> = LazyLock::new(|| Mutex::new(State::default()));
static WAKE: LazyLock<tokio::sync::Notify> = LazyLock::new(tokio::sync::Notify::new);
static GEN: AtomicU64 = AtomicU64::new(0);
static STOPPED: AtomicBool = AtomicBool::new(false);

fn valid_product(id: &str) -> bool {
    id.len() == 12 && id.chars().all(|c| c.is_ascii_alphanumeric())
}

/// The library id of a package family (as scanner::scan_xbox and xboxlive.rs make them).
fn family_id(pfn: &str) -> String {
    format!("xbox-{}", pfn.split('_').next().unwrap_or(pfn).to_lowercase())
}

fn is_disk_full(hresult: u64) -> bool {
    matches!(hresult, 0x8007_0070 | 0x8007_0027 | 0x8007_04C7)
}

/// What went wrong, in words, from the Store's error code.
fn error_text(hresult: u64) -> &'static str {
    match hresult {
        0x803F_8001 | 0x803F_8003 | 0x803F_8004 => "This account doesn’t have a license for it. Get it in the Xbox app.",
        0x8007_0070 | 0x8007_0027 | 0x8007_04C7 => "Not enough storage space.",
        0x8024_4022 | 0x8024_4019 | 0x8024_401F => "Microsoft’s download service isn’t responding right now. Try again in a moment.",
        0x8007_2EE7 | 0x8007_2EFD | 0x8007_2EE2 | 0x8019_0193 => "The Microsoft Store can’t be reached. Check the internet connection.",
        0x8007_0422 => "The Microsoft Store’s install service is turned off.",
        _ => "The Microsoft Store couldn’t download it.",
    }
}

fn notify(app: &AppHandle, n: Value) {
    let mut out = json!({ "icon": "download", "kind": "downloads" });
    if let (Value::Object(o), Value::Object(m)) = (&mut out, n) {
        o.extend(m);
    }
    send(app, "notify", out);
}

/* ---------------------------------------------------------------- */
/* The Downloads list                                                */
/* ---------------------------------------------------------------- */

/// (status, phase) for the Downloads list, from the service's install state.
fn status_of(e: &Entry) -> Option<(&'static str, &'static str)> {
    Some(match e.state.as_str() {
        "Canceled" => return None,
        "Pending" | "ReadyToDownload" => ("queued", ""),
        "Starting" | "AcquiringLicense" => ("downloading", "preparing"),
        "Downloading" if e.total <= 1.0 => ("downloading", "preparing"),
        "Downloading" if e.pct >= 100.0 => ("installing", ""),
        "Downloading" => ("downloading", ""),
        "RestoringData" | "Installing" | "Completed" => ("installing", ""),
        "Error" => ("error", ""),
        s if s.starts_with("Paused") => ("paused", ""),
        _ => ("downloading", "preparing"),
    })
}

fn busy(e: &Entry) -> bool {
    status_of(e).is_some_and(|(s, _)| s != "paused" && s != "error")
}

pub fn items(_app: &AppHandle) -> Vec<Value> {
    let s = ST.lock().unwrap();
    s.entries
        .iter()
        // Cancelled here: gone from the list at once (the Store takes a while to let go of it).
        .filter(|e| !s.cancelled.contains(&e.product))
        .filter_map(|e| {
            let (status, phase) = status_of(e)?;
            let total = if e.total > 1.0 { e.total } else { 0.0 };
            let done = e.done.min(total);
            let downloading = status == "downloading" && phase.is_empty();
            let eta = if downloading && e.speed > 0.0 { json!(crate::util::js_round((total - done) / e.speed)) } else { Value::Null };
            Some(json!({
                "appid": format!("xbox:{}", e.product),
                "source": "xbox",
                "xbox": true,
                "gameId": e.game_id,
                "name": e.name,
                "status": status,
                "phase": phase,
                "install": e.install,
                "total": total,
                "done": done,
                "stageTotal": 0,
                "staged": 0,
                "speed": crate::util::js_round(if downloading { e.speed } else { 0.0 }),
                "eta": eta,
                "error": if status == "error" { error_text(e.hresult) } else { "" },
                "scheduled": 0,
                "launcherRunning": true,
                "since": e.since,
            }))
        })
        .collect()
}

pub fn any(_app: &AppHandle) -> bool {
    !ST.lock().unwrap().entries.is_empty()
}

fn publish(app: &AppHandle, now: bool) {
    {
        let mut s = ST.lock().unwrap();
        let t = now_ms();
        let sig = format!(
            "{}|{}",
            s.entries.iter().map(|e| format!("{}:{}:{}:{}", e.product, e.state, (e.done / 1e5) as u64, e.total as u64)).collect::<Vec<_>>().join(","),
            s.cancelled.len()
        );
        if sig == s.last_sig || (!now && t - s.last_publish < 700) {
            return;
        }
        s.last_sig = sig;
        s.last_publish = t;
    }
    send(app, "downloads:state", crate::steamdownloads::public_state(app));
}

/* ---------------------------------------------------------------- */
/* Reading the queue                                                 */
/* ---------------------------------------------------------------- */

fn entry_from(q: &Value) -> Entry {
    Entry {
        product: q["productId"].as_str().unwrap_or("").to_uppercase(),
        install: q["type"] == "Install",
        state: q["state"].as_str().unwrap_or("").to_string(),
        pct: q["pct"].as_f64().unwrap_or(0.0),
        done: q["done"].as_f64().unwrap_or(0.0),
        total: q["total"].as_f64().unwrap_or(0.0),
        hresult: q["hresult"].as_u64().unwrap_or(0),
        ..Default::default()
    }
}

/// Read the queue once: keep what belongs to the library's Xbox games, work
/// out speeds, and see what left it. True while something is moving.
async fn poll(app: &AppHandle) -> bool {
    let sys = crate::launcher(app).system.clone();
    let Ok(q) = sys.request("storeQueue", json!({}), 15_000).await else {
        return ST.lock().unwrap().entries.iter().any(busy);
    };
    // The library's Xbox games, by Store ID and by package family (no full library clone).
    let (by_product, by_id): (HashMap<String, (String, String)>, HashMap<String, String>) = crate::library::with_games(app, |games| {
        let mut by_product = HashMap::new();
        let mut by_id = HashMap::new();
        for g in games.iter().filter(|g| g["source"] == "xbox") {
            let id = g["id"].as_str().unwrap_or("").to_string();
            let name = g["name"].as_str().unwrap_or("").to_string();
            if let Some(p) = g["storeId"].as_str().filter(|p| valid_product(p)) {
                by_product.insert(p.to_uppercase(), (id.clone(), name.clone()));
            }
            by_id.insert(id, name);
        }
        (by_product, by_id)
    });
    let now = now_ms();
    // Any failed item in Windows' Store queue (often a Windows dependency the game needs)
    // that could be blocking one of our installs stuck in `Pending`.
    let blocker: Option<(String, String, u64)> = q
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| item["state"].as_str() == Some("Error"))
        .map(|item| {
            let pid = item["productId"].as_str().unwrap_or("").to_uppercase();
            let pfn = item["pfn"].as_str().unwrap_or("");
            let comp = pfn.split('_').next().unwrap_or(pfn).to_string();
            let hr = item["hresult"].as_u64().unwrap_or(0);
            (pid, comp, hr)
        });

    let (finished, failed_now, stuck_now) = {
        let mut s = ST.lock().unwrap();
        let old: HashMap<String, Entry> = s.entries.drain(..).map(|e| (e.product.clone(), e)).collect();
        let mut seen = HashSet::new();
        let mut failed_now = Vec::new();
        let mut stuck_now: Vec<(Entry, String, u64)> = Vec::new();
        for item in q.as_array().into_iter().flatten() {
            let mut e = entry_from(item);
            if !valid_product(&e.product) || !seen.insert(e.product.clone()) {
                continue;
            }
            let pfn = item["pfn"].as_str().unwrap_or("");
            let prev = old.get(&e.product);
            let game = by_product.get(&e.product).cloned().or_else(|| {
                let id = family_id(pfn);
                by_id.get(&id).map(|n| (id, n.clone()))
            });
            match (game, prev) {
                (Some((id, name)), _) => {
                    e.game_id = id;
                    e.name = crate::util::tidy_name(&name);
                }
                // Started here, though the library has no such game (any more).
                (None, Some(p)) if p.ours => {
                    e.game_id = p.game_id.clone();
                    e.name = p.name.clone();
                }
                _ => continue,
            }
            // Paused or starting again, the Store reports no sizes: keep the last ones.
            if let Some(p) = prev.filter(|p| e.total <= 1.0 && p.total > 1.0) {
                e.total = p.total;
                e.done = p.done;
                e.pct = p.pct;
            }
            e.at = now;
            e.since = prev.map(|p| p.since).unwrap_or(now);
            e.ours = prev.is_some_and(|p| p.ours);
            e.pending_since = if e.state == "Pending" {
                prev.map(|p| p.pending_since).filter(|&t| t > 0).unwrap_or(now)
            } else {
                0
            };
            if e.state == "Downloading" {
                let mut samples = prev.filter(|p| p.state == "Downloading").map(|p| p.samples.clone()).unwrap_or_default();
                samples.push_back((now, e.done));
                e.speed = speed_of(&mut samples, prev.map(|p| p.speed).unwrap_or(0.0));
                e.samples = samples;
            }
            // Waiting in `Pending` > 45 s while another item in Windows' Store queue has failed:
            // cancel it and report the blocking Windows component instead of spinning forever.
            if e.ours && e.state == "Pending" && now - e.pending_since > STUCK_PENDING_MS {
                if let Some((bpid, bcomp, bhr)) = &blocker {
                    if bpid != &e.product && !s.cancelled.contains(&e.product) {
                        s.cancelled.insert(e.product.clone());
                        stuck_now.push((e.clone(), bcomp.clone(), *bhr));
                        continue;
                    }
                }
            }
            if e.state == "Error" && !s.failed.contains(&e.product) {
                s.failed.insert(e.product.clone());
                failed_now.push(e.clone());
            } else if e.state != "Error" {
                s.failed.remove(&e.product);
            }
            s.entries.push(e);
        }
        // Gone from the queue (done, cancelled or dropped).
        let finished: Vec<Entry> = old.into_values().filter(|e| !seen.contains(&e.product)).collect();
        for e in &finished {
            s.failed.remove(&e.product);
        }
        (finished, failed_now, stuck_now)
    };
    for (e, comp, hr) in stuck_now {
        let comp_name = if comp.is_empty() { "a required Windows component" } else { comp.as_str() };
        eprintln!("[xbox] {} stuck behind failed dependency {} (0x{:08X}); cancelling", e.product, comp_name, hr);
        let _ = sys.request("storeControl", json!({ "productId": e.product, "action": "cancel" }), 10_000).await;
        let reason = if is_disk_full(hr) {
            format!("Not enough storage space for {comp_name}.")
        } else {
            format!("{comp_name} couldn’t download ({})", error_text(hr))
        };
        notify(app, json!({ "error": true, "icon": "info", "title": "Download failed", "body": format!("{} · {}", e.name, reason), "gameId": e.game_id }));
    }
    for e in failed_now {
        eprintln!("[xbox] {} failed: 0x{:08X}", e.product, e.hresult);
        notify(app, json!({ "error": true, "icon": "info", "title": if e.install { "Download failed" } else { "Update failed" }, "body": format!("{} · {}", e.name, error_text(e.hresult)), "gameId": e.game_id }));
    }
    if !finished.is_empty() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            for e in finished {
                finish(&app, e).await;
            }
        });
    }
    publish(app, false);
    ST.lock().unwrap().entries.iter().any(busy)
}

/// An item left the queue: rescan the library and say how it went.
async fn finish(app: &AppHandle, e: Entry) {
    let cancelled = ST.lock().unwrap().cancelled.remove(&e.product);
    publish(app, true);
    if cancelled {
        return;
    }
    // Windows registers the package as the item leaves the queue; give the scan a few tries.
    // Uninstalled titles without a PFN start as "xbox-title-<titleId>" and become
    // "xbox-<pkg>" once installed, so also match by Store ID.
    let mut installed = false;
    let mut final_id = e.game_id.clone();
    for i in 0..4 {
        if i > 0 {
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
        crate::library::scan(app, true).await;
        let hit = crate::library::with_games(app, |games| {
            games
                .iter()
                .find(|g| {
                    g["installed"] != false
                        && (g["id"].as_str() == Some(e.game_id.as_str())
                            || g["storeId"].as_str().is_some_and(|p| p.eq_ignore_ascii_case(&e.product)))
                })
                .and_then(|g| g["id"].as_str().map(str::to_string))
        });
        if let Some(id) = hit {
            installed = true;
            final_id = id;
            break;
        }
    }
    if installed {
        notify(app, json!({ "completedDownload": if e.install || e.pct >= 100.0 { Some(format!("xbox:{}", e.product)) } else { None }, "title": if e.install { "Download complete" } else { "Update complete" }, "body": e.name, "gameId": final_id }));
    } else if e.ours && e.install {
        notify(app, json!({ "error": true, "icon": "info", "title": "Download failed", "body": format!("{} · {}", e.name, error_text(e.hresult)), "gameId": e.game_id }));
    }
}

/* ---------------------------------------------------------------- */
/* Installing, pausing, cancelling                                   */
/* ---------------------------------------------------------------- */

fn product_of(g: &Value) -> Result<String, String> {
    let product = g["storeId"].as_str().unwrap_or("").to_uppercase();
    if valid_product(&product) {
        Ok(product)
    } else {
        Err("No Store ID".into())
    }
}

fn catalog_url(ids: &[&str]) -> String {
    let market = crate::steamstore::country();
    let joined = ids.join(",");
    format!("https://displaycatalog.mp.microsoft.com/v7.0/products?bigIds={joined}&market={market}&languages=en-US&MS-CV=DGU1mcuYo0WMMp+F.1")
}

/// Extract bundled child BigIds from a displaycatalog response, if the product is a bundle.
fn parse_bundle_ids(v: &Value) -> Vec<String> {
    let mut out = Vec::new();
    for p in v["Products"].as_array().into_iter().flatten() {
        for a in p["DisplaySkuAvailabilities"].as_array().into_iter().flatten() {
            let props = &a["Sku"]["Properties"];
            if props["IsBundle"] != Value::Bool(true) {
                continue;
            }
            for b in props["BundledSkus"].as_array().into_iter().flatten() {
                if let Some(id) = b["BigId"].as_str().filter(|s| valid_product(s)) {
                    let up = id.to_uppercase();
                    if !out.contains(&up) {
                        out.push(up);
                    }
                }
            }
        }
    }
    out
}

/// Extract installable child products (those with a PackageFamilyName) from a displaycatalog response,
/// preserving `order`.
fn parse_bundle_parts(v: &Value, order: &[String]) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for p in v["Products"].as_array().into_iter().flatten() {
        let has_pkg = p["Properties"]["PackageFamilyName"].as_str().is_some_and(|s| !s.is_empty());
        if !has_pkg {
            continue;
        }
        let Some(id) = p["ProductId"].as_str().filter(|s| valid_product(s)) else { continue };
        let title = p["LocalizedProperties"][0]["ProductTitle"].as_str().unwrap_or(id);
        out.push((id.to_uppercase(), crate::util::tidy_name(title)));
    }
    out.sort_by_key(|(id, _)| order.iter().position(|x| x == id).unwrap_or(usize::MAX));
    out
}

/// Windows' AppInstallManager can't install a bundle's own ID (e.g. Minecraft: Java & Bedrock Edition),
/// only the products inside it that have an actual package. Returns `None` if `product` is not a bundle.
pub async fn bundle_contents(product: &str) -> Option<Vec<(String, String)>> {
    let c = crate::metadata::client();
    let v: Value = c.get(catalog_url(&[product])).timeout(Duration::from_secs(15)).send().await.ok()?.json().await.ok()?;
    let child_ids = parse_bundle_ids(&v);
    if child_ids.is_empty() {
        return None;
    }
    let refs: Vec<&str> = child_ids.iter().map(String::as_str).collect();
    let v2: Value = c.get(catalog_url(&refs)).timeout(Duration::from_secs(15)).send().await.ok()?.json().await.ok()?;
    Some(parse_bundle_parts(&v2, &child_ids))
}

fn pc_sizes_from(v: &Value) -> (f64, f64) {
    let (mut total_dl, mut total_sz) = (0.0f64, 0.0f64);
    for prod in v["Products"].as_array().into_iter().flatten() {
        let (mut dl, mut sz) = (0.0f64, 0.0f64);
        for a in prod["DisplaySkuAvailabilities"].as_array().into_iter().flatten() {
            for p in a["Sku"]["Properties"]["Packages"].as_array().into_iter().flatten() {
                let pc = p["PlatformDependencies"].as_array().is_some_and(|d| d.iter().any(|x| x["PlatformName"] == "Windows.Desktop"));
                if pc {
                    dl = dl.max(crate::util::num(&p["MaxDownloadSizeInBytes"]));
                    sz = sz.max(crate::util::num(&p["MaxInstallSizeInBytes"]));
                }
            }
        }
        total_dl += dl;
        total_sz += if sz > 0.0 { sz } else { dl };
    }
    (total_dl, total_sz)
}

/// The PC package's download and install size from the Store's public catalog
/// (MSIXVC games give no install size: about what they download; bundles sum their child packages).
async fn catalog_size(product: &str) -> Option<(f64, f64)> {
    let c = crate::metadata::client();
    let v: Value = c.get(catalog_url(&[product])).timeout(Duration::from_secs(15)).send().await.ok()?.json().await.ok()?;
    let (download, size) = pc_sizes_from(&v);
    if download > 0.0 {
        return Some((download, if size > 0.0 { size } else { download }));
    }
    // Bundles carry sizes on their child products rather than the parent SKU.
    let child_ids = parse_bundle_ids(&v);
    if child_ids.is_empty() {
        return None;
    }
    let refs: Vec<&str> = child_ids.iter().map(String::as_str).collect();
    let v2: Value = c.get(catalog_url(&refs)).timeout(Duration::from_secs(15)).send().await.ok()?.json().await.ok()?;
    let (dl, sz) = pc_sizes_from(&v2);
    (dl > 0.0).then_some((dl, if sz > 0.0 { sz } else { dl }))
}

/// Where a game can go: the drives with an app volume (the system drive, and
/// those set up for games in the Xbox app), for the launcher's install dialog.
pub async fn install_info(app: &AppHandle, g: &Value) -> Result<Value, String> {
    let product = product_of(g)?;
    install_info_product(app, &product).await
}

/// Install-drive info for any Xbox/Microsoft Store product ID (library or Game Pass catalog).
pub async fn install_info_product(app: &AppHandle, product_raw: &str) -> Result<Value, String> {
    let product = product_raw.trim().to_uppercase();
    if !valid_product(&product) {
        return Err("No Store ID".into());
    }
    let sys = crate::launcher(app).system.clone();
    let (vols, drives, sizes) = tokio::join!(sys.request("storeVolumes", json!({}), 15_000), crate::storage::drives(app), catalog_size(&product));
    let mut libraries = Vec::new();
    let mut seen = HashSet::new();
    for v in vols?.as_array().into_iter().flatten().filter(|v| v["offline"] != true) {
        let store = v["path"].as_str().unwrap_or("");
        if store.len() < 3 || store.as_bytes()[1] != b':' {
            continue;
        }
        let letter = store[..2].to_uppercase();
        if !seen.insert(letter.clone()) {
            continue;
        }
        let games = format!("{letter}\\XboxGames");
        let d = drives.as_array().into_iter().flatten().find(|d| d["letter"].as_str() == Some(letter.as_str()));
        libraries.push(json!({
            "path": if crate::util::exists(&games) { games } else { store.to_string() },
            "drive": letter,
            "free": d.map(|d| d["free"].clone()).unwrap_or(json!(0)),
            "total": d.map(|d| d["total"].clone()).unwrap_or(json!(0)),
        }));
    }
    let (download, size) = sizes.unwrap_or((0.0, 0.0));
    Ok(json!({
        "libraries": libraries,
        "size": size,
        "download": download,
        "steamRunning": false,
        "gameRunning": false,
        "via": "xbox",
        "note": "Other drives can be set up for games in the Xbox app’s settings.",
    }))
}

async fn queue_one(app: &AppHandle, product: &str, name: &str, game_id: &str, drive: &str) -> Result<(), (bool, String)> {
    let sys = crate::launcher(app).system.clone();
    let r = sys
        .request("storeInstall", json!({ "productId": product, "drive": drive }), 130_000)
        .await
        .map_err(|e| (false, e))?;
    if let Some(err) = r["error"].as_str() {
        if r["notAllowed"] == Value::Bool(true) || err == "not_allowed" {
            return Err((true, "This Windows account doesn’t own this game or have an active Game Pass subscription.".into()));
        }
        return Err((false, format!("{err} (0x{:08X})", r["hresult"].as_u64().unwrap_or(0))));
    }
    let now = now_ms();
    let mut s = ST.lock().unwrap();
    s.cancelled.remove(product);
    let items = r["items"].as_array().cloned().unwrap_or_default();
    let first = items.iter().find(|i| i["productId"].as_str().is_some_and(|p| p.eq_ignore_ascii_case(product))).or(items.first());
    let mut e = first.map(entry_from).unwrap_or_default();
    e.product = product.to_string();
    e.install = true;
    if e.state.is_empty() {
        e.state = "Pending".into();
    }
    if e.state == "Pending" {
        e.pending_since = now;
    }
    e.game_id = game_id.to_string();
    e.name = name.to_string();
    e.since = now;
    e.ours = true;
    s.entries.retain(|x| x.product != product);
    s.entries.push(e);
    Ok(())
}

/// Install a library Xbox game through the Store's install service, on the
/// drive of `target` ("G:\XboxGames"; the Store's default drive when empty).
/// An error means it couldn't start (the caller opens the game's page instead).
pub async fn install(app: &AppHandle, g: &Value, target: &str) -> Result<Value, String> {
    let product = product_of(g)?;
    let game_id = g["id"].as_str().unwrap_or("").to_string();
    let name = crate::util::tidy_name(g["name"].as_str().unwrap_or(""));
    install_product(app, &product, &name, &game_id, target).await
}

/// Install any Xbox / Game Pass / Microsoft Store product (including bundles) by Store product ID.
pub async fn install_product(app: &AppHandle, product_raw: &str, name_raw: &str, game_id: &str, target: &str) -> Result<Value, String> {
    let product = product_raw.trim().to_uppercase();
    if !valid_product(&product) {
        return Err("No Store ID".into());
    }
    let drive = match target.get(..2) {
        Some(d) if d.as_bytes()[1] == b':' && d.as_bytes()[0].is_ascii_alphabetic() => d.to_uppercase(),
        _ => String::new(),
    };
    let sys = crate::launcher(app).system.clone();
    if !sys.available() {
        return Err("System helper is not available".into());
    }
    let display_name = if name_raw.trim().is_empty() { product.clone() } else { crate::util::tidy_name(name_raw) };
    let gid = if game_id.is_empty() { format!("xbox-store-{}", product.to_lowercase()) } else { game_id.to_string() };

    // Expand Store bundles into their installable sub-products so Windows' AppInstallManager doesn't reject them.
    if let Some(parts) = bundle_contents(&product).await {
        if parts.is_empty() {
            return Err("This bundle has no installable PC packages.".into());
        }
        eprintln!("[xbox] {product} is a bundle with {} installable package(s)", parts.len());
        let mut started = 0usize;
        let mut last_err = String::new();
        for (pid, title) in &parts {
            match queue_one(app, pid, title, &gid, &drive).await {
                Ok(()) => started += 1,
                Err((not_allowed, msg)) => {
                    eprintln!("[xbox] bundle part {pid} ({title}) skipped (not_allowed={not_allowed}): {msg}");
                    last_err = msg;
                }
            }
        }
        if started == 0 {
            return Err(if last_err.is_empty() { "The Microsoft Store won’t install this bundle’s games.".into() } else { last_err });
        }
    } else if let Err((_, msg)) = queue_one(app, &product, &display_name, &gid, &drive).await {
        return Err(msg);
    }

    notify(app, json!({ "title": "Downloading", "body": display_name, "gameId": gid }));
    publish(app, true);
    WAKE.notify_one();
    Ok(crate::steamdownloads::public_state(app))
}

/// Pause, resume or cancel an item in the queue (appid "xbox:<Store ID>").
pub async fn control(app: &AppHandle, product: &str, what: &str) -> Result<(), String> {
    let product = product.to_uppercase();
    if !valid_product(&product) || !matches!(what, "pause" | "resume" | "cancel") {
        return Err("That download can't be changed here.".into());
    }
    if what == "cancel" {
        ST.lock().unwrap().cancelled.insert(product.clone());
    }
    let sys = crate::launcher(app).system.clone();
    let r = sys.request("storeControl", json!({ "productId": product, "action": what }), 15_000).await;
    if r.as_ref().map(|v| *v != true).unwrap_or(true) {
        ST.lock().unwrap().cancelled.remove(&product);
        if let Err(e) = r {
            eprintln!("[xbox] {what} {product}: {e}");
        }
        return Err("That download isn’t in the Microsoft Store’s queue any more.".into());
    }
    WAKE.notify_one();
    Ok(())
}

/* ---------------------------------------------------------------- */
/* Start and stop                                                    */
/* ---------------------------------------------------------------- */

pub fn start(app: &AppHandle) {
    STOPPED.store(false, Ordering::SeqCst);
    let gen = GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(8)).await;
        loop {
            if GEN.load(Ordering::SeqCst) != gen || STOPPED.load(Ordering::SeqCst) {
                return;
            }
            // Only with Xbox games in the library (or something of ours in the queue).
            // Skip idle Store WinRT polling while asleep in-game unless a download is active.
            let has_queue = any(&app);
            let asleep = crate::games::asleep(&app);
            let wanted = crate::launcher(&app).system.available() && (has_queue || (!asleep && crate::library::has_source(&app, "xbox")));
            let moving = wanted && poll(&app).await;
            let wait = if moving { FAST_MS } else if asleep { 60_000 } else { IDLE_MS };
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(wait)) => {}
                _ = WAKE.notified() => {}
            }
        }
    });
}

pub fn stop() {
    STOPPED.store(true, Ordering::SeqCst);
    GEN.fetch_add(1, Ordering::SeqCst);
    WAKE.notify_one();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_states() {
        let e = |state: &str, pct: f64, total: f64| Entry { state: state.into(), pct, total, ..Default::default() };
        assert_eq!(status_of(&e("Pending", 0.0, 1.0)), Some(("queued", "")));
        assert_eq!(status_of(&e("Downloading", 0.0, 1.0)), Some(("downloading", "preparing")));
        assert_eq!(status_of(&e("Downloading", 40.0, 1e9)), Some(("downloading", "")));
        assert_eq!(status_of(&e("Downloading", 100.0, 1e9)), Some(("installing", "")));
        assert_eq!(status_of(&e("PausedWiFiRequired", 10.0, 1e9)), Some(("paused", "")));
        assert_eq!(status_of(&e("Canceled", 10.0, 1e9)), None);
        assert_eq!(family_id("SLOCLAP.ProjectRuntime_cse8z5zpmcvkt"), "xbox-sloclap.projectruntime");
        assert!(valid_product("9N5K7HWXL4Q6") && !valid_product("9N5K7HWXL4Q") && !valid_product("9N5K7HWXL4Q6&"));
    }

    #[test]
    fn smooths_speed() {
        // 100 MB steps every 3 s, polled every 1.5 s: about 33 MB/s, not 0 / 67 / 0.
        let mut s = VecDeque::new();
        let mut speed = 0.0;
        for i in 0..20i64 {
            s.push_back((i * 1500, ((i / 2) * 100_000_000) as f64));
            speed = speed_of(&mut s, speed);
        }
        assert!((speed - 33.3e6).abs() < 5e6, "{speed}");
        assert!(s.len() <= 10);
    }

    #[test]
    fn parses_bundles_and_errors() {
        let bundle = json!({
            "Products": [{
                "DisplaySkuAvailabilities": [{
                    "Sku": { "Properties": { "IsBundle": true, "BundledSkus": [
                        { "BigId": "9NBLGGH2JHXJ" },
                        { "BigId": "9PGW18NPBZV5" }
                    ] } }
                }]
            }]
        });
        let ids = parse_bundle_ids(&bundle);
        assert_eq!(ids, vec!["9NBLGGH2JHXJ", "9PGW18NPBZV5"]);
        let children = json!({
            "Products": [
                { "ProductId": "9PGW18NPBZV5", "Properties": { "PackageFamilyName": "Microsoft.MinecraftUWP_8wekyb3d8bbwe" }, "LocalizedProperties": [{ "ProductTitle": "Minecraft Launcher" }] },
                { "ProductId": "9NBLGGH2JHXJ", "Properties": { "PackageFamilyName": "" }, "LocalizedProperties": [{ "ProductTitle": "DLC Pack" }] }
            ]
        });
        let parts = parse_bundle_parts(&children, &ids);
        assert_eq!(parts, vec![("9PGW18NPBZV5".to_string(), "Minecraft Launcher".to_string())]);
        assert!(is_disk_full(0x8007_0070));
        assert!(error_text(0x8024_4022).contains("download service"));
    }
}
