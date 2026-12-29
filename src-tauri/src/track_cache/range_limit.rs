// адаптивный предел ответа на соединение для media-хостов SoundCloud в режиме обхода:
// провайдеры режут длинные потоки по-разному (или не режут вовсе), поэтому порог
// измеряем range-пробами и кэшируем по хосту, а не зашиваем 8 кбайт навсегда

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tokio::sync::Mutex as AsyncMutex;

use serde::{Deserialize, Serialize};

use crate::api::core::net::Client;

#[derive(Serialize, Deserialize, Clone)]
pub struct PlanInfo {
    pub host: String,
    // None значит полные запросы без дробления
    pub chunk_bytes: Option<u64>,
}

static PLANS_LOADED: AtomicBool = AtomicBool::new(false);

fn plans_file() -> Option<PathBuf> {
    dirs::data_local_dir().map(|dir| dir.join("aether").join("bypass_range_plans.json"))
}

// размеры кусков запоминаются между запусками: проба 2 с на хост делается один раз
fn ensure_loaded() {
    if PLANS_LOADED.swap(true, Ordering::Relaxed) {
        return;
    }
    let Some(path) = plans_file() else {
        return;
    };
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return;
    };
    let Ok(items) = serde_json::from_str::<Vec<PlanInfo>>(&raw) else {
        return;
    };
    if let Ok(mut guard) = plans().lock() {
        for item in items {
            let mode = match item.chunk_bytes {
                Some(size) => RangeMode::Chunks(size),
                None => RangeMode::Normal,
            };
            guard.entry(item.host).or_insert(mode);
        }
    }
}

fn save_plans() {
    let Some(path) = plans_file() else {
        return;
    };
    let Ok(raw) = serde_json::to_string(&snapshot()) else {
        return;
    };
    let Some(parent) = path.parent() else {
        return;
    };
    if std::fs::create_dir_all(parent).is_err() {
        return;
    }
    let tmp = path.with_extension("tmp");
    if std::fs::write(&tmp, raw).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

pub fn snapshot() -> Vec<PlanInfo> {
    ensure_loaded();
    let mut out: Vec<PlanInfo> = plans()
        .lock()
        .map(|guard| {
            guard
                .iter()
                .map(|(host, mode)| PlanInfo {
                    host: host.clone(),
                    chunk_bytes: match mode {
                        RangeMode::Chunks(size) => Some(*size),
                        RangeMode::Normal => None,
                    },
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort_by(|a, b| a.host.cmp(&b.host));
    out
}

#[derive(Clone, Copy, Debug)]
pub enum RangeMode {
    // хост отдаёт большие ответы, резать на куски не нужно
    Normal,
    // надёжный размер куска для этого хоста
    Chunks(u64),
}

fn plans() -> &'static Mutex<HashMap<String, RangeMode>> {
    static PLANS: OnceLock<Mutex<HashMap<String, RangeMode>>> = OnceLock::new();
    PLANS.get_or_init(|| Mutex::new(HashMap::new()))
}

const PLAN_FAIL_TTL: Duration = Duration::from_secs(30);

fn failed_plans() -> &'static Mutex<HashMap<String, Instant>> {
    static FAILED: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    FAILED.get_or_init(|| Mutex::new(HashMap::new()))
}

fn plan_cooling(host: &str) -> bool {
    let Ok(mut failed) = failed_plans().lock() else {
        return false;
    };
    let cooling = failed
        .get(host)
        .is_some_and(|at| at.elapsed() < PLAN_FAIL_TTL);
    if !cooling {
        failed.remove(host);
    }
    cooling
}

fn probe_lock(host: &str) -> Arc<AsyncMutex<()>> {
    static PROBES: OnceLock<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>> = OnceLock::new();
    let Ok(mut map) = PROBES.get_or_init(|| Mutex::new(HashMap::new())).lock() else {
        return Arc::new(AsyncMutex::new(()));
    };
    if map.len() >= 32 {
        map.retain(|_, lock| Arc::strong_count(lock) > 1);
    }
    map.entry(host.to_string())
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone()
}

fn host_of(url: &str) -> Option<String> {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
}

// микро-range нужен только media-хостам SoundCloud; api, google и остальное идут как раньше
pub fn applies(url: &str) -> bool {
    if !crate::bypass::is_bypass_active() {
        return false;
    }
    let Some(host) = host_of(url) else {
        return false;
    };
    is_soundcloud_media_host(&host)
}

async fn probe_one(client: &Client, url: &str, size: u64) -> Option<u64> {
    let response = tokio::time::timeout(
        Duration::from_millis(2000),
        client
            .get(url)
            .header("Range", format!("bytes=0-{}", size.saturating_sub(1)))
            .send(),
    )
    .await
    .ok()?
    .ok()?;
    if response.status().as_u16() != 206 {
        return None;
    }
    let total = response
        .headers()
        .get("content-range")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.rsplit_once('/'))
        .and_then(|(_, tail)| tail.trim().parse::<u64>().ok())?;
    let expected = size.min(total);
    let bytes = tokio::time::timeout(Duration::from_millis(2000), response.bytes())
        .await
        .ok()?
        .ok()?;
    if bytes.len() as u64 == expected {
        Some(total)
    } else {
        None
    }
}

async fn detect(client: &Client, url: &str) -> (RangeMode, bool) {
    // без дробления ranged-загрузчик просит до CHUNK (1 МБ), поэтому отсутствие
    // лимита подтверждаем пробой такого же размера, а не 64 кб
    const FULL_CHUNK: u64 = 1024 * 1024;
    if let Some(total) = probe_one(client, url, 65536).await {
        if total <= 65536 {
            // слишком мелкий файл: про хост ничего не поняли, план не кэшируем
            return (RangeMode::Normal, false);
        }
        if probe_one(client, url, FULL_CHUNK).await.is_some() {
            return (RangeMode::Normal, true);
        }
        // 64 кб проходит, мегабайт нет: хост режет длинные ответы, дробим по 64 кб
        return (RangeMode::Chunks(65536), true);
    }
    for size in [32768u64, 16384, 8192, 4096] {
        if let Some(total) = probe_one(client, url, size).await {
            if total > size {
                return (RangeMode::Chunks(size), true);
            }
        }
    }
    // проба не удалась: безопасный дефолт, но не кэшируем, чтобы перепроверить позже
    (RangeMode::Chunks(8192), false)
}

pub async fn plan(client: &Client, url: &str) -> RangeMode {
    ensure_loaded();
    let Some(host) = host_of(url) else {
        return RangeMode::Normal;
    };
    if let Ok(guard) = plans().lock() {
        if let Some(mode) = guard.get(&host) {
            return *mode;
        }
    }
    if plan_cooling(&host) {
        return RangeMode::Chunks(8192);
    }
    // проба одного хоста не блокирует остальные; повтор после отказа ждёт короткий ttl
    let probe = probe_lock(&host);
    let _guard = probe.lock().await;
    if let Ok(guard) = plans().lock() {
        if let Some(mode) = guard.get(&host) {
            return *mode;
        }
    }
    if plan_cooling(&host) {
        return RangeMode::Chunks(8192);
    }
    let (mode, cacheable) = detect(client, url).await;
    if cacheable {
        if let Ok(mut guard) = plans().lock() {
            guard.insert(host.clone(), mode);
        }
        if let Ok(mut failed) = failed_plans().lock() {
            failed.remove(&host);
        }
        save_plans();
    } else if let Ok(mut failed) = failed_plans().lock() {
        failed.insert(host, Instant::now());
    }
    mode
}

// тесты: чистая логика хостов
pub fn is_soundcloud_media_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    host == "playback.media-streaming.soundcloud.cloud"
        || host == "sndcdn.com"
        || host.ends_with(".sndcdn.com")
        || host == "soundcloud.cloud"
        || host.ends_with(".soundcloud.cloud")
}

#[cfg(test)]
mod tests {
    use super::is_soundcloud_media_host;

    #[test]
    fn host_scope() {
        assert!(is_soundcloud_media_host("playback.media-streaming.soundcloud.cloud"));
        assert!(is_soundcloud_media_host("cf-hls-media.sndcdn.com"));
        assert!(!is_soundcloud_media_host("api-v2.soundcloud.com"));
        assert!(!is_soundcloud_media_host("www.youtube.com"));
    }
}
