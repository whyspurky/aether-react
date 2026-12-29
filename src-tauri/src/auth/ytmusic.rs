// вход в youtube music: google не пускает логин в чужой webview, поэтому
// основной путь это cookie из окна входа или вставка cookies.txt, плюс проверка
// через account_menu. cookie хранятся зашифрованными, как и сессия soundcloud

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::api::core::error::ApiError;
use crate::api::ytmusic::client::post_web;
use crate::api::ytmusic::models::{collect, text};

use super::{AuthStatus, AuthUser};

const WINDOW_LABEL: &str = "auth-ytmusic";
// тот же вход, что у кнопки sign in на music.youtube.com: с хопом через
// www.youtube.com/signin, иначе google отдает неполную сессию
const LOGIN_URL: &str = "https://accounts.google.com/ServiceLogin?ltmpl=music&service=youtube&passive=true&continue=https%3A%2F%2Fwww.youtube.com%2Fsignin%3Faction_handle_signin%3Dtrue%26next%3Dhttps%253A%252F%252Fmusic.youtube.com%252F";
const COOKIE_DOMAIN: &str = "youtube.com";
const SESSION_FILE: &str = "auth_ytmusic.bin";
const POLL_MS: u64 = 500;
const LOGIN_TIMEOUT_SECS: u64 = 300;
// как часто продлеваем cookie сессии, темп открытой вкладки youtube
const ROTATION: Duration = Duration::from_secs(20 * 60);

#[derive(Default, Serialize, Deserialize)]
struct Session {
    cookies: Option<String>,
    user: Option<AuthUser>,
}

#[derive(Default)]
struct Inner {
    cookies: Option<String>,
    user: Option<AuthUser>,
    alive: bool,
}

pub struct YtAuth {
    inner: Mutex<Inner>,
    path: PathBuf,
}

impl YtAuth {
    pub fn init(app_data_dir: &Path) -> Arc<Self> {
        std::fs::create_dir_all(app_data_dir).ok();
        let path = app_data_dir.join(SESSION_FILE);
        let session = read_session(&path).unwrap_or_default();
        if let Some(cookies) = &session.cookies {
            if let Err(err) = crate::api::ytmusic::auth::set_cookies(Some(cookies.clone())) {
                log::warn!("[auth] yt cookie с диска не подошли: {err}");
            }
        }
        Arc::new(Self {
            inner: Mutex::new(Inner {
                cookies: session.cookies,
                user: session.user,
                alive: true,
            }),
            path,
        })
    }

    // пока сессией пользуются, google продлевает ее сам: раз в ROTATION просим
    // свежие cookie и складываем их в файл, иначе вход тихо протухает
    pub fn spawn_rotation(self: &Arc<Self>) {
        let auth = self.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(ROTATION).await;
                if !auth.has_session() {
                    continue;
                }
                match crate::api::ytmusic::auth::rotate().await {
                    Ok(true) => {
                        let header = crate::api::ytmusic::auth::cookie_header();
                        if let Some(header) = header {
                            let mut inner = auth.inner.lock().unwrap_or_else(|e| e.into_inner());
                            inner.cookies = Some(header);
                            drop(inner);
                            auth.persist();
                            log::debug!("[auth] yt cookie продлены");
                        }
                    }
                    Ok(false) => {}
                    Err(err) => log::debug!("[auth] yt cookie не продлились: {err}"),
                }
            }
        });
    }

    pub fn status(&self) -> AuthStatus {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        AuthStatus {
            source: "ytmusic".into(),
            logged_in: inner.cookies.is_some(),
            user: inner.user.clone(),
            client_id: None,
            session_alive: inner.alive,
        }
    }

    pub fn has_session(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .cookies
            .is_some()
    }

    // cookies.txt или строка name=value; проверяем живым запросом к аккаунту
    pub async fn import(&self, raw: &str) -> Result<AuthUser, String> {
        let previous = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.cookies.clone()
        };
        crate::api::ytmusic::auth::set_cookies(Some(raw.to_string()))?;
        let user = match fetch_account().await {
            Ok(user) => user,
            Err(err) => {
                // не оставляем в памяти cookie, которые youtube не принял
                let _ = crate::api::ytmusic::auth::set_cookies(previous);
                return Err(match err {
                    ApiError::Unauthorized | ApiError::Forbidden => {
                        "cookie не подошли: youtube не принял сессию".to_string()
                    }
                    other => other.to_string(),
                });
            }
        };
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.cookies = Some(raw.to_string());
            inner.user = Some(user.clone());
            inner.alive = true;
        }
        self.persist();
        Ok(user)
    }

    pub async fn check(&self) -> Result<(), String> {
        if !self.has_session() {
            return Ok(());
        }
        match fetch_account().await {
            Ok(user) => {
                {
                    let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    inner.user = Some(user);
                    inner.alive = true;
                }
                self.persist();
                Ok(())
            }
            Err(err @ (ApiError::Unauthorized | ApiError::Forbidden)) => {
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                inner.alive = false;
                Err(err.to_string())
            }
            Err(err) => Err(err.to_string()),
        }
    }

    pub fn logout(&self) {
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.cookies = None;
            inner.user = None;
            inner.alive = true;
        }
        let _ = crate::api::ytmusic::auth::set_cookies(None);
        let _ = std::fs::remove_file(&self.path);
    }

    fn persist(&self) {
        let session = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            Session {
                cookies: inner.cookies.clone(),
                user: inner.user.clone(),
            }
        };
        let Ok(raw) = serde_json::to_vec(&session) else {
            return;
        };
        let Some(sealed) = crate::secret::protect(&raw) else {
            log::warn!("[auth] yt сессию не зашифровать");
            return;
        };
        let _ = std::fs::create_dir_all(self.path.parent().unwrap_or(Path::new(".")));
        let temp = self.path.with_extension("bin.tmp");
        if std::fs::write(&temp, sealed).is_ok() {
            if std::fs::rename(&temp, &self.path).is_err() {
                let _ = std::fs::remove_file(&self.path);
                if std::fs::rename(&temp, &self.path).is_err() {
                    let _ = std::fs::remove_file(&temp);
                }
            }
        }
    }
}

fn read_session(path: &Path) -> Option<Session> {
    let sealed = std::fs::read(path).ok()?;
    let raw = crate::secret::unprotect(&sealed)?;
    serde_json::from_slice::<Session>(&raw).ok()
}

async fn fetch_account() -> Result<AuthUser, ApiError> {
    let value = post_web("account/account_menu", serde_json::json!({})).await?;
    let mut headers = Vec::new();
    collect(&value, "activeAccountHeaderRenderer", &mut headers);
    let mut name = headers
        .first()
        .and_then(|header| header.get("accountName"))
        .map(|value| text(value))
        .unwrap_or_default();
    let mut email = headers
        .first()
        .and_then(|header| header.get("email"))
        .map(|value| text(value))
        .unwrap_or_default();

    // switcher-ответ кладет аккаунт в accountItem, а не в header
    if name.is_empty() && email.is_empty() {
        let mut items = Vec::new();
        collect(&value, "accountItemRenderer", &mut items);
        if items.is_empty() {
            collect(&value, "accountItem", &mut items);
        }
        if let Some(item) = items.first() {
            name = item
                .get("accountName")
                .map(|value| text(value))
                .unwrap_or_default();
            email = item
                .get("email")
                .map(|value| text(value))
                .unwrap_or_default();
        }
    }

    if name.is_empty() && email.is_empty() {
        log::debug!(
            "[auth] account_menu без аккаунта, ключи: {:?}",
            value
                .as_object()
                .map(|object| object.keys().collect::<Vec<_>>())
        );
        return Err(ApiError::Unauthorized);
    }

    Ok(AuthUser {
        id: 0,
        username: if name.is_empty() {
            "youtube music".into()
        } else {
            name
        },
        permalink: email,
        avatar_url: None,
    })
}

fn domain_matches(stored: &str, domain: &str) -> bool {
    let stored = stored.trim_start_matches('.');
    stored == domain || stored.ends_with(&format!(".{domain}"))
}

// браузер шлет только cookie своего домена, окно может держать еще google.com
fn youtube_header(cookies: &[tauri::webview::Cookie<'_>]) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut pairs = Vec::new();
    for cookie in cookies {
        let domain = cookie.domain().unwrap_or_default();
        if !domain_matches(domain, COOKIE_DOMAIN) {
            continue;
        }
        let value = cookie.value().trim();
        if value.is_empty() || !seen.insert(cookie.name().to_string()) {
            continue;
        }
        pairs.push(format!("{}={}", cookie.name(), value));
    }
    pairs.join("; ")
}

fn proven(header: &str) -> bool {
    header.split(';').filter_map(|pair| pair.trim().split_once('=')).any(
        |(name, value)| {
            !value.trim().is_empty() && matches!(name, "SAPISID" | "__Secure-3PAPISID")
        },
    )
}

fn has_session(header: &str) -> bool {
    header
        .split(';')
        .filter_map(|pair| pair.trim().split_once('='))
        .any(|(name, _)| {
            matches!(
                name,
                "SID" | "__Secure-1PSID" | "__Secure-3PSID" | "LOGIN_INFO"
            )
        })
}

// окно входа: google может показать "браузер небезопасен", тогда пользователь
// вставляет cookies вручную из настроек
pub fn login_start(app: &tauri::AppHandle, auth: Arc<YtAuth>) {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let _ = window.set_focus();
        return;
    }
    let Ok(url) = LOGIN_URL.parse::<tauri::Url>() else {
        return;
    };
    let window = match WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::External(url))
        .title("вход в youtube music")
        .inner_size(520.0, 760.0)
        .center()
        // одноразовый профиль: иначе в окне остаются чужие/просроченные cookie
        // и вход пытается использовать их вместо новой сессии
        .incognito(true)
        .build()
    {
        Ok(window) => window,
        Err(err) => {
            log::warn!("[auth] окно yt входа не открылось: {err}");
            return;
        }
    };
    let _ = window.set_focus();

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let started = Instant::now();
        let mut retried = false;
        let mut last_raw = String::new();
        let mut last_try = Instant::now();
        loop {
            if started.elapsed().as_secs() > LOGIN_TIMEOUT_SECS {
                break;
            }
            tokio::time::sleep(Duration::from_millis(POLL_MS)).await;

            let Some(window) = handle.get_webview_window(WINDOW_LABEL) else {
                return;
            };
            let Ok(cookies) = window.cookies() else {
                continue;
            };
            let raw = youtube_header(&cookies);
            if !proven(&raw) || !has_session(&raw) {
                continue;
            }
            // один и тот же набор не долбим чаще раза в 5 секунд
            if raw == last_raw && last_try.elapsed() < Duration::from_secs(5) {
                continue;
            }
            last_raw = raw.clone();
            last_try = Instant::now();
            match auth.import(&raw).await {
                Ok(user) => {
                    let _ = window.close();
                    log::info!("[auth] youtube music вошли как {}", user.username);
                    // сессия сменилась: старые кулдауны и битые url к ней не относятся
                    crate::api::ytmusic::player::reset_state();
                    crate::api::ytmusic::ytdlp::reset_state();
                    let _ = handle.emit("auth:changed", true);
                    return;
                }
                Err(err) => {
                    log::info!("[auth] yt cookie не подошли: {err}");
                    // страница уже на youtube, но сессии нет: один раз повторяем
                    // вход, как это делает кнопка sign in после пропущенного хопа
                    if !retried {
                        if let Ok(url) = window.url() {
                            if url
                                .host_str()
                                .is_some_and(|host| domain_matches(host, COOKIE_DOMAIN))
                            {
                                retried = true;
                                if let Ok(login) = LOGIN_URL.parse::<tauri::Url>() {
                                    log::info!(
                                        "[auth] yt окно на youtube без сессии, перезагружаю вход"
                                    );
                                    let _ = window.navigate(login);
                                }
                            }
                        }
                    }
                }
            }
        }

        if let Some(window) = handle.get_webview_window(WINDOW_LABEL) {
            let _ = window.close();
        }
        let _ = handle.emit("auth:changed", false);
    });
}
