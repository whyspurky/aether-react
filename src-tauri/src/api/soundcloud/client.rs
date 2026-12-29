use std::time::{Duration, Instant};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{OnceLock, RwLock};
use futures::StreamExt;
use serde_json::Value;

use crate::api::core::error::ApiError;
use crate::api::core::http::{http, http_alt, truncate};
use crate::api::core::retry;

use super::{
    client_id_script_urls, custom_client_id, extract_client_id_from_hydration,
    extract_client_id_from_js, DEFAULT_CLIENT_ID,
};

#[derive(Default, Clone)]
struct Identity {
    token: Option<String>,
    client_id: Option<String>,
    // токен отозвали: oauth больше не шлем, но сессию с диска не чистим
    alive: bool,
}

struct PublicId {
    id: Option<String>,
    at: Instant,
    ttl: Duration,
}

static IDENTITY: OnceLock<RwLock<Identity>> = OnceLock::new();
static AUTH_GEN: AtomicU64 = AtomicU64::new(0);
static AUTH_DEAD_HOOK: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();
static PAIRED_HOOK: OnceLock<Box<dyn Fn(&str) + Send + Sync>> = OnceLock::new();
static PUBLIC_ID: OnceLock<RwLock<Option<PublicId>>> = OnceLock::new();
static PUBLIC_GATE: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static PUBLIC_SCRAPED_AT: OnceLock<std::sync::Mutex<Option<Instant>>> = OnceLock::new();

const SC_HOME: &str = "https://soundcloud.com/";
// сколько живёт публичный id со страницы, sc крутит его раз в 1-2 недели
const PUBLIC_ID_TTL: Duration = Duration::from_secs(600);
// неудачный скрейп не долбим на каждый запрос
const PUBLIC_ID_RETRY_TTL: Duration = Duration::from_secs(60);
// принудительный скрейп не чаще этого: пачка 401 не должна давать пачку загрузок главной
const PUBLIC_ID_MIN_INTERVAL: Duration = Duration::from_secs(30);
// весь запрос с лестницей ключей, а не одна попытка
const REQUEST_BUDGET: Duration = Duration::from_secs(12);
// один js-бандл не должен задерживать обновление ключа дольше этого
const PUBLIC_ASSET_TIMEOUT: Duration = Duration::from_secs(8);
// весь скрейп ключа ограничен сверху, иначе пачка бандлов держит очередь запросов
const PUBLIC_ID_BUDGET: Duration = Duration::from_secs(12);

fn identity() -> &'static RwLock<Identity> {
    IDENTITY.get_or_init(|| RwLock::new(Identity::default()))
}

// токен и парный client_id ставим вместе: id берем с той же страницы, что выдала токен
// токен живет только в rust, фронт его не видит
pub fn set_auth(token: Option<String>, client_id: Option<String>) {
    let keep = |value: Option<String>| value.filter(|item| !item.is_empty());
    let token = keep(token);
    let client_id = keep(client_id);
    let alive = token.is_some();
    if let Ok(mut guard) = identity().write() {
        *guard = Identity {
            token,
            client_id,
            alive,
        };
    }
    // смена входа сбрасывает решения, принятые для старой сессии
    AUTH_GEN.fetch_add(1, Ordering::Relaxed);
}

pub fn auth_token() -> Option<String> {
    identity()
        .read()
        .ok()
        .filter(|value| value.alive)
        .and_then(|value| value.token.clone())
}

pub fn has_session() -> bool {
    identity()
        .read()
        .ok()
        .map_or(false, |value| value.token.is_some())
}

pub fn auth_alive() -> bool {
    identity()
        .read()
        .ok()
        .map_or(false, |value| value.alive && value.token.is_some())
}

// парный id имеет смысл только вместе с токеном
pub fn auth_client_id() -> Option<String> {
    let guard = identity().read().ok()?;
    guard.token.as_ref()?;
    guard.client_id.clone()
}

// токен отозвали: выключаем oauth до перезапуска, сессию не трогаем
pub fn mark_auth_dead() {
    let changed = {
        let Ok(mut guard) = identity().write() else {
            return;
        };
        if !guard.alive || guard.token.is_none() {
            false
        } else {
            guard.alive = false;
            true
        }
    };
    if !changed {
        return;
    }
    AUTH_GEN.fetch_add(1, Ordering::Relaxed);
    if let Some(hook) = AUTH_DEAD_HOOK.get() {
        hook();
    }
}

pub fn auth_generation() -> u64 {
    AUTH_GEN.load(Ordering::Relaxed)
}

pub fn set_auth_dead_hook(hook: Box<dyn Fn() + Send + Sync>) {
    let _ = AUTH_DEAD_HOOK.set(hook);
}

pub fn set_paired_hook(hook: Box<dyn Fn(&str) + Send + Sync>) {
    let _ = PAIRED_HOOK.set(hook);
}

// свежий id веб-клиента со страницы: единственный источник для всех путей
pub async fn public_client_id(force: bool) -> Option<String> {
    if !force {
        if let Some(hit) = cached_public_id(false) {
            return hit;
        }
    }
    let gate = PUBLIC_GATE.get_or_init(|| tokio::sync::Mutex::new(()));
    let _guard = gate.lock().await;
    if !force {
        if let Some(hit) = cached_public_id(false) {
            return hit;
        }
    }

    // force не должен превращаться в шторм скрейпов: пачка 401 обновляет id один раз,
    // остальные получают что есть и живут до следующего окна
    if !scrape_allowed() {
        if let Some(hit) = cached_public_id(true) {
            return hit;
        }
    }
    mark_scraped();

    let stale = cached_public_id(true).flatten();
    match fetch_public_id().await {
        Some(id) => {
            store_public_id(Some(id.clone()), PUBLIC_ID_TTL);
            Some(id)
        }
        None => {
            store_public_id(None, PUBLIC_ID_RETRY_TTL);
            stale
        }
    }
}

fn cached_public_id(allow_stale: bool) -> Option<Option<String>> {
    let lock = PUBLIC_ID.get_or_init(|| RwLock::new(None));
    let guard = lock.read().ok()?;
    let entry = guard.as_ref()?;
    if !allow_stale && entry.at.elapsed() >= entry.ttl {
        return None;
    }
    Some(entry.id.clone())
}

// скрейп главной разрешен не чаще окна, даже если ключ просят принудительно
fn scrape_allowed() -> bool {
    let lock = PUBLIC_SCRAPED_AT.get_or_init(|| std::sync::Mutex::new(None));
    let at = lock.lock().map_or(None, |guard| *guard);
    at.is_none_or(|at| at.elapsed() >= PUBLIC_ID_MIN_INTERVAL)
}

fn mark_scraped() {
    let lock = PUBLIC_SCRAPED_AT.get_or_init(|| std::sync::Mutex::new(None));
    if let Ok(mut guard) = lock.lock() {
        *guard = Some(Instant::now());
    }
}

fn store_public_id(id: Option<String>, ttl: Duration) {
    let lock = PUBLIC_ID.get_or_init(|| RwLock::new(None));
    if let Ok(mut guard) = lock.write() {
        *guard = Some(PublicId {
            id,
            at: Instant::now(),
            ttl,
        });
    }
}

async fn fetch_public_id() -> Option<String> {
    let deadline = Instant::now() + PUBLIC_ID_BUDGET;
    for client in [http(), http_alt()] {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        let html = tokio::time::timeout(left, async {
            let resp = client.get(SC_HOME).send().await.ok()?;
            if !resp.status().is_success() {
                return None;
            }
            resp.text().await.ok()
        })
        .await
        .ok()
        .flatten();
        let Some(html) = html else {
            continue;
        };
        if let Some(id) = extract_client_id_from_hydration(&html) {
            return Some(id);
        }
        // hydration мог сменить разметку: ищем client_id в последних js-бандлах
        // параллельно, первый найденный ключ отменяет остальные загрузки
        let mut scripts = futures::stream::iter(client_id_script_urls(&html).into_iter().map(|script| {
            let client = client.clone();
            async move {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return None;
                }
                let loaded = tokio::time::timeout(PUBLIC_ASSET_TIMEOUT.min(left), async {
                    let resp = client.get(script.as_str()).send().await.ok()?;
                    if !resp.status().is_success() {
                        return None;
                    }
                    resp.text().await.ok()
                })
                .await;
                let js = loaded.ok().flatten()?;
                extract_client_id_from_js(&js)
            }
        }))
        .buffer_unordered(4);
        while let Some(found) = scripts.next().await {
            if let Some(id) = found {
                log::info!("[soundcloud] публичный client_id взят из js-бандла");
                return Some(id);
            }
        }
    }
    None
}

// подменяет client_id в готовом url, не трогая остальные параметры
pub(crate) fn with_client_id(url: &str, id: &str) -> String {
    const KEY: &str = "client_id=";
    match url.find(KEY) {
        Some(start) => {
            let value_start = start + KEY.len();
            let value_end = url[value_start..]
                .find('&')
                .map_or(url.len(), |offset| value_start + offset);
            let mut out = String::with_capacity(url.len() + id.len());
            out.push_str(&url[..value_start]);
            out.push_str(id);
            out.push_str(&url[value_end..]);
            out
        }
        None => {
            let sep = if url.contains('?') { '&' } else { '?' };
            format!("{url}{sep}{KEY}{id}")
        }
    }
}

// рабочий публичный id запоминаем как парный: иначе каждый следующий запрос снова
// шел бы со старым ключом и падал в фолбэк
fn remember_public_id(id: &str) {
    let changed = {
        let Ok(mut guard) = identity().write() else {
            return;
        };
        if guard.token.is_none() || guard.client_id.as_deref() == Some(id) {
            return;
        }
        guard.client_id = Some(id.to_string());
        true
    };
    if changed {
        if let Some(hook) = PAIRED_HOOK.get() {
            hook(id);
        }
    }
}

// браузер дергает json как fetch, не как переход по ссылке: проверки cdn смотрят на sec-fetch
fn json_request(client: &crate::api::core::net::Client, url: &str, with_auth: bool) -> crate::api::core::net::RequestBuilder {
    let request = client
        .get(url)
        .header("Accept", "application/json")
        .header("Referer", "https://soundcloud.com/")
        .header("sec-fetch-site", "same-site")
        .header("sec-fetch-dest", "empty")
        .header("sec-fetch-mode", "cors");

    // с токеном api отдает личные данные и выше лимиты
    if !with_auth {
        return request;
    }
    match auth_token() {
        Some(token) => request.header("Authorization", format!("OAuth {token}")),
        None => request,
    }
}

async fn fetch_json_with(
    client: crate::api::core::net::Client,
    url: &str,
    validate_ct: bool,
    with_auth: bool,
) -> Result<Value, ApiError> {
    let resp = json_request(&client, url, with_auth)
        .send().await
        .map_err(|e| ApiError::Network(e.to_string()))?;

    match resp.status().as_u16() {
        401 => return Err(ApiError::Unauthorized),
        403 => return Err(ApiError::Forbidden),
        404 => return Err(ApiError::NotFound),
        410 => return Err(ApiError::Expired),
        429 => {
            let hint = retry::retry_after(
                resp.headers().get("retry-after").and_then(|h| h.to_str().ok()),
            );
            return Err(ApiError::RateLimited(hint));
        }
        s if s >= 500 => return Err(ApiError::Server(s)),
        s if s >= 400 => {
            let body = resp.text().await.unwrap_or_default();
            return Err(ApiError::Other(format!("http {} {}", s, truncate(&body, 200))));
        }
        _ => {}
    }

    if validate_ct {
        let ct = resp.headers().get("content-type")
            .and_then(|h| h.to_str().ok())
            .unwrap_or("");
        if !ct.contains("application/json") && !ct.contains("application/vnd.api+json") {
            let text = resp.text().await.unwrap_or_default();
            return Err(ApiError::Other(format!("не json: {}", truncate(&text, 200))));
        }
    }

    resp.json::<Value>().await.map_err(|e| ApiError::Parse(e.to_string()))
}

// один запрос, на 403 второй отпечаток браузера
async fn attempt(url: &str, validate_ct: bool, with_auth: bool) -> Result<Value, ApiError> {
    match fetch_json_with(http(), url, validate_ct, with_auth).await {
        Err(ApiError::Forbidden) => {
            log::info!("[http] 403 на {}, пробую профиль firefox", truncate(url, 80));
            fetch_json_with(http_alt(), url, validate_ct, with_auth).await
        }
        other => other,
    }
}

// один владелец повторов: каждая ступень лестницы получает общий дедлайн,
// а 401/403 не считаются повторами и сразу ведут к следующему ключу
async fn attempt_retry(
    deadline: Instant,
    url: &str,
    validate_ct: bool,
    with_auth: bool,
) -> Result<Value, ApiError> {
    retry::run_until(deadline, || attempt(url, validate_ct, with_auth)).await
}

async fn client_id_until(force: bool, deadline: Instant) -> Option<String> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return cached_public_id(true).flatten();
    }
    match tokio::time::timeout(left, public_client_id(force)).await {
        Ok(id) => id,
        Err(_) => cached_public_id(true).flatten(),
    }
}

// лестница для личных запросов: свой ключ с auth, потом свежий публичный, потом анонимно
// 401 значит протух либо парный id, либо сам токен
async fn fetch_json_ladder(
    url: &str,
    validate_ct: bool,
    deadline: Instant,
) -> Result<Value, ApiError> {
    let session = has_session();
    let had_token = auth_token().is_some();

    // без входа и без своего ключа встроенный id со временем протухает:
    // сразу берем свежий публичный, иначе 401 ловится на каждом запросе
    let mut target = url.to_string();
    if !had_token && (session || custom_client_id().is_none()) {
        if let Some(clean) = client_id_until(false, deadline).await {
            target = with_client_id(url, &clean);
        }
    }

    match attempt_retry(deadline, &target, validate_ct, had_token).await {
        Ok(value) => return Ok(value),
        Err(err) if matches!(err, ApiError::Unauthorized | ApiError::Forbidden) => {}
        Err(err) => return Err(err),
    }

    let clean = client_id_until(false, deadline)
        .await
        .unwrap_or_else(|| DEFAULT_CLIENT_ID.to_string());
    let retry_url = with_client_id(url, &clean);

    if had_token {
        match attempt_retry(deadline, &retry_url, validate_ct, true).await {
            Ok(value) => {
                remember_public_id(&clean);
                return Ok(value);
            }
            // 401 со свежим ключом значит отозвали токен: дальше без auth
            Err(ApiError::Unauthorized) => mark_auth_dead(),
            Err(_) => {}
        }
    }

    match attempt_retry(deadline, &retry_url, validate_ct, false).await {
        Ok(value) => {
            remember_public_id(&clean);
            Ok(value)
        }
        Err(err) if session && matches!(err, ApiError::Unauthorized) => {
            Err(ApiError::SessionExpired)
        }
        Err(err) => Err(err),
    }
}

// ключ для анонимного запроса: свой ключ пользователя важнее публичного
fn anon_target(url: &str, custom: Option<&str>, public: Option<&str>) -> String {
    match (custom, public) {
        (Some(custom), _) => with_client_id(url, custom),
        (None, Some(public)) => with_client_id(url, public),
        (None, None) => url.to_string(),
    }
}

// обычные запросы идут без oauth: токен нужен только личным спискам
async fn fetch_json_public(
    url: &str,
    validate_ct: bool,
    deadline: Instant,
) -> Result<Value, ApiError> {
    let custom = custom_client_id();
    let public = if custom.is_none() {
        client_id_until(false, deadline).await
    } else {
        None
    };
    let target = anon_target(url, custom.as_deref(), public.as_deref());

    match attempt_retry(deadline, &target, validate_ct, false).await {
        Ok(value) => Ok(value),
        Err(err @ (ApiError::Unauthorized | ApiError::Forbidden)) => {
            // свой ключ пользователя не трогаем, публичный один раз обновляем
            if custom.is_some() {
                return Err(err);
            }
            let Some(fresh) = client_id_until(true, deadline).await else {
                return Err(err);
            };
            let retry_url = with_client_id(url, &fresh);
            if retry_url == target {
                return Err(err);
            }
            match attempt_retry(deadline, &retry_url, validate_ct, false).await {
                Ok(value) => {
                    remember_public_id(&fresh);
                    Ok(value)
                }
                Err(err) => Err(err),
            }
        }
        Err(err) => Err(err),
    }
}

// бюджет один на всю лестницу ключей: повтор не должен удлинять ожидание фронта
pub async fn fetch_retry(url: &str) -> Result<Value, ApiError> {
    fetch_json_public(url, true, Instant::now() + REQUEST_BUDGET).await
}

pub async fn fetch_json_retry(url: &str) -> Result<Value, ApiError> {
    fetch_json_public(url, false, Instant::now() + REQUEST_BUDGET).await
}

// личные списки: сначала oauth, потом свежий ключ, потом анонимно
pub async fn fetch_retry_auth(url: &str) -> Result<Value, ApiError> {
    fetch_json_ladder(url, true, Instant::now() + REQUEST_BUDGET).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn with_client_id_rewrites_only_key() {
        assert_eq!(
            with_client_id("https://api/tracks?client_id=old&q=1", "new"),
            "https://api/tracks?client_id=new&q=1"
        );
        assert_eq!(
            with_client_id("https://api/tracks?client_id=old", "new"),
            "https://api/tracks?client_id=new"
        );
        assert_eq!(
            with_client_id("https://api/tracks?q=1", "new"),
            "https://api/tracks?q=1&client_id=new"
        );
        assert_eq!(
            with_client_id("https://api/tracks", "new"),
            "https://api/tracks?client_id=new"
        );
    }

    #[test]
    fn anon_target_prefers_custom_then_public() {
        assert_eq!(
            anon_target("https://api/tracks?client_id=old", Some("mine"), Some("public")),
            "https://api/tracks?client_id=mine"
        );
        assert_eq!(
            anon_target("https://api/tracks?client_id=old", None, Some("public")),
            "https://api/tracks?client_id=public"
        );
        assert_eq!(
            anon_target("https://api/tracks?client_id=old", None, None),
            "https://api/tracks?client_id=old"
        );
    }
}
