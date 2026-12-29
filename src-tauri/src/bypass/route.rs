// выбор маршрута для моста: doh, пул edge-ip CloudFront, гонка стратегий desync

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, OnceLock};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::net::TcpStream;
use tokio::task::JoinSet;

use super::desync::{DesyncStrategy, DesyncTcpStream};
use crate::api::core::dns;

// свои запасные anycast-адреса CloudFront из разных префиксов: нужны, когда doh
// отдал заблокированную подсеть или его ответы подменены
const EDGE_FALLBACK_IPS: &[&str] = &[
    "13.35.166.94",
    "18.65.229.80",
    "52.85.132.42",
    "54.192.18.91",
    "99.86.4.88",
    "108.138.85.55",
    "143.204.101.77",
    "18.154.144.62",
];

const CACHE_TTL: Duration = Duration::from_secs(600);
const CONNECT_TIMEOUT: Duration = Duration::from_millis(2500);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum HostGroup {
    Api,
    Website,
    WebAssets,
    CloudFrontCdn,
    MediaCdn,
    Other,
}

impl HostGroup {
    pub fn from_host(host: &str) -> Self {
        let h = host.to_ascii_lowercase();
        if h == "api-v2.soundcloud.com" || h == "api.soundcloud.com" {
            Self::Api
        } else if matches!(
            h.as_str(),
            "soundcloud.com"
                | "www.soundcloud.com"
                | "m.soundcloud.com"
                | "on.soundcloud.com"
                | "secure.soundcloud.com"
                | "api-auth.soundcloud.com"
        ) {
            Self::Website
        } else if h == "a-v2.sndcdn.com" {
            Self::WebAssets
        } else if h.starts_with("cf-") || h == "i1.sndcdn.com" || h == "wis.sndcdn.com" {
            Self::CloudFrontCdn
        } else if h.ends_with(".sndcdn.com") || h.ends_with(".soundcloud.cloud") {
            Self::MediaCdn
        } else {
            Self::Other
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Api => "api",
            Self::Website => "website",
            Self::WebAssets => "web-assets",
            Self::CloudFrontCdn => "cloudfront-cdn",
            Self::MediaCdn => "media-cdn",
            Self::Other => "other",
        }
    }

    pub fn from_label(label: &str) -> Option<Self> {
        match label {
            "api" => Some(Self::Api),
            "website" => Some(Self::Website),
            "web-assets" => Some(Self::WebAssets),
            "cloudfront-cdn" => Some(Self::CloudFrontCdn),
            "media-cdn" => Some(Self::MediaCdn),
            "other" => Some(Self::Other),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
struct WinningRoute {
    host: String,
    strategy: DesyncStrategy,
    ip: IpAddr,
    latency_ms: u64,
    updated_at: Instant,
}

#[derive(Default)]
struct RouteState {
    routes: HashMap<HostGroup, WinningRoute>,
    bad_ips: HashMap<IpAddr, Instant>,
}

static STATE: OnceLock<Mutex<RouteState>> = OnceLock::new();
static TLS: OnceLock<Option<Arc<rustls::ClientConfig>>> = OnceLock::new();
static CACHE_LOADED: AtomicBool = AtomicBool::new(false);

#[derive(Serialize, Deserialize)]
struct SavedRoute {
    group: String,
    host: String,
    strategy: String,
    ip: String,
    latency_ms: u64,
    age_secs: u64,
}

fn cache_file() -> Option<PathBuf> {
    dirs::data_local_dir().map(|dir| dir.join("aether").join("bypass_routes.json"))
}

// маршруты прошлого запуска: если им меньше 10 минут, первый запрос не ждёт гонку проб
fn ensure_loaded() {
    if CACHE_LOADED.swap(true, Ordering::Relaxed) {
        return;
    }
    let Some(path) = cache_file() else {
        return;
    };
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return;
    };
    let Ok(items) = serde_json::from_str::<Vec<SavedRoute>>(&raw) else {
        return;
    };
    let Ok(mut guard) = state().lock() else {
        return;
    };
    let now = Instant::now();
    for item in items {
        if item.age_secs >= CACHE_TTL.as_secs() {
            continue;
        }
        let Some(group) = HostGroup::from_label(&item.group) else {
            continue;
        };
        let Ok(ip) = item.ip.parse::<IpAddr>() else {
            continue;
        };
        let Some(strategy) = DesyncStrategy::from_title(&item.strategy) else {
            continue;
        };
        let updated_at = now
            .checked_sub(Duration::from_secs(item.age_secs))
            .unwrap_or(now);
        guard.routes.insert(
            group,
            WinningRoute {
                host: item.host,
                strategy,
                ip,
                latency_ms: item.latency_ms,
                updated_at,
            },
        );
    }
}

fn save_cache() {
    let Some(path) = cache_file() else {
        return;
    };
    let items: Vec<SavedRoute> = match state().lock() {
        Ok(guard) => guard
            .routes
            .iter()
            .map(|(group, route)| SavedRoute {
                group: group.label().to_string(),
                host: route.host.clone(),
                strategy: route.strategy.title().to_string(),
                ip: route.ip.to_string(),
                latency_ms: route.latency_ms,
                age_secs: route.updated_at.elapsed().as_secs().min(CACHE_TTL.as_secs()),
            })
            .collect(),
        Err(_) => return,
    };
    let Ok(raw) = serde_json::to_string(&items) else {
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
fn state() -> &'static Mutex<RouteState> {
    STATE.get_or_init(|| Mutex::new(RouteState::default()))
}

fn tls_config() -> Option<Arc<rustls::ClientConfig>> {
    TLS.get_or_init(|| {
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let cfg = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .ok()?
            .with_root_certificates(roots)
            .with_no_client_auth();
        Some(Arc::new(cfg))
    })
    .clone()
}

pub fn is_cf_eligible(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    h == "api-v2.soundcloud.com"
        || h == "i1.sndcdn.com"
        || h == "wis.sndcdn.com"
        || h.starts_with("cf-")
}

// адреса из doh плюс запасной пул edge для CloudFront-хостов
pub async fn resolve_candidates(host: &str) -> Vec<IpAddr> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return vec![ip];
    }
    let mut ips = match dns::shared() {
        Some(resolver) => resolver.lookup_all(host).await,
        None => Vec::new(),
    };
    if ips.is_empty() {
        log::warn!("[bypass] doh не дал адресов для {}, пробуем системный dns", host);
        if let Ok(lookup) = tokio::net::lookup_host((host, 443)).await {
            ips = lookup.map(|s| s.ip()).collect();
        }
    }
    if is_cf_eligible(host) {
        for raw in EDGE_FALLBACK_IPS {
            if let Ok(ip) = raw.parse::<IpAddr>() {
                if !ips.contains(&ip) {
                    ips.push(ip);
                }
            }
        }
    }
    ips
}

fn is_bad(ip: IpAddr) -> bool {
    match state().lock() {
        Ok(guard) => guard
            .bad_ips
            .get(&ip)
            .is_some_and(|ts| ts.elapsed() < Duration::from_secs(180)),
        Err(_) => false,
    }
}

fn mark_bad(ip: IpAddr) {
    if let Ok(mut guard) = state().lock() {
        guard.bad_ips.retain(|_, ts| ts.elapsed() < Duration::from_secs(180));
        guard.bad_ips.insert(ip, Instant::now());
        if guard.routes.values().any(|r| r.ip == ip) {
            // маршрут группы мог быть построен на этом ip, пусть перепроверит
            guard.routes.retain(|_, r| r.ip != ip);
        }
    }
}

fn cached(group: HostGroup, host: &str) -> Option<(IpAddr, DesyncStrategy)> {
    ensure_loaded();
    let (ip, strategy, fresh) = {
        let guard = state().lock().ok()?;
        let route = guard.routes.get(&group)?;
        // в одной группе несколько хостов с разными cdn-адресами, чужой ip не переиспользуем
        if !route.host.eq_ignore_ascii_case(host) {
            return None;
        }
        (route.ip, route.strategy, route.updated_at.elapsed() < CACHE_TTL)
    };
    if fresh && !is_bad(ip) {
        Some((ip, strategy))
    } else {
        None
    }
}

fn record(group: HostGroup, host: &str, ip: IpAddr, strategy: DesyncStrategy, latency_ms: u64) {
    if let Ok(mut guard) = state().lock() {
        guard.routes.insert(
            group,
            WinningRoute {
                host: host.to_ascii_lowercase(),
                strategy,
                ip,
                latency_ms,
                updated_at: Instant::now(),
            },
        );
        guard.bad_ips.remove(&ip);
    }
    save_cache();
}

// прогрев маршрута без ожидания пользователя: держим запись в кэше к первому запросу
pub async fn warm_host(host: &str) {
    let _ = pick_route(host, 443).await;
}

async fn probe_tls(ip: IpAddr, port: u16, host: &str, strategy: DesyncStrategy) -> bool {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let Some(cfg) = tls_config() else {
        return false;
    };
    let tcp = match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(SocketAddr::new(ip, port))).await {
        Ok(Ok(tcp)) => tcp,
        _ => return false,
    };
    let stream = DesyncTcpStream::new(tcp, strategy);
    let connector = tokio_rustls::TlsConnector::from(cfg);
    let Ok(server_name) = rustls_pki_types::ServerName::try_from(host.to_string()) else {
        return false;
    };
    let mut tls = match tokio::time::timeout(Duration::from_millis(2000), connector.connect(server_name, stream)).await {
        Ok(Ok(tls)) => tls,
        _ => return false,
    };
    let req = format!("HEAD / HTTP/1.1\r\nHost: {host}\r\nUser-Agent: aether-probe\r\nConnection: close\r\n\r\n");
    if tls.write_all(req.as_bytes()).await.is_err() {
        return false;
    }
    let mut head = [0u8; 16];
    let n = match tokio::time::timeout(Duration::from_millis(1800), tls.read(&mut head)).await {
        Ok(Ok(n)) => n,
        _ => return false,
    };
    n >= 7 && head.starts_with(b"HTTP/1.")
}

async fn pick_route(host: &str, port: u16) -> Option<(IpAddr, DesyncStrategy)> {
    let group = HostGroup::from_host(host);
    if let Some(hit) = cached(group, host) {
        return Some(hit);
    }
    let ips = resolve_candidates(host).await;
    if ips.is_empty() {
        return None;
    }
    // первые адреса из doh приоритетнее, но в гонке участвуют и остальные
    let max_ips = ips.len().min(6);
    let candidates = ips[..max_ips].to_vec();

    if port != 443 {
        // для не-tls портов стратегии не нужны
        return Some((candidates[0], DesyncStrategy::Disabled));
    }

    // ручной форс стратегии из отладки: без гонки и без кэша победителя
    let strategies = DesyncStrategy::probe_candidates();
    let mut pairs: Vec<(IpAddr, DesyncStrategy)> = Vec::new();
    for (s_idx, &strat) in strategies.iter().enumerate() {
        let primary = candidates[s_idx % candidates.len()];
        if !is_bad(primary) {
            pairs.push((primary, strat));
        }
        if candidates.len() > 1 {
            let alt = candidates[(s_idx + 1) % candidates.len()];
            if alt != primary && !is_bad(alt) {
                pairs.push((alt, strat));
            }
        }
    }
    pairs.truncate(12);

    if !pairs.is_empty() {
        let mut set: JoinSet<Option<(IpAddr, DesyncStrategy, u64)>> = JoinSet::new();
        for (ip, strat) in pairs {
            let host_owned = host.to_string();
            let started = Instant::now();
            set.spawn(async move {
                if probe_tls(ip, port, &host_owned, strat).await {
                    Some((ip, strat, started.elapsed().as_millis().max(1) as u64))
                } else {
                    None
                }
            });
        }
        // бюджет меньше connect_timeout wreq (5 с), иначе клиент отвалится раньше ответа моста
        let deadline = tokio::time::Instant::now() + Duration::from_millis(3800);
        loop {
            match tokio::time::timeout_at(deadline, set.join_next()).await {
                Ok(Some(Ok(Some((ip, strat, ms))))) => {
                    set.abort_all();
                    record(group, host, ip, strat, ms);
                    log::info!("[bypass] {} ({}) маршрут {} через {} ({} мс)", host, group.label(), strat.title(), ip, ms);
                    return Some((ip, strat));
                }
                Ok(Some(_)) => continue,
                Ok(None) => break,
                Err(_) => {
                    set.abort_all();
                    break;
                }
            }
        }
    }

    // ничего не прошло: отдаём первый живой ip с дефолтной стратегией, клиент сам повторит
    let ip = candidates[0];
    mark_bad(ip);
    record(group, host, ip, DesyncStrategy::TlsRecordSplit, 0);
    Some((ip, DesyncStrategy::TlsRecordSplit))
}

pub async fn connect(host: &str, port: u16) -> Result<DesyncTcpStream, String> {
    let (ip, strategy) = pick_route(host, port)
        .await
        .ok_or_else(|| format!("не удалось разрешить {}", host))?;
    let tcp = tokio::time::timeout(
        CONNECT_TIMEOUT,
        TcpStream::connect(SocketAddr::new(ip, port)),
    )
    .await
    .map_err(|_| format!("tcp таймаут {}:{}", host, port))?
    .map_err(|e| format!("tcp {} ({}): {}", host, ip, e))?;
    Ok(DesyncTcpStream::new(tcp, strategy))
}

#[derive(Serialize)]
pub struct RouteInfo {
    pub group: &'static str,
    pub strategy: String,
    pub ip: String,
    pub latency_ms: u64,
    pub age_secs: u64,
}

impl RouteInfo {
    pub fn ms_label(&self) -> String {
        if self.latency_ms == 0 {
            "без проверки".to_string()
        } else {
            format!("{} мс", self.latency_ms)
        }
    }
}

pub fn snapshot() -> Vec<RouteInfo> {
    ensure_loaded();
    let Ok(guard) = state().lock() else {
        return Vec::new();
    };
    let mut out: Vec<RouteInfo> = guard
        .routes
        .iter()
        .map(|(g, r)| RouteInfo {
            group: g.label(),
            strategy: r.strategy.title().to_string(),
            ip: r.ip.to_string(),
            latency_ms: r.latency_ms,
            age_secs: r.updated_at.elapsed().as_secs(),
        })
        .collect();
    out.sort_by_key(|r| r.group);
    out
}

pub fn snapshot_serde() -> Vec<SnapshotRoute> {
    snapshot()
        .into_iter()
        .map(|r| SnapshotRoute {
            group: r.group.to_string(),
            strategy: r.strategy,
            ip: r.ip,
            latency_ms: r.latency_ms,
            age_secs: r.age_secs,
        })
        .collect()
}

#[derive(Serialize)]
pub struct SnapshotRoute {
    pub group: String,
    pub strategy: String,
    pub ip: String,
    pub latency_ms: u64,
    pub age_secs: u64,
}

pub fn clear() {
    ensure_loaded();
    if let Ok(mut guard) = state().lock() {
        guard.routes.clear();
        guard.bad_ips.clear();
    }
    save_cache();
}
