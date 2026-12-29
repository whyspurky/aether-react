// кэш метаданных: списки и профили повторяются при скролле, возврате на страницу
// и переходе назад, а api-v2 за это отвечает 429

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;

use super::error::ApiError;

const MAX_ENTRIES: usize = 96;
// отказ помним коротко: нажатия в поиске не должны долбить api, но
// восстановление после минутного сбоя не должно ждать минуту
const NEGATIVE_TTL: Duration = Duration::from_secs(5);

struct Entry {
    value: Value,
    at: Instant,
    ttl: Duration,
}

static CACHE: OnceLock<Mutex<HashMap<String, Entry>>> = OnceLock::new();
// по замку на ключ: одновременные одинаковые запросы делает только первый
static LOCKS: OnceLock<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>> = OnceLock::new();
// короткая память отказов: текст ошибки и время
static NEGATIVE: OnceLock<Mutex<HashMap<String, (String, Instant)>>> = OnceLock::new();

fn negative() -> &'static Mutex<HashMap<String, (String, Instant)>> {
    NEGATIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn negative_get(key: &str) -> Option<String> {
    let mut map = negative().lock().ok()?;
    let (message, at) = map.get(key)?;
    if at.elapsed() >= NEGATIVE_TTL {
        map.remove(key);
        return None;
    }
    Some(message.clone())
}

fn negative_put(key: &str, message: &str) {
    if let Ok(mut map) = negative().lock() {
        map.retain(|_, (_, at)| at.elapsed() < NEGATIVE_TTL);
        map.insert(key.to_string(), (message.to_string(), Instant::now()));
    }
}

fn negative_clear(key: &str) {
    if let Ok(mut map) = negative().lock() {
        map.remove(key);
    }
}

fn cache() -> &'static Mutex<HashMap<String, Entry>> {
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn locks() -> &'static Mutex<HashMap<String, Arc<AsyncMutex<()>>>> {
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn key_lock(key: &str) -> Arc<AsyncMutex<()>> {
    let Ok(mut map) = locks().lock() else {
        return Arc::new(AsyncMutex::new(()));
    };
    // замки живут только на время запроса: карту не даем расти вместе с ключами
    if map.len() >= MAX_ENTRIES * 4 {
        map.clear();
    }
    map.entry(key.to_string())
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone()
}

fn get(key: &str) -> Option<Value> {
    let mut map = cache().lock().ok()?;
    let entry = map.get(key)?;
    if entry.at.elapsed() >= entry.ttl {
        map.remove(key);
        return None;
    }
    Some(entry.value.clone())
}

fn put(key: &str, value: Value, ttl: Duration) {
    let Ok(mut map) = cache().lock() else {
        return;
    };
    map.retain(|_, entry| entry.at.elapsed() < entry.ttl);
    // старейшую запись выкидываем: списки поиска весят больше, чем профиль артиста
    while map.len() >= MAX_ENTRIES {
        let Some(oldest) = map
            .iter()
            .min_by_key(|(_, entry)| entry.at)
            .map(|(key, _)| key.clone())
        else {
            break;
        };
        map.remove(&oldest);
    }
    map.insert(
        key.to_string(),
        Entry {
            value,
            at: Instant::now(),
            ttl,
        },
    );
}

// отказ помним 5 секунд: набор в поиске не должен слать запрос на каждое
// нажатие, но и минутный сбой не должен залипать
pub async fn json<F, Fut>(key: &str, ttl: Duration, fetch: F) -> Result<Value, ApiError>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<Value, ApiError>>,
{
    if let Some(hit) = get(key) {
        return Ok(hit);
    }
    if let Some(message) = negative_get(key) {
        return Err(ApiError::Other(message));
    }
    let lock = key_lock(key);
    let _guard = lock.lock().await;
    if let Some(hit) = get(key) {
        return Ok(hit);
    }
    if let Some(message) = negative_get(key) {
        return Err(ApiError::Other(message));
    }
    match fetch().await {
        Ok(value) => {
            negative_clear(key);
            put(key, value.clone(), ttl);
            Ok(value)
        }
        Err(err) => {
            negative_put(key, &err.to_string());
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fresh_key(name: &str) -> String {
        format!("test:{name}")
    }

    #[tokio::test]
    async fn second_call_is_served_from_cache() {
        let key = fresh_key("hit");
        let calls = Arc::new(std::sync::atomic::AtomicU32::new(0));
        for _ in 0..2 {
            let counter = calls.clone();
            let value = json(&key, Duration::from_secs(30), || async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Ok(serde_json::json!({ "ok": true }))
            })
            .await
            .unwrap();
            assert_eq!(value["ok"], serde_json::json!(true));
        }
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn expired_entry_is_refetched() {
        let key = fresh_key("expire");
        let calls = Arc::new(std::sync::atomic::AtomicU32::new(0));
        for _ in 0..2 {
            let counter = calls.clone();
            json(&key, Duration::ZERO, || async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Ok(serde_json::json!(1))
            })
            .await
            .unwrap();
        }
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn failure_is_remembered_briefly() {
        let key = fresh_key("negative");
        let calls = Arc::new(std::sync::atomic::AtomicU32::new(0));
        for _ in 0..2 {
            let counter = calls.clone();
            let result = json(&key, Duration::from_secs(30), || async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Err(ApiError::Other("429".into()))
            })
            .await;
            assert!(result.is_err());
        }
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn concurrent_calls_share_one_fetch() {
        let key = fresh_key("inflight");
        let calls = Arc::new(std::sync::atomic::AtomicU32::new(0));
        let mut tasks = Vec::new();
        for _ in 0..4 {
            let key = key.clone();
            let counter = calls.clone();
            tasks.push(tokio::spawn(async move {
                json(&key, Duration::from_secs(30), || async move {
                    counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    Ok(serde_json::json!("page"))
                })
                .await
                .unwrap();
            }));
        }
        for task in tasks {
            task.await.unwrap();
        }
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
    }
}
