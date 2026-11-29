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
        Self { file, data, gen: Arc::new(AtomicU64::new(0)) }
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
        let r = (|| {
            if let Some(dir) = self.file.parent() {
                fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            }
            let tmp = PathBuf::from(format!("{}.tmp", self.file.display()));
            let text = serde_json::to_string_pretty(&self.data).map_err(|e| e.to_string())?;
            fs::write(&tmp, text).map_err(|e| e.to_string())?;
            fs::rename(&tmp, &self.file).map_err(|e| e.to_string())
        })();
        if let Err(e) = &r {
            eprintln!("[store] failed to save {}: {e}", self.file.display());
        }
        r
    }
}

/// saveSoon(delay): the last call within `ms` wins.
pub fn save_soon(store: &Shared, ms: u64) {
    let gen = {
        let s = store.lock().unwrap();
        s.gen.fetch_add(1, Ordering::SeqCst) + 1
    };
    let store = store.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(ms)).await;
        let s = store.lock().unwrap();
        if s.gen.load(Ordering::SeqCst) == gen {
            let _ = s.save();
        }
    });
}
