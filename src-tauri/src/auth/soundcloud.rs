// вход в soundcloud: webview с cookie oauth_token, зашифрованная сессия на диске,
// тихое восстановление токена из cookie-банки webview

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::api::core::http::http;
use crate::api::soundcloud::client;

use super::{AuthStatus, AuthUser};

const WINDOW_LABEL: &str = "auth";
const SIGNIN_URL: &str = "https://soundcloud.com/signin";
const COOKIE_NAME: &str = "oauth_token";
const SESSION_FILE: &str = "auth_session.bin";
// старый файл с открытым токеном: читаем один раз и перезаписываем зашифрованным
const LEGACY_SESSION_FILE: &str = "auth_session.json";
const POLL_MS: u64 = 800;
const LOGIN_TIMEOUT_SECS: u64 = 300;

static HOOKS: OnceLock<()> = OnceLock::new();
// тихое восстановление запускает только один запрос одновременно
static REVIVE_RUNNING: AtomicBool = AtomicBool::new(false);
static REVIVE_LAST: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
// пачка 401 после неудачного восстановления не должна открывать скрытое окно заново
const REVIVE_MIN_INTERVAL: Duration = Duration::from_secs(60);

// снимает признак запуска при любом выходе из revive_session
struct ReviveGuard;
impl Drop for ReviveGuard {
    fn drop(&mut self) {
        REVIVE_RUNNING.store(false, Ordering::Release);
    }
}

fn revive_debounced() -> bool {
    let lock = REVIVE_LAST.get_or_init(|| Mutex::new(None));
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_some_and(|at| at.elapsed() < REVIVE_MIN_INTERVAL) {
        return false;
    }
    *guard = Some(Instant::now());
    true
}

#[derive(Default)]
struct Inner {
    token: Option<String>,
    client_id: Option<String>,
    user: Option<AuthUser>,
}

#[derive(Serialize, Deserialize, Default)]
struct Session {
    token: Option<String>,
    #[serde(default)]
    client_id: Option<String>,
    #[serde(default)]
    fetched_at: u64,
    // профиль переживает смерть токена: по id работают публичные списки
    #[serde(default)]
    user: Option<AuthUser>,
}

#[derive(Default)]
struct LoadedSession {
    session: Session,
    // сессия пришла из старого открытого файла и требует перезаписи
    migrated: bool,
}

impl From<Session> for LoadedSession {
    fn from(session: Session) -> Self {
        Self {
            session,
            migrated: false,
        }
    }
}

pub struct ScAuth {
    inner: Mutex<Inner>,
    path: PathBuf,
    // когда последний раз дергали /me, чтобы кнопка и фокус не спамили sc
    checked_at: Mutex<Option<Instant>>,
}

impl ScAuth {
    // токен с диска поднимаем на старте, профиль дотянем запросом в фоне
    pub fn init(app_data_dir: &Path) -> Arc<Self> {
        std::fs::create_dir_all(app_data_dir).ok();
        let path = app_data_dir.join(SESSION_FILE);
        let legacy = app_data_dir.join(LEGACY_SESSION_FILE);
        let LoadedSession { session, migrated } = read_session(&path, &legacy);

        if let Some(token) = &session.token {
            client::set_auth(Some(token.clone()), session.client_id.clone());
        }

        let state = Arc::new(Self {
            inner: Mutex::new(Inner {
                token: session.token.clone(),
                client_id: session.client_id.clone(),
                user: session.user.clone(),
            }),
            path,
            checked_at: Mutex::new(None),
        });

        // старый открытый файл сразу переписываем зашифрованным и удаляем
        if migrated {
            state.write_session(session);
            let _ = std::fs::remove_file(&legacy);
        }

        state
    }

    fn mark_checked(&self) {
        let mut guard = self.checked_at.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(Instant::now());
    }

    // false, если проверяли недавно: кнопка раз в 30 секунд, фокус раз в 10 минут
    pub fn check_due(&self, min: Duration) -> bool {
        let mut guard = self.checked_at.lock().unwrap_or_else(|e| e.into_inner());
        let due = guard.map_or(true, |at| at.elapsed() >= min);
        if due {
            *guard = Some(Instant::now());
        }
        due
    }

    pub fn status(&self) -> AuthStatus {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        AuthStatus {
            source: "soundcloud".into(),
            logged_in: inner.token.is_some(),
            user: inner.user.clone(),
            client_id: inner.client_id.clone(),
            session_alive: client::auth_alive(),
        }
    }

    // id нужен для эндпоинтов вида /users/{id}/..., если /me не поддерживается
    pub fn user_id(&self) -> Option<u64> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.user.as_ref().map(|user| user.id).filter(|id| *id > 0)
    }

    fn token(&self) -> Option<String> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.token.clone()
    }

    fn write_session(&self, session: Session) {
        let _ = std::fs::create_dir_all(self.path.parent().unwrap_or(Path::new(".")));
        match serde_json::to_vec(&session) {
            Ok(raw) => {
                // на диск уходит только зашифрованный вид: dpapi привязан к пользователю
                let Some(sealed) = crate::secret::protect(&raw) else {
                    log::warn!("[auth] сессию не зашифровать, на диск не пишем");
                    return;
                };
                let temp = self.path.with_extension("bin.tmp");
                if std::fs::write(&temp, sealed).is_ok() {
                    if std::fs::rename(&temp, &self.path).is_err() {
                        // на windows rename поверх существующего файла не работает
                        let _ = std::fs::remove_file(&self.path);
                        if std::fs::rename(&temp, &self.path).is_err() {
                            let _ = std::fs::remove_file(&temp);
                        }
                    }
                }
            }
            Err(err) => log::warn!("[auth] сессию не записать: {err}"),
        }
    }

    fn persist(
        &self,
        token: Option<String>,
        client_id: Option<String>,
        user: Option<AuthUser>,
    ) {
        let fetched_at = if token.is_some() {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0)
        } else {
            0
        };
        self.write_session(Session {
            token,
            client_id,
            fetched_at,
            user,
        });
    }

    // токен из cookie проверяем на /me: чужой или мусорный не сохраняем
    pub async fn complete_login(&self, token: &str) -> Result<AuthUser, String> {
        let user = fetch_me(token).await?;
        // id берем с той же страницы, что выдала токен, иначе пара может не сойтись
        let client_id = client::public_client_id(true).await;
        if client_id.is_none() {
            log::info!("[auth] client id со страницы не достал, останется встроенный");
        }
        client::set_auth(Some(token.to_string()), client_id.clone());
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.token = Some(token.to_string());
            inner.client_id = client_id.clone();
            inner.user = Some(user.clone());
        }
        self.persist(Some(token.to_string()), client_id, Some(user.clone()));
        self.mark_checked();
        Ok(user)
    }

    // рабочий публичный id сохраняем как парный, чтобы не ловить 401 на каждый запрос
    pub fn adopt_client_id(&self, id: &str) {
        let (token, user) = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let Some(token) = inner.token.clone() else {
                return;
            };
            if inner.client_id.as_deref() == Some(id) {
                return;
            }
            inner.client_id = Some(id.to_string());
            (token, inner.user.clone())
        };
        self.persist(Some(token), Some(id.to_string()), user);
    }

    pub async fn refresh_user(&self) {
        let Some(token) = self.token() else {
            return;
        };
        self.mark_checked();

        let mut last = String::new();
        for attempt in 0..2 {
            match fetch_me(&token).await {
                Ok(user) => {
                    let client_id = {
                        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                        inner.user = Some(user.clone());
                        inner.client_id.clone()
                    };
                    self.persist(Some(token.clone()), client_id, Some(user));
                    return;
                }
                Err(err) => {
                    last = err;
                    // сеть, 429 и 5xx не повод глушить auth: пауза и один повтор
                    let transient =
                        !last.starts_with("HTTP 401") && !last.starts_with("HTTP 403");
                    if attempt == 0 && transient {
                        tokio::time::sleep(Duration::from_millis(700)).await;
                        continue;
                    }
                    break;
                }
            }
        }

        if last.starts_with("HTTP 401") {
            // 401 проверяем со свежим публичным id: вдруг протух парный ключ
            match client::public_client_id(true).await {
                Some(fresh) => {
                    client::set_auth(Some(token.clone()), Some(fresh.clone()));
                    match fetch_me(&token).await {
                        Ok(user) => {
                            {
                                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                                inner.client_id = Some(fresh.clone());
                                inner.user = Some(user.clone());
                            }
                            self.persist(Some(token), Some(fresh), Some(user));
                        }
                        Err(err) if err.starts_with("HTTP 401") => {
                            // токен не приняли даже со свежим id: сессию не чистим,
                            // просто работаем без oauth до следующего запуска
                            client::mark_auth_dead();
                            log::info!("[auth] токен не приняли, работаем без аккаунта");
                        }
                        Err(err) => log::warn!("[auth] проверка сессии не удалась: {err}"),
                    }
                }
                None => log::warn!("[auth] свежий client id не достал, сессию оставляю"),
            }
        } else if last.starts_with("HTTP 403") {
            log::warn!("[auth] 403 на проверке, сессию не трогаю");
        } else {
            log::warn!("[auth] проверить сессию не вышло: {last}, сессию оставляю");
        }
    }

    pub fn logout(&self) {
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.token = None;
            inner.client_id = None;
            inner.user = None;
        }
        client::set_auth(None, None);
        self.persist(None, None, None);
    }
}

// хуки ставим один раз: client сообщает о мертвом токене и о новом рабочем id
pub fn install_hooks(app: &tauri::AppHandle) {
    if HOOKS.set(()).is_err() {
        return;
    }
    let handle = app.clone();
    client::set_auth_dead_hook(Box::new(move || {
        let _ = handle.emit("auth:changed", true);
        // runtime-401: пробуем один раз забрать свежий cookie, не блокируя запрос
        let Some(registry) = handle.try_state::<Arc<super::AuthRegistry>>() else {
            return;
        };
        let auth = registry.soundcloud.clone();
        let window = handle.clone();
        tauri::async_runtime::spawn(async move {
            revive_session(&window, auth).await;
        });
    }));
    let handle = app.clone();
    client::set_paired_hook(Box::new(move |id: &str| {
        if let Some(registry) = handle.try_state::<Arc<super::AuthRegistry>>() {
            registry.soundcloud.adopt_client_id(id);
        }
    }));
}

// читает зашифрованную сессию, а если ее нет: старый открытый json.
// migrated значит файл подняли из старого вида и его нужно переписать
fn read_session(path: &Path, legacy: &Path) -> LoadedSession {
    if let Ok(sealed) = std::fs::read(path) {
        if let Some(raw) = crate::secret::unprotect(&sealed) {
            if let Ok(session) = serde_json::from_slice::<Session>(&raw) {
                return LoadedSession::from(session);
            }
        }
        // файл есть, но не расшифровался: чужая машина или другой пользователь
        log::warn!("[auth] зашифрованную сессию не прочесть, вход потребуется заново");
        return LoadedSession::default();
    }

    let Ok(raw) = std::fs::read_to_string(legacy) else {
        return LoadedSession::default();
    };
    let Ok(session) = serde_json::from_str::<Session>(&raw) else {
        return LoadedSession::default();
    };
    log::info!("[auth] сессия переносится в зашифрованный вид");
    LoadedSession {
        session,
        migrated: true,
    }
}

async fn fetch_me(token: &str) -> Result<AuthUser, String> {
    let resp = http()
        .get(format!("{}/me", crate::api::soundcloud::BASE_URL))
        .header("Accept", "application/json")
        .header("Authorization", format!("OAuth {token}"))
        .send()
        .await
        .map_err(|e| format!("сеть: {e}"))?;

    let status = resp.status().as_u16();
    if status != 200 {
        return Err(format!("HTTP {status}"));
    }

    let value: serde_json::Value = resp.json().await.map_err(|e| format!("json: {e}"))?;
    Ok(AuthUser {
        id: value["id"].as_u64().unwrap_or(0),
        username: value["username"].as_str().unwrap_or_default().to_string(),
        permalink: value["permalink"].as_str().unwrap_or_default().to_string(),
        avatar_url: value["avatar_url"].as_str().map(String::from),
    })
}

pub fn login_start(app: &tauri::AppHandle, auth: Arc<ScAuth>) {
    // окно уже открыто: просто поднимаем его
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let _ = window.set_focus();
        return;
    }
    // ручной вход важнее тихой попытки: скрытое окно закрываем
    if let Some(window) = app.get_webview_window(REVIVE_LABEL) {
        let _ = window.close();
    }

    let url: tauri::Url = match SIGNIN_URL.parse() {
        Ok(url) => url,
        Err(err) => {
            log::warn!("[auth] url входа: {err}");
            return;
        }
    };
    let window = match WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::External(url))
        .title("вход в soundcloud")
        .inner_size(520.0, 760.0)
        .center()
        .build()
    {
        Ok(window) => window,
        Err(err) => {
            log::warn!("[auth] окно входа: {err}");
            return;
        }
    };
    let _ = window.set_focus();

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let started = Instant::now();
        let mut dumped = false;
        loop {
            if started.elapsed().as_secs() > LOGIN_TIMEOUT_SECS {
                break;
            }
            tokio::time::sleep(Duration::from_millis(POLL_MS)).await;

            // окно закрыли вручную
            let Some(window) = handle.get_webview_window(WINDOW_LABEL) else {
                return;
            };

            // диагностика: что вообще лежит в cookie, имена без значений
            if !dumped && started.elapsed().as_secs() >= 6 {
                dumped = true;
                let url = window.url().map(|u| u.to_string()).unwrap_or_default();
                let names = window
                    .cookies()
                    .map(|cookies| {
                        cookies
                            .iter()
                            .map(|cookie| cookie.name().to_string())
                            .collect::<Vec<_>>()
                            .join(", ")
                    })
                    .unwrap_or_else(|err| format!("ошибка чтения cookie: {err}"));
                log::info!("[auth] окно на {url}, cookie: {names}");
            }

            let token = window.cookies().ok().and_then(|cookies| {
                cookies
                    .into_iter()
                    .find(|cookie| cookie.name() == COOKIE_NAME)
                    .map(|cookie| cookie.value().to_string())
            });
            let Some(token) = token.filter(|value| !value.is_empty()) else {
                continue;
            };

            match auth.complete_login(&token).await {
                Ok(user) => {
                    let _ = window.close();
                    log::info!("[auth] вошли как {}", user.username);
                    let _ = handle.emit("auth:changed", true);
                    return;
                }
                Err(err) => {
                    // окно оставляем открытым: пользователь может зайти другим аккаунтом
                    log::info!("[auth] токен не подошел: {err}");
                }
            }
        }

        if let Some(window) = handle.get_webview_window(WINDOW_LABEL) {
            let _ = window.close();
        }
        let _ = handle.emit("auth:changed", false);
    });
}

pub async fn clear_login_cookie(app: &tauri::AppHandle) {
    let Ok(url) = "https://soundcloud.com".parse::<tauri::Url>() else {
        return;
    };
    let window = WebviewWindowBuilder::new(app, "auth-clear", WebviewUrl::External(url.clone()))
        .visible(false)
        .skip_taskbar(true)
        .build();
    let Ok(window) = window else {
        return;
    };
    if let Ok(cookies) = window.cookies_for_url(url) {
        for cookie in cookies {
            if cookie.name() == COOKIE_NAME {
                let _ = window.delete_cookie(cookie);
            }
        }
    }
    let _ = window.close();
}

// профиль подтягиваем после старта, чтобы не держать запуск на сети
pub fn spawn_profile_refresh(app: &tauri::AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(registry) = handle.try_state::<Arc<super::AuthRegistry>>() else {
            return;
        };
        registry.soundcloud.refresh_user().await;
        let _ = handle.emit("auth:changed", true);
        // токен не приняли: пробуем тихо забрать свежий из cookie
        revive_session(&handle, registry.soundcloud.clone()).await;
    });
}

const REVIVE_LABEL: &str = "auth-revive";
const REVIVE_URL: &str = "https://soundcloud.com/";
const REVIVE_TIMEOUT: Duration = Duration::from_secs(12);

// токен умер, но cookie-банка webview могла остаться: загрузка главной
// заставляет soundcloud обновить oauth_token, забираем его без окна на экране.
// single-flight: параллельные 401 ждут одну попытку, debounce не чаще раза в минуту
async fn revive_session(app: &tauri::AppHandle, auth: Arc<ScAuth>) {
    if client::auth_alive() {
        return;
    }
    // пользователь уже открыл вход: не мешаем
    if app.get_webview_window(WINDOW_LABEL).is_some() {
        return;
    }
    let Some(old) = auth.token() else {
        return;
    };
    if REVIVE_RUNNING.swap(true, Ordering::AcqRel) {
        return;
    }
    let _guard = ReviveGuard;
    if !revive_debounced() {
        return;
    }
    let Ok(url) = REVIVE_URL.parse::<tauri::Url>() else {
        return;
    };
    let generation = client::auth_generation();
    if let Some(window) = app.get_webview_window(REVIVE_LABEL) {
        let _ = window.close();
    }
    let window = match WebviewWindowBuilder::new(app, REVIVE_LABEL, WebviewUrl::External(url))
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .build()
    {
        Ok(window) => window,
        Err(err) => {
            log::warn!("[auth] тихое окно не открылось: {err}");
            return;
        }
    };

    let started = Instant::now();
    let mut fresh: Option<String> = None;
    while started.elapsed() < REVIVE_TIMEOUT {
        tokio::time::sleep(Duration::from_millis(500)).await;
        // ручной вход перехватил управление: не затираем его старым cookie
        if app.get_webview_window(WINDOW_LABEL).is_some() {
            break;
        }
        let Ok(cookies) = window.cookies() else {
            continue;
        };
        if let Some(cookie) = cookies.iter().find(|cookie| cookie.name() == COOKIE_NAME) {
            let value = cookie.value().to_string();
            if !value.is_empty() && value != old {
                fresh = Some(value);
                break;
            }
        }
    }
    let _ = window.close();

    // за время ожидания мог войти пользователь или сессию уже обновили
    if app.get_webview_window(WINDOW_LABEL).is_some()
        || client::auth_generation() != generation
        || client::auth_alive()
    {
        return;
    }
    let Some(token) = fresh else {
        log::info!("[auth] тихо восстановить не вышло, нужен ручной вход");
        return;
    };
    match auth.complete_login(&token).await {
        Ok(user) => {
            log::info!("[auth] сессия восстановлена как {}", user.username);
            let _ = app.emit("auth:changed", true);
        }
        Err(err) => log::warn!("[auth] новый токен не подошел: {err}"),
    }
}

// возврат фокуса в окно: тихо проверяем сессию, но не чаще раза в 10 минут
pub fn check_in_background(app: &tauri::AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(registry) = handle.try_state::<Arc<super::AuthRegistry>>() else {
            return;
        };
        let auth = registry.soundcloud.clone();
        if auth.token().is_none() || !client::auth_alive() {
            return;
        }
        if !auth.check_due(Duration::from_secs(600)) {
            return;
        }
        auth.refresh_user().await;
        let _ = handle.emit("auth:changed", true);
    });
}
