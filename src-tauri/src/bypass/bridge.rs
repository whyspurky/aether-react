// локальный мост для wreq и браузера: socks5 и http connect на 127.0.0.1,
// внутри тот же маршрут с doh, пулом edge и фрагментацией clienthello

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::route;

const MAX_BRIDGE_CLIENTS: usize = 48;
static TOTAL_UP: AtomicU64 = AtomicU64::new(0);
static TOTAL_DOWN: AtomicU64 = AtomicU64::new(0);

pub fn totals() -> (u64, u64) {
    (
        TOTAL_UP.load(Ordering::Relaxed),
        TOTAL_DOWN.load(Ordering::Relaxed),
    )
}
static CLIENTS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

pub async fn run(listener: TcpListener, port: u16) {
    loop {
        let (client, _peer) = match listener.accept().await {
            Ok(v) => v,
            Err(e) => {
                log::warn!("[bypass] accept: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let current = CLIENTS.load(std::sync::atomic::Ordering::Relaxed);
        if current >= MAX_BRIDGE_CLIENTS {
            drop(client);
            continue;
        }
        CLIENTS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        tokio::spawn(async move {
            let _ = client.set_nodelay(true);
            // без внешнего таймаута на весь туннель: длинная загрузка/трек не должны рваться через 30 с
            if let Err(e) = handle_client(client, port).await {
                log::debug!("[bypass] соединение: {e}");
            }
            CLIENTS.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
        });
    }
}

pub fn active_clients() -> usize {
    CLIENTS.load(std::sync::atomic::Ordering::Relaxed)
}

async fn handle_client(mut client: TcpStream, port: u16) -> Result<(), String> {
    let first = client.read_u8().await.map_err(|e| e.to_string())?;
    if first == 5 {
        handle_socks5(client).await
    } else {
        handle_http(client, first, port).await
    }
}

async fn handle_socks5(mut client: TcpStream) -> Result<(), String> {
    // greeting: ver nmethods methods...
    let nmethods = client.read_u8().await.map_err(|e| e.to_string())? as usize;
    let mut methods = vec![0u8; nmethods];
    client.read_exact(&mut methods).await.map_err(|e| e.to_string())?;
    if !methods.contains(&0) {
        let _ = client.write_all(&[5, 0xff]).await;
        return Err("socks5: только no-auth".into());
    }
    client.write_all(&[5, 0]).await.map_err(|e| e.to_string())?;

    // request: ver cmd rsv atyp addr port; читаем все 4 байта заголовка,
    // раньше atyp брался из rsv и любой домен отваливался как «неизвестный тип адреса»
    let mut head = [0u8; 4];
    client.read_exact(&mut head).await.map_err(|e| e.to_string())?;
    let (cmd, atyp) = (head[1], head[3]);
    if cmd != 1 {
        let _ = client.write_all(&[5, 7, 0, 1, 0, 0, 0, 0, 0, 0]).await;
        return Err("socks5: только connect".into());
    }
    let host = match atyp {
        1 => {
            let mut buf = [0u8; 4];
            client.read_exact(&mut buf).await.map_err(|e| e.to_string())?;
            std::net::Ipv4Addr::from(buf).to_string()
        }
        3 => {
            let len = client.read_u8().await.map_err(|e| e.to_string())? as usize;
            let mut buf = vec![0u8; len];
            client.read_exact(&mut buf).await.map_err(|e| e.to_string())?;
            String::from_utf8_lossy(&buf).to_string()
        }
        4 => {
            let mut buf = [0u8; 16];
            client.read_exact(&mut buf).await.map_err(|e| e.to_string())?;
            std::net::Ipv6Addr::from(buf).to_string()
        }
        _ => {
            let _ = client.write_all(&[5, 8, 0, 1, 0, 0, 0, 0, 0, 0]).await;
            return Err("socks5: неизвестный тип адреса".into());
        }
    };
    let port = client.read_u16().await.map_err(|e| e.to_string())?;

    match route::connect(&host, port).await {
        Ok(mut upstream) => {
            let peer = upstream.peer_addr().map(|a| a.to_string()).unwrap_or_default();
            let strategy = upstream.strategy().title();
            client
                .write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0])
                .await
                .map_err(|e| e.to_string())?;
            let result = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
            match result {
                Ok((up, down)) => {
                    TOTAL_UP.fetch_add(up, Ordering::Relaxed);
                    TOTAL_DOWN.fetch_add(down, Ordering::Relaxed);
                    log::debug!("[bypass] relay {host}:{port} -> {peer} ({strategy}) up={up} down={down}");
                    Ok(())
                }
                Err(e) => {
                    log::debug!("[bypass] relay {host}:{port} -> {peer} ({strategy}) оборвался: {e}");
                    Err(e.to_string())
                }
            }
        }
        Err(e) => {
            let _ = client.write_all(&[5, 4, 0, 1, 0, 0, 0, 0, 0, 0]).await;
            Err(e)
        }
    }
}

fn pac(port: u16) -> String {
    format!(
        "function FindProxyForURL(url, host) {{\n  host = host.toLowerCase();\n  if (dnsDomainIs(host, '.soundcloud.com') || host === 'soundcloud.com' || dnsDomainIs(host, '.sndcdn.com') || host === 'sndcdn.com' || dnsDomainIs(host, '.soundcloud.cloud')) {{\n    return 'PROXY 127.0.0.1:{port}';\n  }}\n  return 'DIRECT';\n}}\n"
    )
}

async fn handle_http(mut client: TcpStream, first: u8, port: u16) -> Result<(), String> {
    let mut buf = vec![first];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        if buf.len() > 8192 {
            return Err("http: слишком большие заголовки".into());
        }
        let byte = client.read_u8().await.map_err(|e| e.to_string())?;
        buf.push(byte);
    }
    let text = String::from_utf8_lossy(&buf);
    let first_line = text.lines().next().unwrap_or("").to_string();
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");

    // браузерный вход: pac отдаём, чтобы обычный firefox/chrome ходил через наш мост
    if method == "GET" && target == "/proxy.pac" {
        let body = pac(port);
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/x-ns-proxy-autoconfig\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        client.write_all(response.as_bytes()).await.map_err(|e| e.to_string())?;
        let _ = client.shutdown().await;
        return Ok(());
    }

    if method != "CONNECT" {
        let _ = client
            .write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return Err(format!("http: метод {} не поддержан", method));
    }
    let (host_raw, port_raw) = target.rsplit_once(':').ok_or("http: нет порта в цели")?;
    let host = host_raw.trim_start_matches('[').trim_end_matches(']');
    let target_port: u16 = port_raw.parse().map_err(|_| "http: плохой порт")?;

    match route::connect(host, target_port).await {
        Ok(mut upstream) => {
            client
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await
                .map_err(|e| e.to_string())?;
            tokio::io::copy_bidirectional(&mut client, &mut upstream)
                .await
                .map_err(|e| e.to_string())?;
            Ok(())
        }
        Err(e) => {
            let _ = client
                .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            Err(e)
        }
    }
}
