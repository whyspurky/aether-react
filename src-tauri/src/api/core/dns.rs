use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

use hickory_resolver::config::{self, LookupIpStrategy, ResolverConfig};
use hickory_resolver::net::runtime::TokioRuntimeProvider;
use hickory_resolver::TokioResolver;
// единственное место кроме api/net.rs, где видно библиотеку: резолвер реализует
// её трейт, спрятать это без отдельной абстракции нельзя
use wreq::dns::{Addrs, Name, Resolve, Resolving};

// последний удачный адрес не должен пережить смену сети или протухнуть навсегда
const LAST_GOOD_TTL: Duration = Duration::from_secs(600);
const SYSTEM_DNS_TIMEOUT: Duration = Duration::from_secs(3);

// провайдер в россии подменяет ответы на хосты звука, doh отвечает честно
// если doh не ответил, запрос уходит в системный резолвер, чтобы не остаться без сети
pub struct DohResolver {
    doh: TokioResolver,
    // последние удачные адреса: если все doh и системный dns упали, отдаём их
    last_good: Arc<Mutex<HashMap<String, (Instant, Vec<IpAddr>)>>>,
    // одновременные lookup одного имени ждут один поход в doh, а не дублируют его
    flights: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    #[cfg(test)]
    test_lookup: Option<FakeLookup>,
}

#[cfg(test)]
type FakeLookup = Arc<
    dyn Fn(String) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Vec<IpAddr>, String>> + Send>>
        + Send
        + Sync,
>;

impl DohResolver {
    fn build() -> Option<Self> {
    // собственные bootstrap-ip: имена резолверов не резолвим через системный dns,
    // иначе при отравленном dns doh сам не поднимется
    const ENDPOINTS: &[(&str, &str, &str)] = &[
        ("1.1.1.1", "cloudflare-dns.com", "/dns-query"),
        ("1.0.0.1", "cloudflare-dns.com", "/dns-query"),
        ("8.8.8.8", "dns.google", "/dns-query"),
        ("8.8.4.4", "dns.google", "/dns-query"),
        ("94.140.14.14", "dns.adguard-dns.com", "/dns-query"),
        ("9.9.9.9", "dns.quad9.net", "/dns-query"),
    ];
    let mut servers = Vec::new();
    for (ip, name, path) in ENDPOINTS {
        let Ok(ip) = ip.parse::<IpAddr>() else {
            continue;
        };
        servers.push(config::NameServerConfig::https(
            ip,
            std::sync::Arc::from(*name),
            Some(std::sync::Arc::from(*path)),
        ));
    }
    if servers.is_empty() {
        return None;
    }

    // собираем резолвер с явными bootstrap-адресами и разумными границами TTL
    let mut builder = TokioResolver::builder_with_config(
        ResolverConfig::from_name_servers(servers),
        TokioRuntimeProvider::default(),
    );
    let options = builder.options_mut();
    options.ip_strategy = LookupIpStrategy::Ipv4AndIpv6;
    options.timeout = Duration::from_secs(3);
    options.attempts = 2;
    // запрашиваем несколько провайдеров параллельно, кто первый ответил тот и выиграл
    options.num_concurrent_reqs = 3;
    options.cache_size = 8192;
    options.positive_min_ttl = Some(Duration::from_secs(60));
    options.positive_max_ttl = Some(Duration::from_secs(1800));
    // отрицательный ответ тоже кэшируется, но коротко: сеть или прокси могли смениться
    options.negative_min_ttl = Some(Duration::from_secs(5));
    options.negative_max_ttl = Some(Duration::from_secs(60));
    builder
        .build()
        .ok()
        .map(|doh| Self {
            doh,
            last_good: Arc::new(Mutex::new(HashMap::new())),
            flights: Arc::new(Mutex::new(HashMap::new())),
            #[cfg(test)]
            test_lookup: None,
        })
}

    // адрес через doh для локального прокси yt-dlp: системный dns может
    // отдавать подмененный ip, а ipv4 нужен первым, ipv6 часто не маршрутизируется
    pub async fn lookup_ipv4(&self, host: &str) -> Option<IpAddr> {
        let all = self.lookup_all(host).await;
        all.iter()
            .find(|ip| ip.is_ipv4())
            .or_else(|| all.first())
            .copied()
    }

    fn remember_last_good(&self, host: &str, ips: Vec<IpAddr>) {
        if let Ok(mut guard) = self.last_good.lock() {
            guard.insert(host.to_ascii_lowercase(), (Instant::now(), ips));
        }
    }

    fn fresh_last_good(&self, host: &str) -> Option<Vec<IpAddr>> {
        let key = host.to_ascii_lowercase();
        let mut guard = self.last_good.lock().ok()?;
        match guard.get(&key) {
            Some((at, ips)) if at.elapsed() < LAST_GOOD_TTL => Some(ips.clone()),
            Some(_) => {
                guard.remove(&key);
                None
            }
            None => None,
        }
    }

    fn flight_lock(&self, host: &str) -> Arc<tokio::sync::Mutex<()>> {
        let Ok(mut map) = self.flights.lock() else {
            return Arc::new(tokio::sync::Mutex::new(()));
        };
        map.retain(|_, lock| Arc::strong_count(lock) > 1);
        map.entry(host.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    async fn lookup_addresses(&self, host: &str) -> Result<Vec<IpAddr>, String> {
        #[cfg(test)]
        if let Some(fake) = &self.test_lookup {
            return fake(host.to_string()).await;
        }
        match self.doh.lookup_ip(host).await {
            Ok(lookup) => {
                let mut v4 = Vec::new();
                let mut v6 = Vec::new();
                for ip in lookup.iter() {
                    if ip.is_ipv4() {
                        v4.push(ip);
                    } else {
                        v6.push(ip);
                    }
                }
                v4.extend(v6);
                Ok(v4)
            }
            Err(err) => Err(err.to_string()),
        }
    }

    // все адреса из doh для моста обхода: ipv4 первыми, при отказе последний удачный ответ
    pub async fn lookup_all(&self, host: &str) -> Vec<IpAddr> {
        let key = host.to_ascii_lowercase();
        let flight = self.flight_lock(&key);
        let _flight = flight.lock().await;
        let started = Instant::now();
        match self.lookup_addresses(host).await {
            Ok(ips) => {
                if !ips.is_empty() {
                    self.remember_last_good(&key, ips.clone());
                }
                log::debug!(
                    "[dns] {}: {} адресов за {:?}",
                    host,
                    ips.len(),
                    started.elapsed()
                );
                ips
            }
            Err(err) => {
                log::warn!("[dns] doh не ответил для {}: {}", host, err);
                self.fresh_last_good(&key).unwrap_or_default()
            }
        }
    }

    #[cfg(test)]
    fn with_test_lookup<F, Fut>(lookup: F) -> Option<Self>
    where
        F: Fn(String) -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = Result<Vec<IpAddr>, String>> + Send + 'static,
    {
        let mut resolver = Self::build()?;
        resolver.test_lookup = Some(Arc::new(move |host| Box::pin(lookup(host))));
        Some(resolver)
    }
}

static RESOLVER: OnceLock<RwLock<Option<Arc<DohResolver>>>> = OnceLock::new();

pub fn shared() -> Option<Arc<DohResolver>> {
    let slot = RESOLVER.get_or_init(|| RwLock::new(None));
    if let Some(resolver) = slot.read().ok().and_then(|guard| guard.clone()) {
        return Some(resolver);
    }
    let built = DohResolver::build().map(Arc::new);
    let mut guard = slot.write().ok()?;
    if guard.is_none() {
        *guard = built;
    }
    guard.clone()
}

// новый резолвер собирается до публикации новых пулов и подменяется одним поколением
pub(crate) fn fresh() -> Option<Arc<DohResolver>> {
    DohResolver::build().map(Arc::new)
}

pub(crate) fn install(resolver: Option<Arc<DohResolver>>) {
    if let Ok(mut guard) = RESOLVER.get_or_init(|| RwLock::new(None)).write() {
        *guard = resolver;
    }
}

fn addrs(iterator: impl Iterator<Item = IpAddr>) -> Addrs {
    Box::new(
        iterator
            .map(|ip| SocketAddr::new(ip, 0))
            .collect::<Vec<_>>()
            .into_iter(),
    )
}

impl Resolve for DohResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let resolver = self.clone();
        let host = name.as_str().to_string();
        Box::pin(async move {
            let ips = resolver.lookup_all(&host).await;
            if !ips.is_empty() {
                return Ok(addrs(ips.into_iter()));
            }
            // честно помечаем: doh не ответил, ушли в системный резолвер, он может врать
            log::warn!("[dns] doh не ответил для {}, фолбэк на системный dns", host);
            let found = tokio::time::timeout(
                SYSTEM_DNS_TIMEOUT,
                tokio::net::lookup_host((host.as_str(), 0)),
            )
            .await
            .map_err(|_| {
                std::io::Error::new(std::io::ErrorKind::TimedOut, "системный dns не ответил")
            })??;
            Ok(addrs(found.map(|addr| addr.ip())))
        })
    }
}

impl Clone for DohResolver {
    fn clone(&self) -> Self {
        Self {
            doh: self.doh.clone(),
            // адреса последнего удачного ответа общие для всех клонов резолвера
            last_good: Arc::clone(&self.last_good),
            flights: Arc::clone(&self.flights),
            #[cfg(test)]
            test_lookup: self.test_lookup.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolver_builds() {
        assert!(DohResolver::build().is_some());
    }

    #[test]
    fn clones_share_last_good_addresses() {
        let Some(first) = DohResolver::build() else {
            return;
        };
        let second = first.clone();
        first.remember_last_good("example.invalid", vec!["127.0.0.1".parse().unwrap()]);
        assert_eq!(
            second.fresh_last_good("example.invalid"),
            Some(vec!["127.0.0.1".parse().unwrap()])
        );
    }

    #[test]
    fn clones_share_flight_for_same_host() {
        let Some(first) = DohResolver::build() else {
            return;
        };
        let second = first.clone();
        let a = first.flight_lock("example.invalid");
        let b = second.flight_lock("example.invalid");
        let c = first.flight_lock("other.invalid");
        assert!(Arc::ptr_eq(&a, &b));
        assert!(!Arc::ptr_eq(&a, &c));
    }

    #[test]
    fn stale_last_good_is_not_reused() {
        let Some(first) = DohResolver::build() else {
            return;
        };
        first.last_good.lock().unwrap().insert(
            "stale.invalid".into(),
            (
                Instant::now() - LAST_GOOD_TTL - Duration::from_secs(1),
                vec!["127.0.0.1".parse().unwrap()],
            ),
        );
        assert!(first.fresh_last_good("stale.invalid").is_none());
    }

    #[tokio::test]
    async fn slow_doh_lookup_is_bounded_by_connect_timeout() {
        let resolver = DohResolver::with_test_lookup(|_host| async {
            tokio::time::sleep(Duration::from_secs(3)).await;
            Ok(vec!["127.0.0.1".parse::<IpAddr>().unwrap()])
        })
        .unwrap();
        let client = wreq::Client::builder()
            .dns_resolver(resolver)
            .connect_timeout(Duration::from_millis(120))
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let started = Instant::now();
        assert!(client.get("http://slow.invalid/").send().await.is_err());
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "медленный dns не перекрыт connect_timeout: {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn failed_doh_lookup_uses_fresh_last_good() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let fail = Arc::new(AtomicBool::new(false));
        let flag = fail.clone();
        let resolver = DohResolver::with_test_lookup(move |_host| {
            let flag = flag.clone();
            async move {
                if flag.load(Ordering::Relaxed) {
                    Err("doh timeout".into())
                } else {
                    Ok(vec!["127.0.0.1".parse::<IpAddr>().unwrap()])
                }
            }
        })
        .unwrap();
        let expected = vec!["127.0.0.1".parse::<IpAddr>().unwrap()];
        assert_eq!(resolver.lookup_all("keep.invalid").await, expected);
        fail.store(true, Ordering::Relaxed);
        assert_eq!(resolver.lookup_all("keep.invalid").await, expected);
    }

    #[tokio::test]
    async fn slow_host_does_not_block_lookup_of_another_host() {
        let resolver = DohResolver::with_test_lookup(|host| async move {
            if host == "slow.invalid" {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            Ok(vec!["127.0.0.1".parse::<IpAddr>().unwrap()])
        })
        .unwrap();
        let slow = resolver.clone();
        let slow_task = tokio::spawn(async move { slow.lookup_all("slow.invalid").await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        let fast = tokio::time::timeout(
            Duration::from_millis(200),
            resolver.lookup_all("fast.invalid"),
        )
        .await
        .expect("быстрый хост не должен ждать медленный");
        assert_eq!(fast.len(), 1);
        assert!(!slow_task.is_finished());
        slow_task.abort();
    }

    #[tokio::test]
    #[ignore]
    async fn live_soundcloud_reachable() {
        let client = wreq::Client::builder()
            .dns_resolver(shared().unwrap())
            .build()
            .unwrap();
        let resp = client.get("https://soundcloud.com/").send().await.unwrap();
        assert!(resp.status().is_success(), "status {}", resp.status());
    }
}
