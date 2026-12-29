use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;

use crate::api::core::dns::DohResolver;
use crate::api::core::http::{with_dns_resolver, ProxyConfig};
use crate::api::core::net::{self, Client, Fingerprint, Policy};

const CONNECT_TIMEOUT_MS: u64 = 5_000;
const MEDIA_TIMEOUT_SECS: u64 = 130;
const ANON_READ_TIMEOUT_SECS: u64 = 20;
const ANON_TOTAL_TIMEOUT_SECS: u64 = 180;

// четыре профиля одного поколения публикуются одним снимком, без смеси Chrome/Firefox
pub(crate) struct ClientSet {
    pub(crate) client: Client,
    pub(crate) anon: Client,
    pub(crate) alt: Client,
    pub(crate) anon_alt: Client,
}

pub struct CacheHttp {
    clients: RwLock<Arc<ClientSet>>,
}

impl CacheHttp {
    fn new() -> Self {
        let clients = Self::build_clients(None, None).unwrap_or_else(|err| {
            log::error!("[media] стартовый клиент не собрался: {err}");
            Arc::new(ClientSet {
                client: Client::new(),
                anon: Client::new(),
                alt: Client::new(),
                anon_alt: Client::new(),
            })
        });
        Self { clients: RwLock::new(clients) }
    }

    // один снимок для пары основной/запасной клиент: открытый поток не сменит
    // маршрут или отпечаток посреди загрузки после apply_all
    pub(crate) fn snapshot(&self) -> Arc<ClientSet> {
        self.clients.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn client(&self) -> Client {
        self.clients.read().unwrap_or_else(|e| e.into_inner()).client.clone()
    }

    pub fn anon(&self) -> Client {
        self.clients.read().unwrap_or_else(|e| e.into_inner()).anon.clone()
    }

    // 403 на sndcdn это чаще отпечаток, чем прокси: второй профиль браузера обходит проверку
    pub fn alt(&self) -> Client {
        self.clients.read().unwrap_or_else(|e| e.into_inner()).alt.clone()
    }

    pub fn anon_alt(&self) -> Client {
        self.clients.read().unwrap_or_else(|e| e.into_inner()).anon_alt.clone()
    }

    pub(crate) fn build_clients(
        proxy: Option<&ProxyConfig>,
        resolver: Option<Arc<DohResolver>>,
    ) -> Result<Arc<ClientSet>, String> {
        Ok(Arc::new(ClientSet {
            client: build_client(false, proxy, Fingerprint::Chrome, resolver.clone())?,
            anon: build_client(true, proxy, Fingerprint::Chrome, resolver.clone())?,
            alt: build_client(false, proxy, Fingerprint::Firefox, resolver.clone())?,
            anon_alt: build_client(true, proxy, Fingerprint::Firefox, resolver)?,
        }))
    }

    pub(crate) fn publish(&self, clients: Arc<ClientSet>) {
        *self.clients.write().unwrap_or_else(|e| e.into_inner()) = clients;
    }
}

fn build_client(
    anon: bool,
    proxy: Option<&ProxyConfig>,
    fingerprint: Fingerprint,
    resolver: Option<Arc<DohResolver>>,
) -> Result<Client, String> {
    let mut builder = with_dns_resolver(
        Client::builder()
            .emulation(net::emulation(fingerprint))
            .redirect(Policy::limited(10))
            .tcp_nodelay(true)
            // встроенный обход дросселирует длинные соединения: каждый запрос на новом соединении
            .pool_max_idle_per_host(if proxy.is_some_and(|p| p.host == "127.0.0.1" && crate::bypass::port() == Some(p.port)) { 0 } else if anon { 8 } else { 16 })
            .connect_timeout(Duration::from_millis(CONNECT_TIMEOUT_MS)),
        resolver,
    );

    // у медиа ограничиваем простой чтения, иначе большой трек оборвется по общему таймауту
    builder = if anon {
        // общий таймаут на весь трек, а не на чтение: иначе медленный прокси рвет загрузку
        builder
            .timeout(Duration::from_secs(ANON_TOTAL_TIMEOUT_SECS))
            .read_timeout(Duration::from_secs(ANON_READ_TIMEOUT_SECS))
    } else {
        builder.read_timeout(Duration::from_secs(MEDIA_TIMEOUT_SECS))
    };

    // прокси берем тот же, что и у остального клиента aether
    if let Some(p) = proxy {
        if !p.host.is_empty() && p.port > 0 {
            let parsed = net::proxy(&p.url())
                .ok_or_else(|| format!("не удалось разобрать адрес прокси {}:{}", p.host, p.port))?;
            builder = builder.proxy(parsed);
        }
    }

    builder
        .build()
        .map_err(|err| format!("не удалось собрать медиа-клиент с прокси: {err}"))
}

static HTTP: OnceLock<std::sync::Arc<CacheHttp>> = OnceLock::new();

pub fn shared() -> std::sync::Arc<CacheHttp> {
    HTTP.get_or_init(|| std::sync::Arc::new(CacheHttp::new())).clone()
}
