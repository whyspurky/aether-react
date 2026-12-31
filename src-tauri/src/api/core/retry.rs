// единая политика повторов: сколько ждать, когда сдаваться и как читать Retry-After.
// раньше каждый модуль держал свой цикл, поэтому пауза и число попыток расходились

use std::future::Future;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::error::{ApiError, ErrorClass};

// попыток на один вызов, включая первую
const MAX_ATTEMPTS: u32 = 3;
const BASE_DELAY: Duration = Duration::from_millis(400);
const MAX_DELAY: Duration = Duration::from_secs(4);
// сервер может попросить ждать сколько угодно, но очередь трека не должна стоять минутами
const MAX_HINT: Duration = Duration::from_secs(10);
// пауза api общая для всех запросов процесса: 429 от одного не должен добивать остальные
const GLOBAL_PAUSE_CAP: Duration = Duration::from_secs(60);
const DEFAULT_RATE_PAUSE: Duration = Duration::from_secs(2);

static API_PAUSE: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();

fn pause_slot() -> &'static Mutex<Option<Instant>> {
    API_PAUSE.get_or_init(|| Mutex::new(None))
}

// 429 ставит общую паузу до момента из Retry-After, без подсказки короткую,
// потолок не дает одному ответу остановить api надолго
pub fn note_rate_limit(hint: Option<Duration>) {
    let wait = hint.unwrap_or(DEFAULT_RATE_PAUSE).min(GLOBAL_PAUSE_CAP);
    if wait.is_zero() {
        return;
    }
    let until = Instant::now() + wait;
    if let Ok(mut guard) = pause_slot().lock() {
        *guard = Some(guard.map_or(until, |current| current.max(until)));
    }
}

pub fn pause_remaining() -> Duration {
    let mut guard = match pause_slot().lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    match *guard {
        Some(until) if until > Instant::now() => until - Instant::now(),
        Some(_) => {
            *guard = None;
            Duration::ZERO
        }
        None => Duration::ZERO,
    }
}

#[cfg(test)]
pub fn clear_pause() {
    if let Ok(mut guard) = pause_slot().lock() {
        *guard = None;
    }
}

// джиттер из наносекунд часов: пачка одновременных запросов не идет в локстеп,
// отдельная зависимость на rand ради этого не нужна
fn jitter() -> Duration {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.subsec_nanos() as u64);
    Duration::from_millis(nanos % 250)
}

// пауза перед повтором: подсказка сервера важнее экспоненты
pub fn delay_for(attempt: u32, hint: Option<Duration>) -> Duration {
    if let Some(hint) = hint {
        return hint.min(MAX_HINT);
    }
    let base = BASE_DELAY.saturating_mul(1u32 << attempt.min(4));
    base.min(MAX_DELAY) + jitter()
}

// Retry-After приходит секундами; дату не разбираем, это редкий случай и он дороже пользы
pub fn retry_after(value: Option<&str>) -> Option<Duration> {
    let seconds = value?.trim().parse::<u64>().ok()?;
    Some(Duration::from_secs(seconds))
}

// 4xx не лечатся повтором, кроме 408 и 429: сеть и 5xx лечатся.
// регистр не важен: модули пишут и "HTTP 403", и "http 403"
pub fn retryable_message(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    match lower.strip_prefix("http ") {
        Some(code) => {
            let code = code.trim_start();
            !code.starts_with('4') || code.starts_with("408") || code.starts_with("429")
        }
        None => true,
    }
}

// подписанный url протух: нужен новый, повтор тем же url смысла не имеет
pub fn expired_message(err: &str) -> bool {
    let err = err.to_ascii_lowercase();
    ["http 401", "http 403", "http 410"]
        .iter()
        .any(|code| err.contains(code))
}

// повторяет вызов, пока не выйдет общий бюджет времени: он ограничивает весь перебор,
// а не одну попытку, иначе лестница из нескольких вызовов умножает таймаут на свою длину
pub async fn run<T, F, Fut>(budget: Duration, attempt: F) -> Result<T, ApiError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, ApiError>>,
{
    run_until(Instant::now() + budget, attempt).await
}

// тот же цикл, но с общим дедлайном для нескольких ступеней лестницы:
// ключ, профиль браузера и резервный источник не получают отдельный бюджет
pub async fn run_until<T, F, Fut>(deadline: Instant, attempt: F) -> Result<T, ApiError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, ApiError>>,
{
    run_until_inner(deadline, attempt, true).await
}

// общая пауза учитывается перед каждой попыткой; тесты без сети ее не трогают
async fn run_until_inner<T, F, Fut>(
    deadline: Instant,
    mut attempt: F,
    shared_pause: bool,
) -> Result<T, ApiError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, ApiError>>,
{
    let mut tries = 0;
    loop {
        if shared_pause {
            let pause = pause_remaining();
            if !pause.is_zero() {
                let left = deadline.saturating_duration_since(Instant::now());
                if pause >= left {
                    return Err(ApiError::RateLimited(Some(pause)));
                }
                tokio::time::sleep(pause).await;
            }
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(ApiError::Network("бюджет запроса исчерпан".into()));
        }
        // дедлайн ограничивает и саму попытку, а не только паузы между ними
        match tokio::time::timeout(left, attempt()).await {
            Err(_) => return Err(ApiError::Network("бюджет запроса исчерпан".into())),
            Ok(Ok(value)) => return Ok(value),
            Ok(Err(err)) => {
                let wait = delay_for(tries, err.hint());
                if shared_pause && matches!(err, ApiError::RateLimited(_)) {
                    note_rate_limit(err.hint());
                }
                if err.class() != ErrorClass::Passing
                    || tries + 1 >= MAX_ATTEMPTS
                    || Instant::now() + wait >= deadline
                {
                    return Err(err);
                }
                tries += 1;
                if shared_pause && matches!(err, ApiError::RateLimited(_)) {
                    // следующая итерация сама выждет общую паузу
                } else {
                    tokio::time::sleep(wait).await;
                }
            }
        }
    }
}

#[cfg(test)]
async fn run_until_local<T, F, Fut>(deadline: Instant, attempt: F) -> Result<T, ApiError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, ApiError>>,
{
    run_until_inner(deadline, attempt, false).await
}

#[cfg(test)]
async fn run_local<T, F, Fut>(budget: Duration, attempt: F) -> Result<T, ApiError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, ApiError>>,
{
    run_until_local(Instant::now() + budget, attempt).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hint_wins_over_exponent() {
        assert_eq!(
            delay_for(2, Some(Duration::from_secs(3))),
            Duration::from_secs(3)
        );
        assert_eq!(
            delay_for(0, Some(Duration::from_secs(600))),
            MAX_HINT,
            "долгая пауза режется потолком"
        );
    }

    #[test]
    fn exponent_grows_and_stays_jittered() {
        let first = delay_for(0, None);
        let third = delay_for(2, None);
        assert!(first >= BASE_DELAY && first < BASE_DELAY + Duration::from_millis(250));
        assert!(third >= BASE_DELAY * 4);
        assert!(delay_for(9, None) <= MAX_DELAY + Duration::from_millis(250));
    }

    #[test]
    fn retry_after_reads_seconds_only() {
        assert_eq!(retry_after(Some(" 7 ")), Some(Duration::from_secs(7)));
        assert_eq!(retry_after(Some("Wed, 21 Oct 2015 07:28:00 GMT")), None);
        assert_eq!(retry_after(None), None);
    }

    #[test]
    fn statuses_split_into_retry_and_expiry() {
        assert!(!retryable_message("HTTP 404 Not Found"));
        assert!(retryable_message("HTTP 429 Too Many Requests"));
        assert!(retryable_message("HTTP 503 Service Unavailable"));
        assert!(retryable_message("request: timeout"));
        assert!(expired_message("HTTP 403 Forbidden"));
        assert!(!expired_message("HTTP 404 Not Found"));
    }

    #[test]
    fn lowercase_status_is_read_the_same() {
        // медиа-модули пишут "http 403", и раньше это считалось повторимым,
        // поэтому протухший url отправлял хост в кулдаун
        assert!(!retryable_message("http 403"));
        assert!(!retryable_message("http 404"));
        assert!(retryable_message("http 503"));
        assert!(expired_message("http 403"));
    }

    #[tokio::test]
    async fn slow_attempt_is_cut_by_the_same_budget() {
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let counter = calls.clone();
        let started = Instant::now();
        let result: Result<(), ApiError> = run_local(Duration::from_millis(60), || {
            let counter = counter.clone();
            async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                tokio::time::sleep(Duration::from_secs(5)).await;
                Ok(())
            }
        })
        .await;
        assert!(result.is_err());
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "попытка не прервалась по бюджету: {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn budget_stops_the_ladder() {
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let counter = calls.clone();
        let result: Result<(), ApiError> = run_local(Duration::from_millis(1), || {
            let counter = counter.clone();
            async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Err(ApiError::RateLimited(None))
            }
        })
        .await;
        assert!(result.is_err());
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn final_auth_errors_are_not_retried() {
        for forbidden in [false, true] {
            let calls = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
            let counter = calls.clone();
            let result: Result<(), ApiError> = run_local(Duration::from_secs(1), || {
                let counter = counter.clone();
                async move {
                    counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    Err(if forbidden {
                        ApiError::Forbidden
                    } else {
                        ApiError::Unauthorized
                    })
                }
            })
            .await;
            assert!(result.is_err());
            assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
        }
    }

    #[tokio::test]
    async fn passing_errors_are_capped_by_attempts() {
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let counter = calls.clone();
        // нулевая подсказка убирает паузы, число попыток от этого не меняется
        let result: Result<(), ApiError> = run_local(Duration::from_secs(1), || {
            let counter = counter.clone();
            async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Err(ApiError::RateLimited(Some(Duration::ZERO)))
            }
        })
        .await;
        assert!(result.is_err());
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 3);
    }

    #[tokio::test]
    async fn global_pause_is_capped_and_respected() {
        clear_pause();
        note_rate_limit(Some(Duration::from_secs(600)));
        let pause = pause_remaining();
        assert!(pause <= GLOBAL_PAUSE_CAP && pause > Duration::from_secs(50));
        let result: Result<(), ApiError> = run(Duration::from_millis(30), || async { Ok(()) }).await;
        assert!(matches!(result, Err(ApiError::RateLimited(_))));
        clear_pause();
        assert_eq!(pause_remaining(), Duration::ZERO);

        note_rate_limit(Some(Duration::from_millis(70)));
        let started = Instant::now();
        let result: Result<(), ApiError> = run(Duration::from_millis(500), || async { Ok(()) }).await;
        assert!(result.is_ok());
        assert!(started.elapsed() >= Duration::from_millis(60), "общая пауза не выдержана");
        clear_pause();
    }

    #[tokio::test]
    async fn rungs_share_one_deadline() {
        let deadline = Instant::now() + Duration::from_millis(80);
        let first: Result<(), ApiError> = run_until_local(deadline, || async {
            tokio::time::sleep(Duration::from_millis(60)).await;
            Ok(())
        })
        .await;
        assert!(first.is_ok());

        let calls = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let counter = calls.clone();
        let started = Instant::now();
        let second: Result<(), ApiError> = run_until_local(deadline, || {
            let counter = counter.clone();
            async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Err(ApiError::RateLimited(Some(Duration::ZERO)))
            }
        })
        .await;
        assert!(second.is_err());
        assert!(started.elapsed() < Duration::from_millis(80));
    }
}
