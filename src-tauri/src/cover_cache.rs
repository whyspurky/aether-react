// дисковый кэш картинок: обложки и аватары переживают очистку http-кэша webview
// и не перекачиваются при каждом показе списка

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::SystemTime;

use tauri::Manager;
use tokio::sync::{Mutex as AsyncMutex, Semaphore};

// больше этого одна картинка не бывает, остальное считаем ошибкой сервера
const MAX_BYTES: u64 = 8 * 1024 * 1024;
// потолок всего кэша, при переполнении режем до 80 процентов
const CAP_BYTES: u64 = 128 * 1024 * 1024;
const SWEEP_EVERY: u64 = 32;
const WARM_LIMIT: usize = 3;
const EXTS: [&str; 5] = ["jpg", "png", "webp", "gif", "avif"];

static WRITES: AtomicU64 = AtomicU64::new(0);
static WARM_SLOTS: OnceLock<Arc<Semaphore>> = OnceLock::new();
static WARMING: OnceLock<StdMutex<HashMap<String, Arc<AsyncMutex<()>>>>> = OnceLock::new();

fn warm_slots() -> Arc<Semaphore> {
    WARM_SLOTS
        .get_or_init(|| Arc::new(Semaphore::new(WARM_LIMIT)))
        .clone()
}

// один url качается один раз: остальные вызовы ждут и потом берут готовый файл с диска
struct WarmGate {
    key: String,
    gate: Arc<AsyncMutex<()>>,
}

impl Drop for WarmGate {
    fn drop(&mut self) {
        let Ok(mut map) = WARMING
            .get_or_init(|| StdMutex::new(HashMap::new()))
            .lock()
        else {
            return;
        };
        let removable = map.get(&self.key).is_some_and(|held| {
            Arc::ptr_eq(held, &self.gate) && Arc::strong_count(held) <= 2
        });
        if removable {
            map.remove(&self.key);
        }
    }
}

fn warm_gate(key: &str) -> WarmGate {
    let gate = WARMING
        .get_or_init(|| StdMutex::new(HashMap::new()))
        .lock()
        .ok()
        .and_then(|mut map| {
            Some(
                map.entry(key.to_string())
                    .or_insert_with(|| Arc::new(AsyncMutex::new(())))
                    .clone(),
            )
        });
    match gate {
        Some(gate) => WarmGate {
            key: key.to_string(),
            gate,
        },
        None => WarmGate {
            key: key.to_string(),
            gate: Arc::new(AsyncMutex::new(())),
        },
    }
}

fn cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("covers")
        .join("cache");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

// ключ это url целиком: размер уже внутри url, поэтому разные размеры не смешиваются
fn key_of(url: &str) -> String {
    format!("{:x}", md5::compute(url.as_bytes()))
}

fn shard(dir: &Path, key: &str) -> PathBuf {
    dir.join(&key[..2])
}

fn find_existing(dir: &Path, key: &str) -> Option<PathBuf> {
    let shard = shard(dir, key);
    for ext in EXTS {
        let path = shard.join(format!("{key}.{ext}"));
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

// тип по первым байтам: заголовку cdn верить нельзя, он часто octet-stream
fn sniff_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("jpg");
    }
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        return Some("png");
    }
    if bytes.starts_with(b"GIF8") {
        return Some("gif");
    }
    if bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    if bytes.len() > 12 && &bytes[4..8] == b"ftyp" && &bytes[8..12] == b"avif" {
        return Some("avif");
    }
    None
}

// старые файлы по mtime: попадания mtime не обновляют, поэтому это скорее
// порядок появления, чем по обращению
fn sweep(dir: &Path) {
    let mut files: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let mut total = 0u64;
    let Ok(shards) = std::fs::read_dir(dir) else {
        return;
    };
    for shard in shards.flatten() {
        let Ok(entries) = std::fs::read_dir(shard.path()) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            total += meta.len();
            files.push((
                entry.path(),
                meta.len(),
                meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH),
            ));
        }
    }
    if total <= CAP_BYTES {
        return;
    }
    files.sort_by_key(|(_, _, at)| *at);
    let target = CAP_BYTES / 5 * 4;
    for (path, size, _) in files {
        if total <= target {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(size);
        }
    }
}

// в setup только создаем каталог: обход и уборку запускаем в фоне после старта
pub fn init(app: &tauri::AppHandle) -> Result<(), String> {
    cache_dir(app).map(|_| ())
}

pub fn cleanup_stale(app: &tauri::AppHandle, before: SystemTime) {
    let Ok(dir) = cache_dir(app) else {
        return;
    };
    let Ok(shards) = std::fs::read_dir(&dir) else {
        return;
    };
    for shard in shards.flatten() {
        let Ok(entries) = std::fs::read_dir(shard.path()) else {
            continue;
        };
        for entry in entries.flatten() {
            if entry.path().extension().and_then(|e| e.to_str()) != Some("part") {
                continue;
            }
            let stale = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .is_ok_and(|modified| modified < before);
            if stale {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    sweep(&dir);
}

pub fn path_for(app: &tauri::AppHandle, url: &str) -> Option<String> {
    let dir = cache_dir(app).ok()?;
    find_existing(&dir, &key_of(url)).map(|path| path.to_string_lossy().to_string())
}

// качает и кладет на диск; повторный вызов для того же url ждет первую загрузку
pub async fn warm(app: &tauri::AppHandle, url: &str) -> Option<String> {
    if !url.starts_with("http") {
        return None;
    }
    let dir = cache_dir(app).ok()?;
    let key = key_of(url);
    if let Some(path) = find_existing(&dir, &key) {
        return Some(path.to_string_lossy().to_string());
    }

    let gate = warm_gate(&key);
    let _serial = gate.gate.lock().await;
    if let Some(path) = find_existing(&dir, &key) {
        return Some(path.to_string_lossy().to_string());
    }

    let slots = warm_slots();
    let _permit = slots.acquire().await.ok()?;
    let client = crate::track_cache::http::shared().anon();
    // в режиме обхода обложки идут через тот же адаптивный ranged-загрузчик, что и медиа:
    // полный ответ media-хоста провайдер может заморозить после первых 8-16 кбайт
    let bytes = if crate::track_cache::range_limit::applies(url) {
        crate::track_cache::hls::fetch_bytes_retry(&client, url).await.ok()?
    } else {
        let resp = client.get(url).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        if resp.content_length().is_some_and(|len| len > MAX_BYTES) {
            return None;
        }
        resp.bytes().await.ok()?
    };
    if bytes.is_empty() || bytes.len() as u64 > MAX_BYTES {
        return None;
    }
    let ext = sniff_ext(&bytes)?;
    let data = bytes.to_vec();

    let dir_for_write = dir.clone();
    let key_for_write = key.clone();
    let final_path = tauri::async_runtime::spawn_blocking(move || -> Option<PathBuf> {
        let shard = shard(&dir_for_write, &key_for_write);
        std::fs::create_dir_all(&shard).ok()?;
        let part = shard.join(format!("{key_for_write}.part"));
        let final_path = shard.join(format!("{key_for_write}.{ext}"));
        std::fs::write(&part, &data).ok()?;
        // атомарная подмена: недописанный файл не должен попасть в кэш
        if std::fs::rename(&part, &final_path).is_err() {
            let _ = std::fs::remove_file(&part);
            return None;
        }
        Some(final_path)
    })
    .await
    .ok()??;

    if WRITES.fetch_add(1, Ordering::Relaxed) % SWEEP_EVERY == 0 {
        let dir = dir.clone();
        tauri::async_runtime::spawn_blocking(move || sweep(&dir));
    }
    Some(final_path.to_string_lossy().to_string())
}

// фронт спрашивает только наличие: сам запрос картинки делает webview
#[tauri::command]
pub async fn cover_cache_get(app: tauri::AppHandle, url: String) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || path_for(&app, &url))
        .await
        .ok()
        .flatten()
}

fn dir_bytes(dir: &Path) -> u64 {
    let Ok(shards) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for shard in shards.flatten() {
        let Ok(entries) = std::fs::read_dir(shard.path()) else {
            continue;
        };
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    total += meta.len();
                }
            }
        }
    }
    total
}

#[tauri::command]
pub async fn cover_cache_size(app: tauri::AppHandle) -> u64 {
    tauri::async_runtime::spawn_blocking(move || cache_dir(&app).map(|dir| dir_bytes(&dir)).unwrap_or(0))
        .await
        .unwrap_or(0)
}

// обложки перекачиваются сами, поэтому подтверждение не нужно
#[tauri::command]
pub async fn cover_cache_clear(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = cache_dir(&app)?;
        if let Err(err) = std::fs::remove_dir_all(&dir) {
            if err.kind() != std::io::ErrorKind::NotFound {
                return Err(err.to_string());
            }
        }
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

// прогрев после того, как картинка уже показалась: следующий показ будет с диска
#[tauri::command]
pub async fn cover_cache_warm(app: tauri::AppHandle, url: String) -> Option<String> {
    warm(&app, &url).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniff_reads_known_headers() {
        assert_eq!(sniff_ext(&[0xff, 0xd8, 0xff, 0x00]), Some("jpg"));
        assert_eq!(sniff_ext(&[0x89, b'P', b'N', b'G']), Some("png"));
        assert_eq!(sniff_ext(b"GIF89a"), Some("gif"));
        let mut webp = b"RIFF\0\0\0\0WEBPVP8 ".to_vec();
        webp.truncate(16);
        assert_eq!(sniff_ext(&webp), Some("webp"));
        assert_eq!(sniff_ext(b"<html>"), None);
    }

    #[test]
    fn key_is_stable_and_sharded() {
        let key = key_of("https://i1.sndcdn.com/artworks-1-t500x500.jpg");
        assert_eq!(key, key_of("https://i1.sndcdn.com/artworks-1-t500x500.jpg"));
        assert_ne!(key, key_of("https://i1.sndcdn.com/artworks-1-t120x120.jpg"));
        assert_eq!(key.len(), 32);
    }
}
