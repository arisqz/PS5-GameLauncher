//! Tiny JSON-file store (port of main/store.js): top-level keys saved in the
//! file override the defaults, writes are atomic (temp file + rename), and
//! save_soon debounces them.

use serde_json::Value;
use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

pub struct JsonStore {
    file: PathBuf,
    pub data: Value,
    gen: Arc<AtomicU64>,
    io_lock: Arc<Mutex<()>>,
}

pub type Shared = Arc<Mutex<JsonStore>>;

impl JsonStore {
    pub fn load(file: PathBuf, defaults: Value) -> Self {
        let mut data = defaults;
        let saved = fs::read_to_string(&file)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')).ok());
        if let (Value::Object(map), Some(Value::Object(saved))) = (&mut data, saved) {
            for (k, v) in saved {
                map.insert(k, v);
            }
        }
        Self { file, data, gen: Arc::new(AtomicU64::new(0)), io_lock: Arc::new(Mutex::new(())) }
    }

    pub fn shared(self) -> Shared {
        Arc::new(Mutex::new(self))
    }

    /// Shallow merge, like Object.assign(store.data, patch).
    pub fn merge(&mut self, patch: &Value) {
        if let (Value::Object(map), Value::Object(patch)) = (&mut self.data, patch) {
            for (k, v) in patch {
                map.insert(k.clone(), v.clone());
            }
        }
    }

    /// saveNow: write it out right away (and drop a pending save_soon).
    pub fn save(&self) -> Result<(), String> {
        self.gen.fetch_add(1, Ordering::SeqCst);
        let text = serde_json::to_string_pretty(&self.data).map_err(|e| e.to_string())?;
        let _io = self.io_lock.lock().unwrap();
        let r = crate::util::atomic_write(&self.file, text);
        if let Err(e) = &r {
            eprintln!("[store] failed to save {}: {e}", self.file.display());
        }
        r
    }

    fn snapshot_for_save(&self) -> Result<(PathBuf, String, Arc<Mutex<()>>), String> {
        let text = serde_json::to_string_pretty(&self.data).map_err(|e| e.to_string())?;
        Ok((self.file.clone(), text, self.io_lock.clone()))
    }
}

/// saveSoon(delay): the last call within `ms` wins. Serializes under the lock
/// and writes on a blocking thread so async workers and the store mutex never
/// stall on disk I/O.
pub fn save_soon(store: &Shared, ms: u64) {
    let gen = {
        let s = store.lock().unwrap();
        s.gen.fetch_add(1, Ordering::SeqCst) + 1
    };
    let store = store.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(ms)).await;
        let snap = {
            let s = store.lock().unwrap();
            if s.gen.load(Ordering::SeqCst) != gen {
                return;
            }
            s.snapshot_for_save().map(|snapshot| (snapshot, s.gen.clone()))
        };
        if let Ok(((file, text, io_lock), generation)) = snap {
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let _io = io_lock.lock().unwrap();
                // A synchronous save (e.g. moving a game) can overtake a queued snapshot.
                if generation.load(Ordering::SeqCst) != gen { return; }
                if let Err(e) = crate::util::atomic_write(&file, text) {
                    eprintln!("[store] failed to save {}: {e}", file.display());
                }
            })
            .await;
        }
    });
}
