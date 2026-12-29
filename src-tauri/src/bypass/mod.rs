// встроенный обход блокировок: мост socks5/http connect на loopback, внутри doh,
// пул edge-ip CloudFront и фрагментация TLS ClientHello без драйверов и админа

pub mod bridge;
pub mod desync;
pub mod route;

use std::net::TcpListener as StdListener;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;
use tokio::net::TcpListener;

static PORT: OnceLock<u16> = OnceLock::new();
static START_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static START_COUNT: AtomicU64 = AtomicU64::new(0);

pub fn port() -> Option<u16> {
    PORT.get().copied()
}

// активен ли сейчас встроенный обход как явный прокси для wreq-пулов
pub fn is_bypass_active() -> bool {
    let Some(port) = port() else {
        return false;
    };
    crate::api::core::http::get_proxy_status()
        .is_some_and(|p| p.host == "127.0.0.1" && p.port == port)
}

// запускает мост один раз на процесс; ошибка старта не кэшируется, можно повторить
pub fn ensure_started() -> Result<u16, String> {
    if let Some(p) = PORT.get() {
        return Ok(*p);
    }
    let guard = START_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| "bypass: lock отравлен".to_string())?;
    if let Some(p) = PORT.get() {
        return Ok(*p);
    }
    let std_listener = StdListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("bypass: не удалось занять loopback-порт: {e}"))?;
    let port = std_listener
        .local_addr()
        .map_err(|e| format!("bypass: local_addr: {e}"))?
        .port();
    std_listener
        .set_nonblocking(true)
        .map_err(|e| format!("bypass: nonblocking: {e}"))?;

    std::thread::Builder::new()
        .name("aether-bypass".into())
        .spawn(move || {
            let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
                Ok(rt) => rt,
                Err(e) => {
                    log::error!("[bypass] runtime не создан: {e}");
                    return;
                }
            };
            // раз в 10 минут сбрасываем маршруты, чтобы не залипнуть на протухшем edge/стратегии
            runtime.spawn(async {
                let mut tick = tokio::time::interval(std::time::Duration::from_secs(600));
                tick.tick().await;
                loop {
                    tick.tick().await;
                    route::clear();
                    log::info!("[bypass] кэш маршрутов сброшен по таймеру");
                }
            });
            runtime.block_on(async move {
                let listener = match TcpListener::from_std(std_listener) {
                    Ok(l) => l,
                    Err(e) => {
                        log::error!("[bypass] listener не создан: {e}");
                        return;
                    }
                };
                log::info!("[bypass] мост слушает 127.0.0.1:{port}");
                bridge::run(listener, port).await;
            });
        })
        .map_err(|e| format!("bypass: не удалось запустить поток: {e}"))?;

    let _ = PORT.set(port);
    START_COUNT.fetch_add(1, Ordering::Relaxed);
    drop(guard);
    Ok(port)
}

#[derive(Serialize)]
pub struct BypassStatus {
    pub running: bool,
    pub port: Option<u16>,
    pub clients: usize,
    pub routes: Vec<route::SnapshotRoute>,
    pub uploaded: u64,
    pub downloaded: u64,
    pub plans: Vec<crate::track_cache::range_limit::PlanInfo>,
}

#[tauri::command]
pub async fn bypass_status() -> BypassStatus {
    let (uploaded, downloaded) = bridge::totals();
    BypassStatus {
        running: PORT.get().is_some(),
        port: PORT.get().copied(),
        clients: bridge::active_clients(),
        routes: route::snapshot_serde(),
        uploaded,
        downloaded,
        plans: crate::track_cache::range_limit::snapshot(),
    }
}

// перепроверить маршруты: сбросить кэш стратегий и плохих ip
#[tauri::command]
pub async fn bypass_refresh() -> BypassStatus {
    route::clear();
    bypass_status().await
}

#[tauri::command]
pub async fn proxy_set_builtin() -> Result<(), String> {
    crate::api::core::http::apply_all_bypass()
}

// фоновый прогрев маршрутов после включения обхода, чтобы первый трек не ждал гонку проб
pub fn warm_routes() {
    tauri::async_runtime::spawn(async {
        let hosts = [
            "api-v2.soundcloud.com",
            "playback.media-streaming.soundcloud.cloud",
            "cf-hls-media.sndcdn.com",
            "soundcloud.com",
        ];
        let futures = hosts.into_iter().map(route::warm_host);
        futures::future::join_all(futures).await;
    });
}
