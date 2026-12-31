use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;

use crate::api::core::dns::DohResolver;
use crate::api::core::guard;
use crate::api::core::http::ProxyConfig;
use crate::api::core::net::{self, Client, Fingerprint};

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
    let mut builder = Client::builder()
        .emulation(net::emulation(fingerprint))
        .redirect(guard::media_redirect_policy())
        // резолвер фильтрует непубличные адреса, соединение идет на уже проверенные ip
        .dns_resolver(guard::public_resolver(resolver))
        .tcp_nodelay(true)
        // встроенный обход дросселирует длинные соединения: каждый запрос на новом соединении
        .pool_max_idle_per_host(if proxy.is_some_and(|p| p.host == "127.0.0.1" && crate::bypass::port() == Some(p.port)) { 0 } else if anon { 8 } else { 16 })
        .connect_timeout(Duration::from_millis(CONNECT_TIMEOUT_MS));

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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    async fn fake_proxy(
        body: &'static str,
    ) -> (u16, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                hits_srv.fetch_add(1, Ordering::Relaxed);
                let mut buf = [0u8; 4096];
                let _ = tokio::io::AsyncReadExt::read(&mut sock, &mut buf).await;
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = tokio::io::AsyncWriteExt::write_all(&mut sock, response.as_bytes()).await;
            }
        });
        (port, hits, task)
    }

    fn proxy(port: u16) -> ProxyConfig {
        ProxyConfig {
            kind: "http".into(),
            host: "127.0.0.1".into(),
            port,
            username: String::new(),
            password: String::new(),
        }
    }

    #[tokio::test]
    async fn proxy_switch_keeps_existing_stream_snapshot() {
        let (port_a, hits_a, task_a) = fake_proxy("a").await;
        let (port_b, hits_b, task_b) = fake_proxy("b").await;
        let set_a = CacheHttp::build_clients(Some(&proxy(port_a)), None).unwrap();
        let cache = CacheHttp {
            clients: RwLock::new(set_a),
        };
        let old_snapshot = cache.snapshot();
        let set_b = CacheHttp::build_clients(Some(&proxy(port_b)), None).unwrap();
        cache.publish(set_b);
        let new_snapshot = cache.snapshot();

        let old_body = old_snapshot
            .client
            .get("http://127.0.0.1/stream")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(old_body, "a", "старый поток должен остаться на прежнем прокси");
        let new_body = new_snapshot
            .client
            .get("http://127.0.0.1/stream")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(new_body, "b", "новый поток должен идти через новый прокси");
        assert_eq!(hits_a.load(Ordering::Relaxed), 1);
        assert_eq!(hits_b.load(Ordering::Relaxed), 1);
        task_a.abort();
        task_b.abort();
    }
}
