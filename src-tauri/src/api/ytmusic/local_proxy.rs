// локальный http-connect прокси для yt-dlp: сам yt-dlp ходит через системный
// dns и системный маршрут, а приложение уже умеет doh и свой маршрут.
// живет один на процесс, перезапускается, если слушатель умер

use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

use crate::api::core::dns;

pub struct LocalProxy {
    pub url: String,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for LocalProxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub async fn start() -> Result<LocalProxy, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|err| format!("локальный прокси: {err}"))?;
    let port = listener
        .local_addr()
        .map_err(|err| format!("локальный прокси: {err}"))?
        .port();
    let task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(handle(stream));
        }
    });
    Ok(LocalProxy {
        url: format!("http://127.0.0.1:{port}"),
        task,
    })
}

// один listener на процесс: поднимать новый на каждый запуск yt-dlp незачем, а
// в статике он не умирает по Drop. умерший слушатель перезапускаем
static SHARED: std::sync::OnceLock<tokio::sync::Mutex<Option<LocalProxy>>> =
    std::sync::OnceLock::new();

pub async fn shared() -> Result<String, String> {
    let cell = SHARED.get_or_init(|| tokio::sync::Mutex::new(None));
    let mut guard = cell.lock().await;
    if let Some(proxy) = guard.as_ref() {
        if !proxy.task.is_finished() {
            return Ok(proxy.url.clone());
        }
    }
    let proxy = start().await?;
    let url = proxy.url.clone();
    *guard = Some(proxy);
    Ok(url)
}

async fn handle(stream: TcpStream) {
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);

    let mut request_line = String::new();
    let Ok(Ok(_)) = tokio::time::timeout(
        Duration::from_secs(10),
        reader.read_line(&mut request_line),
    )
    .await
    else {
        return;
    };

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default();
    let target = parts.next().unwrap_or_default();

    // заголовки читаем до пустой строки, значения не нужны
    loop {
        let mut line = String::new();
        match tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut line)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(_)) if line == "\r\n" || line == "\n" => break,
            Ok(Ok(_)) => {}
            _ => return,
        }
    }

    if !method.eq_ignore_ascii_case("CONNECT") {
        let _ = write_half
            .write_all(b"HTTP/1.1 405 Method Not Allowed\r\n\r\n")
            .await;
        return;
    }

    let Some((host, port)) = target.rsplit_once(':') else {
        let _ = write_half
            .write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n")
            .await;
        return;
    };
    let port = port.parse::<u16>().unwrap_or(443);

    let Some(ip) = resolve(host).await else {
        let _ = write_half
            .write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
            .await;
        return;
    };

    let Ok(mut upstream) = TcpStream::connect(SocketAddr::new(ip, port)).await else {
        let _ = write_half
            .write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
            .await;
        return;
    };

    // в буфере reader могли остаться байты после заголовков (tls hello)
    let buffered = reader.buffer().to_vec();
    let Ok(mut client) = reader.into_inner().reunite(write_half) else {
        return;
    };

    if client
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .await
        .is_err()
    {
        return;
    }
    if !buffered.is_empty() && upstream.write_all(&buffered).await.is_err() {
        return;
    }

    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
}

async fn resolve(host: &str) -> Option<IpAddr> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Some(ip);
    }
    if let Some(resolver) = dns::shared() {
        if let Some(ip) = resolver.lookup_ipv4(host).await {
            return Some(ip);
        }
    }
    let mut addrs = tokio::net::lookup_host((host, 443)).await.ok()?;
    addrs.next().map(|addr| addr.ip())
}
