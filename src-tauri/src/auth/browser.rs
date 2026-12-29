// вход в soundcloud через отдельный chromium-профиль с pac от встроенного моста:
// браузер реально ходит через наш обход, cookie забираем по loopback cdp

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const SIGNIN_URL: &str = "https://soundcloud.com/signin";
const LOGIN_TTL: Duration = Duration::from_secs(300);

struct Session {
    child: Child,
    profile: PathBuf,
    cdp_port: u16,
    started: Instant,
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);

#[derive(Serialize)]
pub struct BrowserLoginStart {
    pub browser: String,
    pub cdp_port: u16,
}

#[derive(Serialize)]
pub struct BrowserLoginPoll {
    pub status: &'static str,
    pub username: Option<String>,
    pub detail: String,
}

fn browser_candidates() -> Vec<(&'static str, PathBuf)> {
    let mut out: Vec<(&'static str, PathBuf)> = Vec::new();
    let pf = std::env::var_os("ProgramFiles").map(PathBuf::from);
    let pf86 = std::env::var_os("ProgramFiles(x86)").map(PathBuf::from);
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    if let Some(base) = &pf86 {
        out.push(("edge", base.join("Microsoft/Edge/Application/msedge.exe")));
    }
    if let Some(base) = &pf {
        out.push(("edge", base.join("Microsoft/Edge/Application/msedge.exe")));
        out.push(("chrome", base.join("Google/Chrome/Application/chrome.exe")));
    }
    if let Some(base) = &pf86 {
        out.push(("chrome", base.join("Google/Chrome/Application/chrome.exe")));
    }
    if let Some(base) = &local {
        out.push(("chrome", base.join("Google/Chrome/Application/chrome.exe")));
    }
    out
}

fn free_port() -> Result<u16, String> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("browser login: свободный порт: {e}"))?;
    listener
        .local_addr()
        .map(|a| a.port())
        .map_err(|e| format!("browser login: порт: {e}"))
}

fn build_pac_url() -> Result<String, String> {
    let port = crate::bypass::port().ok_or_else(|| "вход через браузер работает в режиме встроенного обхода: включи его и повтори".to_string())?;
    Ok(format!("http://127.0.0.1:{port}/proxy.pac"))
}

fn cleanup() {
    if let Ok(mut guard) = SESSION.lock() {
        if let Some(mut session) = guard.take() {
            let _ = session.child.kill();
            let _ = session.child.wait();
            let _ = std::fs::remove_dir_all(&session.profile);
        }
    }
}

#[tauri::command]
pub async fn browser_login_start() -> Result<BrowserLoginStart, String> {
    let pac_url = build_pac_url()?;
    let (browser, exe) = browser_candidates()
        .into_iter()
        .find(|(_, path)| path.is_file())
        .ok_or_else(|| "браузер не найден: нужен edge или chrome".to_string())?;
    cleanup();
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let profile = std::env::temp_dir().join(format!("aether-signin-{}-{stamp}", std::process::id()));
    std::fs::create_dir_all(&profile).map_err(|e| format!("browser login: профиль: {e}"))?;
    let cdp_port = free_port()?;

    let child = Command::new(&exe)
        .arg(format!("--user-data-dir={}", profile.display()))
        .arg(format!("--proxy-pac-url={pac_url}"))
        .arg(format!("--remote-debugging-port={cdp_port}"))
        .arg("--remote-debugging-address=127.0.0.1")
        .arg("--remote-allow-origins=*")
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--disable-features=Translate")
        .arg(SIGNIN_URL)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("browser login: запуск {}: {e}", exe.display()))?;

    log::info!("[auth] вход через {} cdp={cdp_port}", exe.display());
    if let Ok(mut guard) = SESSION.lock() {
        *guard = Some(Session { child, profile, cdp_port, started: Instant::now() });
    }
    Ok(BrowserLoginStart { browser: browser.to_string(), cdp_port })
}

fn base64(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    let mut i = 0;
    while i + 2 < data.len() {
        let n = ((data[i] as u32) << 16) | ((data[i + 1] as u32) << 8) | data[i + 2] as u32;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push(TABLE[(n & 63) as usize] as char);
        i += 3;
    }
    if i < data.len() {
        let mut n = (data[i] as u32) << 16;
        let rem = data.len() - i;
        if rem == 2 {
            n |= (data[i + 1] as u32) << 8;
        }
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if rem == 2 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push('=');
    }
    out
}

async fn cdp_call(port: u16, method: &str, params: &str) -> Result<serde_json::Value, String> {
    // получаем список страниц
    let mut tcp = TcpStream::connect(("127.0.0.1", port)).await.map_err(|e| e.to_string())?;
    let req = "GET /json/list HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    tcp.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    tcp.read_to_end(&mut raw).await.map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&raw);
    let body = text.split("\r\n\r\n").nth(1).unwrap_or("");
    let list: Vec<serde_json::Value> = serde_json::from_str(body).unwrap_or_default();
    let page = list
        .iter()
        .filter(|t| t["type"] == "page")
        .find(|t| t["url"].as_str().is_some_and(|u| u.contains("soundcloud")))
        .or_else(|| list.iter().find(|t| t["type"] == "page"));
    let ws_url = page
        .and_then(|t| t["webSocketDebuggerUrl"].as_str())
        .ok_or("cdp: нет страницы soundcloud")?;
    let rest = ws_url.strip_prefix("ws://").ok_or("cdp: не ws")?;
    let (addr, path) = rest.split_once('/').ok_or("cdp: плохой ws url")?;
    let mut stream = TcpStream::connect(addr).await.map_err(|e| e.to_string())?;
    let key = base64(&[0x37, 0x55, 0x21, 0x19, 0x44, 0x66, 0xA1, 0x7B, 0x0D, 0x0C, 0x5A, 0x43, 0x11, 0x22, 0x99, 0xE8]);
    let handshake = format!(
        "GET /{path} HTTP/1.1\r\nHost: {addr}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    stream.write_all(handshake.as_bytes()).await.map_err(|e| e.to_string())?;
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        let n = stream.read(&mut byte).await.map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("cdp: обрыв рукопожатия".into());
        }
        head.push(byte[0]);
    }
    if !String::from_utf8_lossy(&head).starts_with("HTTP/1.1 101") {
        return Err("cdp: websocket отклонён".into());
    }

    let payload = format!("{{\"id\":1,\"method\":\"{method}\",\"params\":{params}}}");
    let payload = payload.as_bytes();
    let mask = [0x12u8, 0x34, 0x56, 0x78];
    let mut frame = Vec::with_capacity(payload.len() + 14);
    frame.push(0x81);
    if payload.len() < 126 {
        frame.push(0x80 | payload.len() as u8);
    } else {
        frame.push(0x80 | 126);
        frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    }
    frame.extend_from_slice(&mask);
    for (i, b) in payload.iter().enumerate() {
        frame.push(b ^ mask[i % 4]);
    }
    stream.write_all(&frame).await.map_err(|e| e.to_string())?;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let mut hdr = [0u8; 2];
        let res = tokio::time::timeout_at(deadline, stream.read_exact(&mut hdr)).await;
        let Ok(Ok(_)) = res else {
            return Err("cdp: таймаут ответа".into());
        };
        let opcode = hdr[0] & 0x0f;
        let mut len = (hdr[1] & 0x7f) as usize;
        let masked = hdr[1] & 0x80 != 0;
        if len == 126 {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext).await.map_err(|e| e.to_string())?;
            len = u16::from_be_bytes(ext) as usize;
        } else if len == 127 {
            let mut ext = [0u8; 8];
            stream.read_exact(&mut ext).await.map_err(|e| e.to_string())?;
            len = u64::from_be_bytes(ext) as usize;
        }
        let mut mask_key = [0u8; 4];
        if masked {
            stream.read_exact(&mut mask_key).await.map_err(|e| e.to_string())?;
        }
        let mut data = vec![0u8; len];
        stream.read_exact(&mut data).await.map_err(|e| e.to_string())?;
        if masked {
            for (i, b) in data.iter_mut().enumerate() {
                *b ^= mask_key[i % 4];
            }
        }
        if opcode == 0x9 {
            // ping -> pong с тем же payload
            let mut pong = vec![0x8a, 0x80 | (data.len().min(125) as u8), 0, 0, 0, 0];
            pong.extend_from_slice(&data[..data.len().min(125)]);
            let _ = stream.write_all(&pong).await;
            continue;
        }
        if opcode == 0x1 {
            if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&data) {
                if value["id"] == 1 {
                    return Ok(value);
                }
            }
        }
    }
}

async fn fetch_oauth_token(port: u16) -> Result<Option<String>, String> {
    let resp = cdp_call(port, "Storage.getCookies", "{\"urls\":[\"https://soundcloud.com/\",\"https://secure.soundcloud.com/\"]}").await?;
    let cookies = resp["result"]["cookies"].as_array().cloned().unwrap_or_default();
    for c in cookies {
        if c["name"] == "oauth_token" {
            if let Some(v) = c["value"].as_str() {
                if v.len() >= 12 {
                    return Ok(Some(v.to_string()));
                }
            }
        }
    }
    Ok(None)
}

#[tauri::command]
pub async fn browser_login_poll(app: tauri::AppHandle) -> Result<BrowserLoginPoll, String> {
    let (port, expired, exited) = {
        let mut guard = SESSION.lock().map_err(|_| "browser login: lock".to_string())?;
        let Some(session) = guard.as_mut() else {
            return Ok(BrowserLoginPoll { status: "idle", username: None, detail: "вход через браузер не запущен".into() });
        };
        let exited = session.child.try_wait().ok().flatten().is_some();
        (session.cdp_port, session.started.elapsed() > LOGIN_TTL, exited)
    };
    if expired {
        cleanup();
        return Ok(BrowserLoginPoll { status: "expired", username: None, detail: "время входа истекло".into() });
    }
    match fetch_oauth_token(port).await {
        Ok(Some(token)) => {
            let registry = super::registry(&app)?;
            match registry.soundcloud.complete_login(&token).await {
                Ok(user) => {
                    cleanup();
                    Ok(BrowserLoginPoll { status: "ok", username: Some(user.username), detail: "вход выполнен".into() })
                }
                Err(e) => {
                    cleanup();
                    Ok(BrowserLoginPoll { status: "error", username: None, detail: e })
                }
            }
        }
        Ok(None) => Ok(BrowserLoginPoll {
            status: if exited { "closed" } else { "pending" },
            username: None,
            detail: if exited { "браузер закрыт до входа".into() } else { "ждём входа в браузере".into() },
        }),
        Err(e) => Ok(BrowserLoginPoll {
            status: if exited { "closed" } else { "pending" },
            username: None,
            detail: if exited { "браузер закрыт до входа".into() } else { e },
        }),
    }
}

#[tauri::command]
pub async fn browser_login_cancel() -> Result<(), String> {
    cleanup();
    Ok(())
}

// cookie из локального firefox/zen/librewolf: cookies.sqlite читаем копией,
// чтобы не блокировать открытый браузер; oauth_token расшифровывать не нужно
fn firefox_profiles() -> Vec<PathBuf> {
    let Some(base) = dirs::config_dir() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for app in ["Mozilla/Firefox/Profiles", "Zen/Profiles", "librewolf/Profiles"] {
        let dir = base.join(app);
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path().join("cookies.sqlite");
            if path.is_file() {
                out.push(path);
            }
        }
    }
    out
}

fn firefox_token(path: &PathBuf) -> Option<String> {
    let tmp = std::env::temp_dir().join(format!("aether-ff-cookies-{}.sqlite", std::process::id()));
    std::fs::copy(path, &tmp).ok()?;
    let result = (|| -> Option<String> {
        let conn = rusqlite::Connection::open_with_flags(
            &tmp,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .ok()?;
        let mut stmt = conn
            .prepare("SELECT value FROM moz_cookies WHERE name = 'oauth_token' AND (host LIKE '%soundcloud.com%') ORDER BY lastAccessed DESC LIMIT 1")
            .ok()?;
        let value: Option<String> = stmt.query_row([], |row| row.get(0)).ok();
        value.filter(|v| v.len() >= 12)
    })();
    let _ = std::fs::remove_file(&tmp);
    result
}

#[tauri::command]
pub async fn browser_import_firefox_cookie(app: tauri::AppHandle) -> Result<BrowserLoginPoll, String> {
    let profiles = firefox_profiles();
    if profiles.is_empty() {
        return Err("профили firefox/zen/librewolf не найдены".into());
    }
    let Some(token) = profiles.iter().find_map(|p| firefox_token(p)) else {
        return Err("в профилях firefox не найден oauth_token soundcloud: войди в soundcloud в браузере".into());
    };
    let registry = super::registry(&app)?;
    match registry.soundcloud.complete_login(&token).await {
        Ok(user) => Ok(BrowserLoginPoll { status: "ok", username: Some(user.username.clone()), detail: "вход выполнен из firefox".into() }),
        Err(e) => Ok(BrowserLoginPoll { status: "error", username: None, detail: e }),
    }
}
