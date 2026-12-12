//! Game theme music (port of main/thememusic.js; as on the PS5: a selected
//! game's music plays behind its hub). It is found on YouTube with yt-dlp
//! (ytdlp.rs, optional): a search for "<game> theme music", the best fitting
//! video's audio downloaded once into the data folder (thememusic\, the least
//! recently played go past 1 GB). A game can also have a chosen video, a file
//! of the player's own, or none. Which video a game uses is remembered in
//! thememusic.json. fetch_all() does this ahead of time for every installed game.

use crate::store::JsonStore;
use crate::util::{now_ms, send};
use crate::{launcher, ytdlp};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex,
    },
    time::UNIX_EPOCH,
};
use tauri::AppHandle;
use unicode_normalization::UnicodeNormalization;

const MATCHING: i64 = 3; // raise when the matching improves: remembered results are looked up again
const FOUND_FOR: i64 = 60 * 24 * 60 * 60 * 1000; // look again after 60 days
const NONE_FOR: i64 = 14 * 24 * 60 * 60 * 1000; // nothing fitting: try again after 14 days
const CACHE_MAX: u64 = 1024 * 1024 * 1024;
const MAX_FILE: u64 = 40 * 1024 * 1024;

static AUDIO_FILES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|webm)$").unwrap());
static VIDEO_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{11}$").unwrap());

// Video titles: what a game's theme is called, and what isn't one.
static THEME: LazyLock<Vec<(Regex, f64)>> = LazyLock::new(|| {
    vec![
        (Regex::new(r"\b(main theme|main menu|menu theme|menu music|title theme|title screen|theme song)\b").unwrap(), 4.0),
        (Regex::new(r"\btheme\b").unwrap(), 2.0),
        (Regex::new(r"\bmenu\b").unwrap(), 2.0),
        (Regex::new(r"\b(ost|soundtrack|score|music from the (video )?game)\b").unwrap(), 2.0),
        (Regex::new(r"\bofficial\b").unwrap(), 1.0),
        (Regex::new(r"\bmusic\b").unwrap(), 1.0),
    ]
});
static NOT_THEME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(\d+ ?hours?|1 ?hr|\d+ ?min(ute)?s?|extended|reaction|review|gameplay|walkthrough|playthrough|trailer|teaser|piano|guitar|violin|ocarina|kalimba|music box|cover|covers|performance|concert|remix|lofi|lo fi|8 ?bit|nightcore|slowed|reverb|tutorial|speedrun|live|ringtone|meme|parody|full album|all songs|every song|compilation)\b").unwrap()
});

/// Lower case, no accents or symbols: "Tom Clancy’s Siege™" → "tom clancy s siege".
fn norm(s: &str) -> String {
    let folded: String = s.nfkd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).collect::<String>().to_lowercase().replace('&', " and ");
    let cleaned: String = folded.chars().map(|c| if c.is_ascii_lowercase() || c.is_ascii_digit() { c } else { ' ' }).collect();
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

// Edition labels the music doesn't carry ("Horizon Zero Dawn Remastered").
static EDITION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)[\s:–-]*\b(remastered|remaster|remake|deluxe( edition)?|definitive edition|complete edition|ultimate edition|enhanced edition|special edition|anniversary edition|game of the year( edition)?|goty( edition)?|director'?s cut|hd)\s*$").unwrap()
});
const ROMAN: [(&str, &str); 9] = [("2", "ii"), ("3", "iii"), ("4", "iv"), ("5", "v"), ("6", "vi"), ("7", "vii"), ("8", "viii"), ("9", "ix"), ("10", "x")];

/// The game's name without demo/beta and edition labels or trademark signs.
fn clean_name(name: &str) -> String {
    static A: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\s*[-–:]\s*(open |closed )?(beta|demo|playtest|prologue|early access)\b.*$").unwrap());
    static B: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\s+(open |closed )?(beta|demo|playtest)$").unwrap());
    let s: String = name.chars().filter(|c| !matches!(c, '™' | '®' | '©')).collect();
    let s = A.replace(&s, "");
    let mut s = B.replace(&s, "").trim().to_string();
    for _ in 0..3 {
        if !EDITION.is_match(&s) {
            break;
        }
        s = EDITION.replace(&s, "").trim().to_string();
    }
    s
}

/// Whether a video title is about this game: most of its name's words are in
/// it (numbers as digits or roman numerals), or its initials ("GTA 5").
fn names_game(title: &str, name: &str) -> bool {
    let words: std::collections::HashSet<String> = norm(title).split(' ').map(str::to_string).collect();
    let has = |w: &str| words.contains(w) || ROMAN.iter().any(|(d, r)| (*d == w && words.contains(*r)) || (*r == w && words.contains(*d)));
    let normalized = norm(name);
    let name_words: Vec<&str> = normalized.split(' ').filter(|w| w.len() > 1 || w.chars().any(|c| c.is_ascii_digit())).collect();
    if name_words.is_empty() {
        return false;
    }
    let found = name_words.iter().filter(|w| has(w)).count();
    if found == name_words.len() || (name_words.len() >= 3 && found as f64 / name_words.len() as f64 >= 0.75) {
        return true;
    }
    // Initials of the words before a number: "grand theft auto 5" → "gta" and "5".
    let is_num = |w: &str| w.chars().all(|c| c.is_ascii_digit()) || ROMAN.iter().any(|(_, r)| *r == w);
    let letters: Vec<&str> = name_words.iter().copied().filter(|w| !is_num(w)).collect();
    let digits: Vec<&str> = name_words.iter().copied().filter(|w| is_num(w)).collect();
    letters.len() >= 2 && words.contains(&letters.iter().map(|w| &w[..1]).collect::<String>()) && digits.iter().all(|w| has(w))
}

/// The name, and how videos may shorten it: without a franchise owner ("Tom Clancy's …") or a subtitle.
fn aliases(name: &str) -> Vec<String> {
    static OWNER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Z][\w.]*(\s[A-Z][\w.]*)?['’]s\s+(.+)$").unwrap());
    static SPLIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*[:–]\s*|\s+-\s+").unwrap());
    let mut out = vec![name.to_string()];
    if let Some(c) = OWNER.captures(name) {
        if norm(&c[2]).split(' ').count() >= 2 {
            out.push(c[2].to_string());
        }
    }
    let short = SPLIT.split(name).next().unwrap_or("").trim().to_string();
    if short != name && norm(&short).split(' ').count() >= 2 {
        out.push(short);
    }
    out
}

/// How well a search result fits as the game's theme: a score, or -1.
fn video_score(v: &Value, name: &str, rank: usize) -> f64 {
    let title = v["title"].as_str().unwrap_or("");
    let t = norm(title);
    if !aliases(name).iter().any(|n| names_game(title, n)) || NOT_THEME.is_match(&t) {
        return -1.0;
    }
    let dur = crate::util::num(&v["duration"]);
    if dur != 0.0 && !(40.0..=900.0).contains(&dur) {
        return -1.0;
    }
    let mut score: f64 = THEME.iter().map(|(re, w)| if re.is_match(&t) { *w } else { 0.0 }).sum();
    if score < 2.0 {
        return -1.0; // not called a theme, soundtrack or music at all
    }
    if dur > 420.0 {
        score -= 1.0; // long medleys loop less well
    }
    score - rank as f64 * 0.3
}

fn to_track(v: &Value) -> Value {
    json!({ "key": format!("yt:{}", crate::util::js_str(&v["id"])), "source": "youtube", "id": v["id"], "title": v["title"], "channel": v["channel"].as_str().filter(|c| !c.is_empty()).or(v["uploader"].as_str()).unwrap_or(""), "duration": if crate::util::truthy(&v["duration"]) { v["duration"].clone() } else { json!(0) } })
}

type Job = Arc<tokio::sync::Mutex<()>>;

pub struct ThemeMusic {
    cache_dir: PathBuf,
    store: crate::store::Shared,
    finding: Mutex<HashMap<String, Job>>,
    downloads: Mutex<HashMap<String, (Job, Arc<AtomicBool>)>>,
    previewing: Mutex<Option<(String, Arc<AtomicBool>)>>,
    fetch: Mutex<Value>,
    new_queue: tokio::sync::Mutex<()>,
}

impl ThemeMusic {
    pub fn new(data_dir: &Path) -> Self {
        let mut store = JsonStore::load(data_dir.join("thememusic.json"), json!({ "games": {} }));
        if !store.data["games"].is_object() {
            store.data["games"] = json!({});
        }
        Self {
            cache_dir: data_dir.join("thememusic"),
            store: store.shared(),
            finding: Mutex::new(HashMap::new()),
            downloads: Mutex::new(HashMap::new()),
            previewing: Mutex::new(None),
            fetch: Mutex::new(json!({ "running": false, "done": 0, "total": 0, "found": 0, "current": null, "stopping": false })),
            new_queue: tokio::sync::Mutex::new(()),
        }
    }
}

fn tm(app: &AppHandle) -> &ThemeMusic {
    &launcher(app).inner().theme
}

pub fn init(_app: &AppHandle) {}

pub fn fetch_state(app: &AppHandle) -> Value {
    tm(app).fetch.lock().unwrap().clone()
}

fn set_fetch(app: &AppHandle, f: impl FnOnce(&mut Value)) {
    let v = {
        let mut g = tm(app).fetch.lock().unwrap();
        f(&mut g);
        g.clone()
    };
    send(app, "theme:fetch", v);
}

/// Find and download the theme of every game given (Settings › Sound › Get
/// Theme Music for All Games), two at a time. Games set to off or to a file of
/// their own are skipped. Progress goes out as 'theme:fetch'.
pub async fn fetch_all(app: &AppHandle, games: Vec<Value>) -> Value {
    if tm(app).fetch.lock().unwrap()["running"] == true || !launcher(app).ytdlp.installed() {
        return fetch_state(app);
    }
    let todo: Vec<Value> = games.into_iter().filter(|g| !matches!(g["themeMusic"]["mode"].as_str(), Some("off" | "file"))).collect();
    let total = todo.len();
    set_fetch(app, |f| *f = json!({ "running": true, "done": 0, "total": total, "found": 0, "current": null, "stopping": false }));
    let todo = Arc::new(todo);
    let next = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let worker = |app: AppHandle, todo: Arc<Vec<Value>>, next: Arc<std::sync::atomic::AtomicUsize>| async move {
        loop {
            if fetch_state(&app)["stopping"] == true {
                break;
            }
            let i = next.fetch_add(1, Ordering::SeqCst);
            let Some(g) = todo.get(i) else { break };
            set_fetch(&app, |f| f["current"] = g["name"].clone());
            if let Some(tr) = find(&app, g).await {
                if tr["source"] == "youtube" && fetch_state(&app)["stopping"] != true {
                    if download(&app, tr["id"].as_str().unwrap_or(""), false).await.is_some() {
                        set_fetch(&app, |f| f["found"] = json!(f["found"].as_u64().unwrap_or(0) + 1));
                    }
                }
            }
            set_fetch(&app, |f| f["done"] = json!(f["done"].as_u64().unwrap_or(0) + 1));
        }
    };
    tokio::join!(worker(app.clone(), todo.clone(), next.clone()), worker(app.clone(), todo, next));
    set_fetch(app, |f| {
        f["running"] = json!(false);
        f["current"] = Value::Null;
    });
    fetch_state(app)
}

/// Games that just appeared installed: their themes, quietly, one after another.
pub fn fetch_new(app: &AppHandle, games: Vec<Value>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _turn = tm(&app).new_queue.lock().await;
        for g in games {
            if crate::setting(&app, "gameResourceSaving") != false && !launcher(&app).monitor.is_empty() { break; }
            if let Some(tr) = find(&app, &g).await {
                if tr["source"] == "youtube" {
                    download(&app, tr["id"].as_str().unwrap_or(""), false).await;
                }
            }
        }
    });
}

/// Stop optional background audio downloads on entering a game, not the game itself.
pub fn stop_for_game(app: &AppHandle) {
    stop_fetch(app);
    for (_, stop) in tm(app).downloads.lock().unwrap().values() {
        stop.store(true, Ordering::SeqCst);
    }
}

pub fn stop_fetch(app: &AppHandle) {
    let t = tm(app);
    {
        let mut f = t.fetch.lock().unwrap();
        if f["running"] != true {
            return;
        }
        f["stopping"] = json!(true);
    }
    for (_, stop) in t.downloads.lock().unwrap().values() {
        stop.store(true, Ordering::SeqCst);
    }
}

/// What plays for a game: { key, source, title, … } or None.
pub async fn find(app: &AppHandle, game: &Value) -> Option<Value> {
    if !game.is_object() {
        return None;
    }
    let pick = &game["themeMusic"];
    if pick["mode"] == "off" {
        return None;
    }
    if pick["mode"] == "file" && crate::util::truthy(&pick["path"]) {
        let p = pick["path"].as_str().unwrap_or("");
        let base = crate::util::basename(p);
        let title = match base.rfind('.') {
            Some(i) => base[..i].to_string(),
            None => base,
        };
        return Some(json!({ "key": format!("file:{p}"), "source": "file", "title": title, "path": p }));
    }
    if !launcher(app).ytdlp.installed() {
        return None;
    }
    if pick["mode"] == "track" && crate::util::truthy(&pick["id"]) {
        let mut t = json!({ "key": format!("yt:{}", crate::util::js_str(&pick["id"])) });
        if let (Value::Object(o), Value::Object(p)) = (&mut t, pick) {
            for (k, v) in p {
                o.insert(k.clone(), v.clone());
            }
            o.insert("source".into(), json!("youtube"));
        }
        return Some(t);
    }
    auto(app, game).await
}

fn cached_choice(app: &AppHandle, game: &Value) -> Option<Option<Value>> {
    let id = game["id"].as_str().unwrap_or("");
    let store = tm(app).store.lock().unwrap();
    let c = &store.data["games"][id];
    let fresh_for = if c["none"] == true { NONE_FOR } else { FOUND_FOR };
    if c.is_object() && c["name"] == game["name"] && c["v"].as_i64() == Some(MATCHING) && now_ms() - c["at"].as_i64().unwrap_or(0) < fresh_for {
        return Some(if c["none"] == true { None } else { Some(to_track(c)) });
    }
    None
}

/// The automatically found video (remembered per game).
async fn auto(app: &AppHandle, game: &Value) -> Option<Value> {
    if let Some(c) = cached_choice(app, game) {
        return c;
    }
    let id = game["id"].as_str().unwrap_or("").to_string();
    let job = tm(app).finding.lock().unwrap().entry(id.clone()).or_default().clone();
    let _one = job.lock().await;
    // Found meanwhile by the one before.
    if let Some(c) = cached_choice(app, game) {
        return c;
    }
    let name = game["name"].as_str().unwrap_or("").to_string();
    let r = search(app, &name).await;
    tm(app).finding.lock().unwrap().remove(&id);
    // Offline or yt-dlp failed: nothing now, and nothing remembered.
    let v = r.ok()?;
    {
        let t = tm(app);
        let mut store = t.store.lock().unwrap();
        store.data["games"][&id] = match &v {
            Some(v) => json!({ "name": name, "at": now_ms(), "v": MATCHING, "id": v["id"], "title": v["title"], "channel": v["channel"], "duration": v["duration"] }),
            None => json!({ "name": name, "at": now_ms(), "v": MATCHING, "none": true }),
        };
    }
    crate::store::save_soon(&tm(app).store, 400);
    v.as_ref().map(to_track)
}

async fn results(app: &AppHandle, query: &str, count: u32) -> Result<Vec<Value>, String> {
    let out = ytdlp::run(app, &["--flat-playlist".into(), "-J".into(), format!("ytsearch{count}:{query}")], 45000, None).await?;
    let j: Value = serde_json::from_str(&out).map_err(|e| e.to_string())?;
    Ok(j["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v.is_object() && VIDEO_ID.is_match(v["id"].as_str().unwrap_or("")))
        .map(|v| {
            json!({
                "id": v["id"], "title": v["title"].as_str().unwrap_or(""),
                "channel": v["channel"].as_str().filter(|c| !c.is_empty()).or(v["uploader"].as_str()).unwrap_or(""),
                "duration": crate::util::js_round(crate::util::num(&v["duration"])),
            })
        })
        .collect())
}

/// The best fitting video for a game's name, or None.
async fn search(app: &AppHandle, name: &str) -> Result<Option<Value>, String> {
    let clean = clean_name(name);
    let list = results(app, &format!("{clean} theme music"), 10).await?;
    let mut scored: Vec<(f64, Value)> = list.into_iter().enumerate().map(|(i, v)| (video_score(&v, &clean, i), v)).filter(|x| x.0 >= 0.0).collect();
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    Ok(scored.into_iter().next().map(|x| x.1))
}

/// Videos to choose from (Options › Theme Music).
pub async fn candidates(app: &AppHandle, term: &str, is_game: bool) -> Result<Value, String> {
    let q = if is_game { format!("{} theme music", clean_name(term)) } else { term.to_string() };
    Ok(Value::Array(results(app, &q, 15).await?.iter().filter(|v| crate::util::num(&v["duration"]) == 0.0 || crate::util::num(&v["duration"]) <= 900.0).map(to_track).collect()))
}

/// The audio of a track (from find() or candidates()), as bytes. preview: one tried out in the picker.
pub async fn audio(app: &AppHandle, track: Option<Value>, preview: bool) -> Result<Option<Vec<u8>>, String> {
    let Some(track) = track else { return Ok(None) };
    if track["source"] == "file" {
        let p = track["path"].as_str().unwrap_or("").to_string();
        if !AUDIO_FILES.is_match(&p) {
            return Err("This file type can’t be played.".into());
        }
        let m = tokio::fs::metadata(&p).await.map_err(|e| e.to_string())?;
        if !m.is_file() || m.len() > MAX_FILE {
            return Err("This file can’t be used as theme music.".into());
        }
        return tokio::fs::read(&p).await.map(Some).map_err(|e| e.to_string());
    }
    let id = track["id"].as_str().unwrap_or("");
    if !VIDEO_ID.is_match(id) {
        return Ok(None);
    }
    let Some(file) = download(app, id, preview).await else { return Ok(None) };
    // Recently played: kept longest.
    if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&file) {
        let now = std::time::SystemTime::now();
        let _ = f.set_times(std::fs::FileTimes::new().set_modified(now).set_accessed(now));
    }
    tokio::fs::read(&file).await.map(Some).map_err(|e| e.to_string())
}

fn cached(dir: &Path, id: &str) -> Option<PathBuf> {
    std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .find(|n| n.starts_with(&format!("{id}.")) && !n.ends_with(".part") && AUDIO_FILES.is_match(n))
        .map(|n| dir.join(n))
}

/// The video's audio in the cache (downloaded first if needed): its path.
async fn download(app: &AppHandle, id: &str, preview: bool) -> Option<PathBuf> {
    if crate::setting(app, "gameResourceSaving") != false && !launcher(app).monitor.is_empty() { return cached(&tm(app).cache_dir, id); }
    let t = tm(app);
    let (job, stop, fresh) = {
        let mut d = t.downloads.lock().unwrap();
        match d.get(id) {
            Some((j, s)) => (j.clone(), s.clone(), false),
            None => {
                let e = (Job::default(), Arc::new(AtomicBool::new(false)));
                d.insert(id.to_string(), e.clone());
                (e.0, e.1, true)
            }
        }
    };
    if !fresh {
        // The same video is on its way already: wait for it.
        let _w = job.lock().await;
        return cached(&t.cache_dir, id);
    }
    let _one = job.lock().await;
    // Trying out another video in the picker: the previous try's download stops.
    if preview {
        let mut p = t.previewing.lock().unwrap();
        if let Some((pid, ps)) = p.as_ref() {
            if pid != id {
                ps.store(true, Ordering::SeqCst);
            }
        }
        *p = Some((id.to_string(), stop.clone()));
    }
    let r = async {
        if let Some(have) = cached(&t.cache_dir, id) {
            return Some(have);
        }
        let _ = tokio::fs::create_dir_all(&t.cache_dir).await;
        let tpl = t.cache_dir.join("%(id)s.%(ext)s").to_string_lossy().into_owned();
        let args: Vec<String> = ["-f", "bestaudio[ext=m4a]/bestaudio", "--no-playlist", "--max-filesize", "40M", "-o", &tpl, "--print", "after_move:filepath", &format!("https://www.youtube.com/watch?v={id}")].iter().map(|s| s.to_string()).collect();
        let out = ytdlp::run(app, &args, 120000, Some(stop.clone())).await.ok()?;
        let file = out.trim().lines().last().unwrap_or("").trim().to_string();
        let a = app.clone();
        tauri::async_runtime::spawn(async move { trim(&a).await });
        if !file.is_empty() && Path::new(&file).exists() {
            Some(PathBuf::from(file))
        } else {
            cached(&t.cache_dir, id)
        }
    }
    .await;
    t.downloads.lock().unwrap().remove(id);
    {
        let mut p = t.previewing.lock().unwrap();
        if p.as_ref().is_some_and(|(pid, _)| pid == id) {
            *p = None;
        }
    }
    r
}

/// Keep the cache under its size: the least recently played go first.
async fn trim(app: &AppHandle) {
    let dir = tm(app).cache_dir.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        let Ok(rd) = std::fs::read_dir(&dir) else { return };
        let mut files: Vec<(PathBuf, u64, i64, bool)> = rd
            .flatten()
            .filter_map(|e| {
                let m = e.metadata().ok().filter(|m| m.is_file())?;
                let at = m.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as i64;
                Some((e.path(), m.len(), at, e.file_name().to_string_lossy().ends_with(".part")))
            })
            .collect();
        let mut total: u64 = files.iter().map(|f| f.1).sum();
        files.sort_by_key(|f| f.2);
        for (p, size, at, part) in files {
            // Stale partial downloads (stopped or failed) go regardless.
            if !(total > CACHE_MAX || (part && now_ms() - at > 60 * 60 * 1000)) {
                continue;
            }
            let _ = std::fs::remove_file(&p);
            total = total.saturating_sub(size);
        }
    })
    .await;
}

pub async fn cache_size(app: &AppHandle) -> u64 {
    let dir = tm(app).cache_dir.clone();
    tauri::async_runtime::spawn_blocking(move || std::fs::read_dir(&dir).map(|rd| rd.flatten().map(|e| e.metadata().map(|m| m.len()).unwrap_or(0)).sum()).unwrap_or(0)).await.unwrap_or(0)
}

pub async fn clear_cache(app: &AppHandle) {
    let _ = tokio::fs::remove_dir_all(&tm(app).cache_dir).await;
}

/// A choice from the renderer, kept to what find() understands.
pub fn sanitize_choice(c: &Value) -> Option<Value> {
    if !crate::util::truthy(c) || c["mode"] == "auto" {
        return None;
    }
    match c["mode"].as_str() {
        Some("off") => Some(json!({ "mode": "off" })),
        Some("file") if c["path"].as_str().is_some_and(|p| AUDIO_FILES.is_match(p)) => Some(json!({ "mode": "file", "path": c["path"] })),
        Some("track") if VIDEO_ID.is_match(&crate::util::js_str(&c["id"])) => {
            let s = |v: &Value| v.as_str().map(|s| json!(s.chars().take(300).collect::<String>()));
            let mut m = serde_json::Map::new();
            m.insert("mode".into(), json!("track"));
            m.insert("source".into(), json!("youtube"));
            m.insert("id".into(), json!(crate::util::js_str(&c["id"])));
            if let Some(t) = s(&c["title"]) {
                m.insert("title".into(), t);
            }
            if let Some(ch) = s(&c["channel"]) {
                m.insert("channel".into(), ch);
            }
            Some(Value::Object(m))
        }
        _ => None,
    }
}
