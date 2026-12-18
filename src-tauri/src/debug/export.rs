//! Manual, local export. Never pass the original session file or the raw
//! Chromium stream to the ZIP writer. Recover only sessions marked by this build.
use super::*;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom};
use std::path::Path;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

#[cfg(test)]
mod tests;

static EXPORTING: AtomicBool = AtomicBool::new(false);
pub(super) fn busy() -> bool {
    EXPORTING.load(Ordering::Acquire)
}

pub(super) fn rotate(path: &Path) -> std::io::Result<()> {
    let mut f = File::open(path)?;
    f.seek(SeekFrom::End(-2 * 1024 * 1024))?;
    let mut bytes = Vec::new();
    f.read_to_end(&mut bytes)?;
    let start = bytes.iter().position(|&b| b == b'\n').map_or(0, |i| i + 1);
    fs::write(path, &bytes[start..])
}
struct Export;
impl Drop for Export {
    fn drop(&mut self) {
        EXPORTING.store(false, Ordering::Release);
    }
}
struct Temporary(PathBuf);
impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn valid_session(s: &str) -> bool {
    s.strip_prefix("session-")
        .and_then(|v| v.strip_suffix(".jsonl"))
        .is_some_and(|v| !v.is_empty() && v.len() < 48 && v.bytes().all(|b| b.is_ascii_digit() || b"-_".contains(&b)))
}

pub(super) fn begin(dir: &Path, session: &Path) {
    let marker = dir.join("recording-v1");
    if let Ok(previous) = fs::read_to_string(&marker) {
        if valid_session(&previous) && dir.join(&previous).is_file() {
            let _ = crate::util::atomic_write(&dir.join("interrupted-v1"), previous);
        }
    }
    if let Some(name) = session.file_name().and_then(|n| n.to_str()) {
        let _ = crate::util::atomic_write(&marker, name);
    }
}
pub(super) fn recovery(dir: &Path) -> Option<PathBuf> {
    let name = fs::read_to_string(dir.join("interrupted-v1")).ok()?;
    if !valid_session(&name) {
        return None;
    }
    let path = dir.join(name);
    path.is_file().then_some(path)
}

// A bounded tail also works if a crash tore the last JSONL write.
fn recovered(path: &Path) -> std::io::Result<Value> {
    let mut f = File::open(path)?;
    let len = f.metadata()?.len();
    f.seek(SeekFrom::Start(len.saturating_sub(2 * 1024 * 1024)))?;
    let mut bytes = Vec::new();
    f.take(2 * 1024 * 1024).read_to_end(&mut bytes)?;
    let mut records: Vec<Value> = bytes
        .split(|&b| b == b'\n')
        .rev()
        .filter_map(|line| serde_json::from_slice(line).ok())
        .take(2000)
        .collect();
    records.reverse();
    if records.is_empty() {
        return Err(std::io::Error::other("No complete diagnostic records survived."));
    }
    let info = records.iter().find(|r| r["type"] == "start").map(|r| r["info"].clone()).or_else(|| {
        // The first record can be well outside the bounded recovery tail.
        let mut line = Vec::new();
        BufReader::new(File::open(path).ok()?.take(16 * 1024)).read_until(b'\n', &mut line).ok()?;
        let first = serde_json::from_slice::<Value>(&line).ok()?;
        (first["type"] == "start").then(|| first["info"].clone())
    });
    Ok(json!({"info":info,"native":records,"recovered":true,"traceStatus":"unavailable after interruption"}))
}

// A single export model for normal reports and crash recovery. Paths, names,
// free-form exceptions and authentication data are removed before serialization.
fn scrub(v: &mut Value) {
    match v {
        Value::Array(values) => values.iter_mut().for_each(scrub),
        Value::Object(o) => {
            o.retain(|key, value| {
                if key == "image" && value.is_number() {
                    return true;
                } // tile fallback count
                !matches!(
                    key.to_ascii_lowercase().as_str(),
                    "game"
                        | "image"
                        | "name"
                        | "path"
                        | "url"
                        | "err"
                        | "message"
                        | "username"
                        | "token"
                        | "authorization"
                        | "apikey"
                        | "password"
                        | "serial"
                        | "address"
                        | "allowed"
                        | "cookie"
                        | "deviceid"
                        | "devicepath"
                        | "sound"
                )
            });
            o.values_mut().for_each(scrub);
        }
        Value::String(s)
            if s.len() > 180 || s.contains(['\\', '/', '?', '=', '@', '\n', '\r']) || s.to_ascii_lowercase().contains("bearer ") =>
        {
            *s = "[redacted]".into()
        }
        _ => {}
    }
}

fn write_bundle(dir: &Path, mut out: Value, raw: Option<PathBuf>) -> std::io::Result<Value> {
    let id = stamp();
    let name = format!("PS5GL-Diagnostics-{id}.zip");
    let path = dir.join(&name);
    let partial = Temporary(path.with_extension("zip.part"));
    let clean = Temporary(dir.join(format!("filtered-{id}.gz.part")));
    let mut trace = None;
    if let Some(raw) = raw.map(Temporary) {
        let result = File::open(&raw.0).and_then(|f| {
            let mut dest = BufWriter::new(File::create(&clean.0)?);
            trace::filter(BufReader::new(f), &mut dest)?;
            dest.flush()?;
            File::open(&clean.0)
        });
        if let Ok(file) = result {
            trace = Some(file);
            out["traceStatus"] = json!("included");
            out["trace"] = json!("chromium-trace.json.gz");
        } else {
            out["traceStatus"] = json!("filter or validation failed");
        }
    }
    scrub(&mut out);
    let mut zip = ZipWriter::new(BufWriter::new(File::create(&partial.0)?));
    let deflate = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut errors = Vec::new();
    zip.start_file("session.jsonl", deflate)?;
    for v in out["native"].as_array().into_iter().flatten() {
        serde_json::to_writer(&mut zip, v)?;
        zip.write_all(b"\n")?;
        if v["type"] == "error" || v["k"] == "error" || v["ok"] == false || v["error"].is_string() {
            errors.push(v);
        }
    }
    let info = &out["info"];
    let summary = format!(
        "PS5 Game Launcher diagnostics\nVersion  {}\nInstall  {}\nWebView2  {}\nView  {}\nRecovered  {}\nTrace  {}\nError records  {}\n\n\
         Times are Unix milliseconds. Session contains the report window or the surviving tail after an interruption. \
         Trace labels and arguments are filtered. Review the files before sharing.\n",
        info["version"].as_str().unwrap_or("unknown"),
        info["installation"].as_str().unwrap_or("unknown"),
        info["webview2"].as_str().unwrap_or("unknown"),
        out["page"]["screen"].as_str().unwrap_or("unknown"),
        out["recovered"] == true,
        out["traceStatus"].as_str().unwrap_or("unknown"),
        errors.len()
    );
    zip.start_file("summary.txt", deflate)?;
    zip.write_all(summary.as_bytes())?;
    for (file, value) in [
        ("system.json", &out["info"]),
        ("controllers.json", &out["controllers"]),
        (
            "rendering.json",
            &json!({"tiles":out["page"]["tiles"],"size":out["page"]["size"],"window":out["window"],"capture":out["capture"],"backend":out["backend"]}),
        ),
        ("errors.json", &json!(errors)),
        ("report.json", &out),
    ] {
        if !value.is_null() {
            zip.start_file(file, deflate)?;
            serde_json::to_writer(&mut zip, value)?;
        }
    }
    if let Some(mut file) = trace {
        zip.start_file(
            "chromium-trace.json.gz",
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
        )?;
        std::io::copy(&mut file, &mut zip)?;
    }
    let mut writer = zip.finish()?;
    writer.flush()?;
    writer.get_ref().sync_all()?;
    drop(writer);
    fs::rename(&partial.0, &path)?;
    // Bound the number of large local archives even within a long session.
    let mut archives: Vec<_> = fs::read_dir(dir)?
        .flatten()
        .map(|f| f.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("PS5GL-Diagnostics-") && n.ends_with(".zip"))
        })
        .collect();
    archives.sort();
    for old in archives.iter().rev().skip(5) {
        let _ = fs::remove_file(old);
    }
    Ok(json!({"file":name,"trace":out["traceStatus"]=="included","traceStatus":out["traceStatus"]}))
}

pub async fn export(app: &AppHandle, from: &str, page: Option<Value>) -> Result<Value, String> {
    if !on() {
        return Err("Debug mode is off.".into());
    }
    if EXPORTING.swap(true, Ordering::AcqRel) {
        return Err("Another diagnostic export is in progress.".into());
    }
    let _guard = Export;
    let dir = dir(app);
    let result = if let Some(page) = page {
        let t = now();
        note("mark", json!({"from":from,"reason":page["reason"]}));
        let native: Vec<_> = REC
            .lock()
            .unwrap()
            .ring
            .iter()
            .filter(|v| v["t"].as_f64().unwrap_or_default() >= t - 30_000.)
            .cloned()
            .collect();
        let mut out = json!({"t":t,"from":from,"info":info(app),"page":page,"native":native,"window":events::window(app)});
        let requested = truthy(&setting(app, "debugTrace"));
        let recording = TRACING.load(Ordering::Relaxed);
        out["traceStatus"] = json!(if !requested {
            "off"
        } else if !PORT_OPEN.load(Ordering::Relaxed) {
            "restart required"
        } else if !recording {
            "not recording"
        } else {
            "recording or write failed"
        });
        let h = app.clone();
        let snapshot = tokio::task::spawn_blocking(move || (hardware::snapshot(), events::capture(&h)));
        let system = launcher(app).system.clone();
        let (raw, controllers, outputs) = tokio::join!(
            async {
                if requested && recording {
                    dump_trace().await
                } else {
                    None
                }
            },
            events::controllers(app),
            system.request("audioOutputs", json!({}), 2500)
        );
        if let Ok(outputs) = outputs {
            out["audio"] = events::audio(&outputs);
        }
        out["controllers"] = controllers;
        out["controllers"]["browserPads"] = out["page"]["pads"].clone();
        out["backend"] = BACKEND.lock().unwrap().clone();
        if let Ok((hardware, capture)) = snapshot.await {
            out["info"]["hardware"] = hardware;
            out["capture"] = capture;
        }
        tokio::task::spawn_blocking(move || write_bundle(&dir, out, raw)).await
    } else {
        tokio::task::spawn_blocking(move || {
            let path = recovery(&dir).ok_or_else(|| std::io::Error::other("No interrupted debug session."))?;
            let result = write_bundle(&dir, recovered(&path)?, None)?;
            let _ = fs::remove_file(dir.join("interrupted-v1"));
            Ok(result)
        })
        .await
    };
    result
        .map_err(|_| "Diagnostic export stopped unexpectedly.".to_string())?
        .map_err(|e| e.to_string())
}
