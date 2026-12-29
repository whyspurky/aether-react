use std::time::{Duration, Instant};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use super::dns::{self, DohResolver};
use super::net::{self, Client, ClientBuilder, Fingerprint};
use super::sys_proxy;

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ProxyConfig {
    #[serde(rename = "type")]
    pub kind: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
}

impl ProxyConfig {
    // единый формат для wreq и внешнего yt-dlp, логин и пароль кодируются в url
    pub fn url(&self) -> String {
        let scheme = match self.kind.as_str() {
            "http" => "http",
            "https" => "https",
            _ => "socks5h",
        };
        if self.username.is_empty() {
            format!("{}://{}:{}", scheme, self.host, self.port)
        } else {
            format!(
                "{}://{}:{}@{}:{}",
                scheme,
                urlencoding::encode(&self.username),
                urlencoding::encode(&self.password),
                self.host,
                self.port
            )
        }
    }
}

static CLIENT: OnceLock<RwLock<Client>> = OnceLock::new();
static CLIENT_ALT: OnceLock<RwLock<Client>> = OnceLock::new();
static PROXY: OnceLock<RwLock<Option<ProxyConfig>>> = OnceLock::new();
static APPLIED_PROXY: OnceLock<RwLock<Option<ProxyConfig>>> = OnceLock::new();
static APPLY_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static APPLIED_READY: AtomicBool = AtomicBool::new(false);
// смена сети (прокси) снимает запомненные отказы: трек мог быть закрыт по стране
static NET_GENERATION: AtomicU64 = AtomicU64::new(0);
// системный прокси читается из env/реестра не чаще раза в TTL
const SYSTEM_PROXY_TTL: Duration = Duration::from_secs(10);
static SYSTEM_PROXY: OnceLock<Mutex<Option<(Instant, Option<ProxyConfig>)>>> = OnceLock::new();

pub fn net_generation() -> u64 {
    NET_GENERATION.load(Ordering::Relaxed)
}

// doh нужен обоим пулам, иначе первый же запрос уйдет через подмененный системный dns.
// применяемый резолвер передается снимком, чтобы новый пул не взял старый кэш
pub(crate) fn with_dns_resolver(
    builder: ClientBuilder,
    resolver: Option<Arc<DohResolver>>,
) -> ClientBuilder {
    match resolver {
        Some(resolver) => builder.dns_resolver(resolver),
        None => builder,
    }
}

fn build_client(
    proxy: Option<&ProxyConfig>,
    fingerprint: Fingerprint,
    resolver: Option<Arc<DohResolver>>,
) -> Result<Client, String> {
    let mut builder = with_dns_resolver(
        Client::builder()
            .emulation(net::emulation(fingerprint))
            .redirect(net::Policy::limited(10))
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            .pool_max_idle_per_host(20),
        resolver,
    );

    if let Some(p) = proxy {
        if !p.host.is_empty() && p.port > 0 {
            let parsed = net::proxy(&p.url())
                .ok_or_else(|| format!("не удалось разобрать адрес прокси {}:{}", p.host, p.port))?;
            builder = builder.proxy(parsed);
        }
    }

    builder
        .build()
        .map_err(|err| format!("не удалось собрать http-клиент с прокси: {err}"))
}

pub fn http() -> Client {
    let lock = CLIENT.get_or_init(|| {
        let client = build_client(None, Fingerprint::Chrome, dns::shared()).unwrap_or_else(|err| {
            log::error!("[http] стартовый клиент не собрался: {err}");
            Client::new()
        });
        RwLock::new(client)
    });
    lock.read().unwrap_or_else(|e| e.into_inner()).clone()
}

// второй отпечаток для запросов, которые уперлись в 403
pub fn http_alt() -> Client {
    let lock = CLIENT_ALT.get_or_init(|| {
        let client = build_client(None, Fingerprint::Firefox, dns::shared()).unwrap_or_else(|err| {
            log::error!("[http] стартовый alt-клиент не собрался: {err}");
            Client::new()
        });
        RwLock::new(client)
    });
    lock.read().unwrap_or_else(|e| e.into_inner()).clone()
}

fn validate_proxy(proxy: &ProxyConfig) -> Result<(), String> {
    if proxy.host.contains(':') {
        return Err("хост не должен содержать ':' - введи порт отдельно".into());
    }
    if proxy.host.is_empty() {
        return Err("хост пустой".into());
    }
    if proxy.port == 0 {
        return Err("порт не указан".into());
    }
    if !matches!(proxy.kind.as_str(), "socks5" | "http" | "https") {
        return Err(format!("неизвестный тип прокси: {}", proxy.kind));
    }
    Ok(())
}

// use_system=false: не подхватывать системный прокси windows (режим off).
// Все пулы и резолвер одного поколения собираются до публикации: ошибка ничего не меняет
fn apply_route(explicit: Option<ProxyConfig>, use_system: bool) -> Result<(), String> {
    if let Some(proxy) = &explicit {
        validate_proxy(proxy)?;
    }

    let _guard = APPLY_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    // явный прокси из настроек важнее системного, системный только если разрешён
    let effective = explicit.clone().or_else(|| if use_system { system_proxy(true) } else { None });
    let applied = APPLIED_PROXY.get_or_init(|| RwLock::new(None));
    let same = APPLIED_READY.load(Ordering::Acquire)
        && *applied.read().unwrap_or_else(|e| e.into_inner()) == effective;
    let proxy_lock = PROXY.get_or_init(|| RwLock::new(None));
    if same {
        // действующий маршрут тот же: клиенты и их тёплые пулы не трогаем
        *proxy_lock.write().unwrap_or_else(|e| e.into_inner()) = explicit;
        return Ok(());
    }

    // собираем новый резолвер и все шесть клиентов до подмены: ошибка не должна оставить
    // api и media на разных маршрутах или прямое соединение вместо прокси
    let resolver = dns::fresh();
    let client = build_client(effective.as_ref(), Fingerprint::Chrome, resolver.clone())?;
    let alt = build_client(effective.as_ref(), Fingerprint::Firefox, resolver.clone())?;
    let media = crate::track_cache::http::shared();
    let media_clients =
        crate::track_cache::http::CacheHttp::build_clients(effective.as_ref(), resolver.clone())?;

    dns::install(resolver);
    let initial_client = client.clone();
    let initial_alt = alt.clone();
    *CLIENT
        .get_or_init(|| RwLock::new(initial_client))
        .write()
        .unwrap_or_else(|e| e.into_inner()) = client;
    *CLIENT_ALT
        .get_or_init(|| RwLock::new(initial_alt))
        .write()
        .unwrap_or_else(|e| e.into_inner()) = alt;
    media.publish(media_clients);
    *proxy_lock.write().unwrap_or_else(|e| e.into_inner()) = explicit;
    *applied.write().unwrap_or_else(|e| e.into_inner()) = effective.clone();
    APPLIED_READY.store(true, Ordering::Release);
    let generation = NET_GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
    match &effective {
        Some(p) => log::info!("[proxy] поколение {generation}: {} {}:{}", p.kind, p.host, p.port),
        None => log::info!("[proxy] поколение {generation}: напрямую"),
    }

    // старые url, visitor, прогретые потоки и маршруты привязаны к прежнему ip
    crate::track_cache::chunked::cancel_all_warm();
    crate::track_cache::prefetch_scheduler::cancel_pending();
    crate::api::ytmusic::client::reset_state();
    crate::api::ytmusic::player::reset_state();
    crate::api::ytmusic::ytdlp::reset_state();
    crate::bypass::route::clear();
    Ok(())
}

// системный прокси: короткий кэш, force обновляет его после смены настроек
fn cached_detect(
    slot: &mut Option<(Instant, Option<ProxyConfig>)>,
    force: bool,
    now: Instant,
    ttl: Duration,
    detect: impl FnOnce() -> Option<ProxyConfig>,
) -> Option<ProxyConfig> {
    if !force {
        if let Some((at, proxy)) = slot.as_ref() {
            if now.saturating_duration_since(*at) < ttl {
                return proxy.clone();
            }
        }
    }
    let proxy = detect();
    *slot = Some((now, proxy.clone()));
    proxy
}

fn system_proxy(force: bool) -> Option<ProxyConfig> {
    let lock = SYSTEM_PROXY.get_or_init(|| Mutex::new(None));
    let mut slot = lock.lock().unwrap_or_else(|e| e.into_inner());
    cached_detect(
        &mut slot,
        force,
        Instant::now(),
        SYSTEM_PROXY_TTL,
        sys_proxy::detect,
    )
}

// действующий маршрут: ровно то, что уже применено к пулам, включая режим off
pub fn effective_proxy() -> Option<ProxyConfig> {
    if APPLIED_READY.load(Ordering::Acquire) {
        APPLIED_PROXY
            .get_or_init(|| RwLock::new(None))
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    } else {
        get_proxy_status().or_else(|| system_proxy(false))
    }
}

// применяет прокси ко всем пулам сразу: api и медиа живут в разных модулях
pub fn apply_all(explicit: Option<ProxyConfig>) -> Result<(), String> {
    apply_route(explicit, true)
}

// режим off: ни явного, ни системного прокси, оба пула напрямую
pub fn apply_all_direct() -> Result<(), String> {
    apply_route(None, false)
}

// встроенный обход: все пулы идут через loopback-мост с doh, edge-ip и desync
pub fn apply_all_bypass() -> Result<(), String> {
    let port = crate::bypass::ensure_started()?;
    let proxy = ProxyConfig {
        kind: "socks5".into(),
        host: "127.0.0.1".into(),
        port,
        username: String::new(),
        password: String::new(),
    };
    apply_route(Some(proxy), true)?;
    crate::bypass::warm_routes();
    Ok(())
}

pub fn get_proxy_status() -> Option<ProxyConfig> {
    let lock = PROXY.get_or_init(|| RwLock::new(None));
    lock.read().unwrap_or_else(|e| e.into_inner()).clone()
}

pub(crate) fn truncate(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut end = max;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn proxy(port: u16) -> ProxyConfig {
        ProxyConfig {
            kind: "http".into(),
            host: "127.0.0.1".into(),
            port,
            username: String::new(),
            password: String::new(),
        }
    }

    #[test]
    fn proxy_url_encodes_credentials_and_normalizes_socks() {
        let mut config = proxy(8080);
        config.kind = "socks5".into();
        assert_eq!(config.url(), "socks5h://127.0.0.1:8080");
        config.username = "u@x".into();
        config.password = "p:a/s".into();
        assert_eq!(
            config.url(),
            "socks5h://u%40x:p%3Aa%2Fs@127.0.0.1:8080"
        );
    }

    #[test]
    fn system_proxy_cache_honors_ttl_and_force() {
        let ttl = Duration::from_secs(10);
        let start = Instant::now();
        let calls = AtomicUsize::new(0);
        let mut slot = None;

        let first = cached_detect(&mut slot, false, start, ttl, || {
            calls.fetch_add(1, Ordering::Relaxed);
            Some(proxy(7890))
        });
        assert_eq!(first.unwrap().port, 7890);
        assert_eq!(calls.load(Ordering::Relaxed), 1);

        let cached = cached_detect(&mut slot, false, start + Duration::from_secs(9), ttl, || {
            calls.fetch_add(1, Ordering::Relaxed);
            Some(proxy(7891))
        });
        assert_eq!(cached.unwrap().port, 7890);
        assert_eq!(calls.load(Ordering::Relaxed), 1);

        let expired = cached_detect(&mut slot, false, start + Duration::from_secs(10), ttl, || {
            calls.fetch_add(1, Ordering::Relaxed);
            Some(proxy(7891))
        });
        assert_eq!(expired.unwrap().port, 7891);
        assert_eq!(calls.load(Ordering::Relaxed), 2);

        let forced = cached_detect(&mut slot, true, start + Duration::from_secs(11), ttl, || {
            calls.fetch_add(1, Ordering::Relaxed);
            None
        });
        assert!(forced.is_none());
        assert_eq!(calls.load(Ordering::Relaxed), 3);

        // отсутствие прокси тоже кэшируется, иначе каждый вызов снова читал бы реестр
        let cached_none = cached_detect(&mut slot, false, start + Duration::from_secs(12), ttl, || {
            calls.fetch_add(1, Ordering::Relaxed);
            Some(proxy(7892))
        });
        assert!(cached_none.is_none());
        assert_eq!(calls.load(Ordering::Relaxed), 3);
    }
}
