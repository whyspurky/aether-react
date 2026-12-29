// sidecar с замерами громкости: чтобы повтор и рестарт не декодировали трек заново

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::audio::loudness::{Loudness, LOUDNESS_VERSION, PEAK_UNKNOWN};

// больше этого числа записей хранить смысла нет, старые вытесняем
const MAX_ENTRIES: usize = 20_000;
const PRUNE_TO: usize = 16_000;
const SAVE_DEBOUNCE_MS: u64 = 1500;
// промежуточный замер можно потерять при аварийном выходе, зато нет записи sidecar каждые 2-5 с
const PARTIAL_SAVE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(10);

#[derive(Default, Serialize, Deserialize)]
struct LoudnessFile {
    version: u8,
    #[serde(default)]
    entries: HashMap<String, StoredLoudness>,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
struct StoredLoudness {
    lufs: f32,
    true_peak_dbtp: f32,
    #[serde(default)]
    version: u8,
    // промежуточный замер с живого потока: его можно заменить более полным
    #[serde(default = "complete_by_default")]
    complete: bool,
    // когда замер последний раз использовался: для вытеснения старых записей
    #[serde(default)]
    seen: u64,
}

fn complete_by_default() -> bool {
    true
}

pub struct LoudnessStore {
    path: StdMutex<Option<PathBuf>>,
    entries: Arc<StdMutex<HashMap<String, StoredLoudness>>>,
    dirty: Arc<AtomicBool>,
    // писатели сериализуются: два потока делят один tmp и могут снести файл
    write_lock: Arc<StdMutex<()>>,
    last_partial_save: Arc<StdMutex<Option<Instant>>>,
}

impl LoudnessStore {
    pub fn new() -> Self {
        Self {
            path: StdMutex::new(None),
            entries: Arc::new(StdMutex::new(HashMap::new())),
            dirty: Arc::new(AtomicBool::new(false)),
            write_lock: Arc::new(StdMutex::new(())),
            last_partial_save: Arc::new(StdMutex::new(None)),
        }
    }

    // вызывается один раз при старте приложения
    pub fn attach(&self, path: PathBuf) {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(file) = serde_json::from_str::<LoudnessFile>(&raw) {
                if file.version == LOUDNESS_VERSION {
                    if let Ok(mut entries) = self.entries.lock() {
                        *entries = file.entries;
                    }
                }
            }
        }
        if let Ok(mut slot) = self.path.lock() {
            *slot = Some(path);
        }
    }

    pub fn get(&self, key: &str) -> Option<Loudness> {
        let mut entries = self.entries.lock().ok()?;
        let stored = entries.get_mut(key)?;
        if stored.version != LOUDNESS_VERSION {
            return None;
        }
        stored.seen = now_secs();
        Some(Loudness {
            lufs: stored.lufs,
            true_peak_dbtp: stored.true_peak_dbtp,
            version: stored.version,
        })
    }

    // полный замер: точный проход или быстрый по окнам
    pub fn put(&self, key: &str, loudness: Loudness) {
        self.put_live(key, loudness, true);
    }

    // живой замер из декодируемого потока. промежуточный не затирает точный
    // финальный, а замер без пика (громкость сервиса) не затирает измеренный
    pub fn put_live(&self, key: &str, loudness: Loudness, complete: bool) -> bool {
        let Ok(mut entries) = self.entries.lock() else {
            return false;
        };
        if let Some(old) = entries.get(key) {
            if old.version == LOUDNESS_VERSION {
                let old_measured = old.true_peak_dbtp < PEAK_UNKNOWN;
                let new_measured = loudness.true_peak_dbtp < PEAK_UNKNOWN;
                if old_measured && (!new_measured || (old.complete && !complete)) {
                    return false;
                }
            }
        }
        entries.insert(
            key.to_string(),
            StoredLoudness {
                lufs: loudness.lufs,
                true_peak_dbtp: loudness.true_peak_dbtp,
                version: LOUDNESS_VERSION,
                complete,
                seen: now_secs(),
            },
        );
        if entries.len() > MAX_ENTRIES {
            prune(&mut entries);
        }
        drop(entries);
        let due = if complete {
            true
        } else {
            self.last_partial_save
                .lock()
                .map(|mut last| {
                    let due = last.is_none_or(|at| at.elapsed() >= PARTIAL_SAVE_INTERVAL);
                    if due {
                        *last = Some(Instant::now());
                    }
                    due
                })
                .unwrap_or(false)
        };
        if due {
            self.save_async();
        }
        true
    }

    // нужен ли еще замер: громкость сервиса с неизвестным пиком считается
    // готовой, а промежуточный живой замер надо продолжить до конца трека
    pub fn needs_measurement(&self, key: &str) -> bool {
        let Ok(entries) = self.entries.lock() else {
            return true;
        };
        match entries.get(key) {
            Some(stored) => stored.version != LOUDNESS_VERSION || !stored.complete,
            None => true,
        }
    }

    fn save_async(&self) {
        // одна запись в полете: следующий put только поднимет флаг
        if self.dirty.swap(true, Ordering::SeqCst) {
            return;
        }
        let path = self.path.lock().ok().and_then(|p| p.clone());
        let Some(path) = path else {
            self.dirty.store(false, Ordering::SeqCst);
            return;
        };
        let entries = self.entries.clone();
        let dirty = self.dirty.clone();
        let write_lock = self.write_lock.clone();
        tauri::async_runtime::spawn_blocking(move || {
            std::thread::sleep(std::time::Duration::from_millis(SAVE_DEBOUNCE_MS));
            // флаг снимаем до снимка: put между снимком и записью иначе потеряется
            dirty.store(false, Ordering::SeqCst);
            let _guard = write_lock.lock().unwrap_or_else(|e| e.into_inner());
            write_snapshot(&path, &entries);
        });
    }

    // запись без дебаунса: на выходе, чтобы последний замер не потерялся
    pub fn flush(&self) {
        let path = self.path.lock().ok().and_then(|p| p.clone());
        let Some(path) = path else {
            return;
        };
        let _guard = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        write_snapshot(&path, &self.entries);
        self.dirty.store(false, Ordering::SeqCst);
    }
}

fn write_snapshot(path: &Path, entries: &StdMutex<HashMap<String, StoredLoudness>>) {
    let snapshot = entries.lock().map(|e| (*e).clone()).unwrap_or_default();
    let file = LoudnessFile {
        version: LOUDNESS_VERSION,
        entries: snapshot,
    };
    if let Ok(raw) = serde_json::to_vec(&file) {
        write_atomic(path, &raw);
    }
}

fn prune(entries: &mut HashMap<String, StoredLoudness>) {
    let mut keys: Vec<(String, u64)> = entries
        .iter()
        .map(|(key, value)| (key.clone(), value.seen))
        .collect();
    keys.sort_by_key(|(_, seen)| *seen);
    let remove = entries.len().saturating_sub(PRUNE_TO);
    for (key, _) in keys.into_iter().take(remove) {
        entries.remove(&key);
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn write_atomic(path: &Path, raw: &[u8]) {
    let tmp = PathBuf::from(format!("{}.tmp", path.display()));
    if std::fs::write(&tmp, raw).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return;
    }
    if std::fs::rename(&tmp, path).is_err() {
        // на windows rename поверх существующего файла не работает
        let _ = std::fs::remove_file(path);
        if std::fs::rename(&tmp, path).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stores_and_reads_measurements() {
        let store = LoudnessStore::new();
        let value = Loudness {
            lufs: -13.2,
            true_peak_dbtp: -1.4,
            version: LOUDNESS_VERSION,
        };
        store.put("1:12345", value);
        let back = store.get("1:12345").expect("value");
        assert!((back.lufs - value.lufs).abs() < 1e-6);
        assert!((back.true_peak_dbtp - value.true_peak_dbtp).abs() < 1e-6);
        assert!(store.get("2:999").is_none());
    }

    #[test]
    fn flush_writes_without_waiting_for_debounce() {
        let dir = std::env::temp_dir().join(format!(
            "aether-loudness-{}-{}",
            std::process::id(),
            now_secs()
        ));
        std::fs::create_dir_all(&dir).expect("dir");
        let path = dir.join("loudness.json");
        let store = LoudnessStore::new();
        store.attach(path.clone());
        store.put(
            "7:42",
            Loudness {
                lufs: -12.5,
                true_peak_dbtp: -1.0,
                version: LOUDNESS_VERSION,
            },
        );
        store.flush();
        let raw = std::fs::read_to_string(&path).expect("file");
        let file: LoudnessFile = serde_json::from_str(&raw).expect("json");
        assert_eq!(file.version, LOUDNESS_VERSION);
        assert!(file.entries.contains_key("7:42"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn old_schema_is_ignored() {
        let store = LoudnessStore::new();
        {
            let mut entries = store.entries.lock().unwrap();
            entries.insert(
                "1:1".into(),
                StoredLoudness {
                    lufs: -20.0,
                    true_peak_dbtp: -3.0,
                    version: LOUDNESS_VERSION + 1,
                    complete: true,
                    seen: 1,
                },
            );
        }
        assert!(store.get("1:1").is_none());
    }

    #[test]
    fn partial_measurement_never_replaces_final_one() {
        let store = LoudnessStore::new();
        let final_value = Loudness {
            lufs: -14.0,
            true_peak_dbtp: -2.0,
            version: LOUDNESS_VERSION,
        };
        store.put("1:100", final_value);
        let partial_changed = store.put_live(
            "1:100",
            Loudness {
                lufs: -9.0,
                true_peak_dbtp: -0.1,
                version: LOUDNESS_VERSION,
            },
            false,
        );
        assert!(!partial_changed);
        assert_eq!(store.get("1:100").expect("final").lufs, -14.0);
        assert!(!store.needs_measurement("1:100"));
    }

    #[test]
    fn live_progress_upgrades_service_and_finishes_as_complete() {
        let store = LoudnessStore::new();
        store.put(
            "2:200",
            Loudness {
                lufs: -18.0,
                true_peak_dbtp: PEAK_UNKNOWN,
                version: LOUDNESS_VERSION,
            },
        );
        assert!(store.put_live(
            "2:200",
            Loudness {
                lufs: -16.0,
                true_peak_dbtp: -1.0,
                version: LOUDNESS_VERSION,
            },
            false,
        ));
        assert!(store.needs_measurement("2:200"));
        assert_eq!(store.get("2:200").expect("partial").lufs, -16.0);
        assert!(store.put_live(
            "2:200",
            Loudness {
                lufs: -15.0,
                true_peak_dbtp: -1.5,
                version: LOUDNESS_VERSION,
            },
            true,
        ));
        assert!(!store.needs_measurement("2:200"));
        let service = store.put_live(
            "2:200",
            Loudness {
                lufs: -20.0,
                true_peak_dbtp: PEAK_UNKNOWN,
                version: LOUDNESS_VERSION,
            },
            true,
        );
        assert!(!service);
        let back = store.get("2:200").expect("final");
        assert_eq!(back.lufs, -15.0);
        assert_eq!(back.true_peak_dbtp, -1.5);
    }

    #[test]
    fn legacy_entries_are_complete() {
        let stored: StoredLoudness =
            serde_json::from_str(r#"{"lufs":-14.0,"true_peak_dbtp":-1.0,"version":1}"#)
                .expect("legacy json");
        assert!(stored.complete);
    }

    #[test]
    fn prune_keeps_the_newest() {
        let mut entries = HashMap::new();
        for index in 0..(MAX_ENTRIES + 10) {
            entries.insert(
                format!("{index}:1"),
                StoredLoudness {
                    lufs: -14.0,
                    true_peak_dbtp: -2.0,
                    version: LOUDNESS_VERSION,
                    complete: true,
                    seen: index as u64,
                },
            );
        }
        prune(&mut entries);
        assert_eq!(entries.len(), PRUNE_TO);
        assert!(entries.contains_key(&format!("{}:1", MAX_ENTRIES + 9)));
        assert!(!entries.contains_key("0:1"));
    }
}
