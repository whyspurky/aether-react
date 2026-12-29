// общий вход для всех источников: одна точка команд, а провайдеры
// (soundcloud, youtube music) живут в своих файлах и не знают друг о друге

pub mod browser;
pub mod soundcloud;
pub mod ytmusic;

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthUser {
    pub id: u64,
    pub username: String,
    pub permalink: String,
    pub avatar_url: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatus {
    pub source: String,
    pub logged_in: bool,
    pub user: Option<AuthUser>,
    // парный client_id из сессии входа, у yt music его нет
    pub client_id: Option<String>,
    // токен есть, но сервис его больше не принимает
    pub session_alive: bool,
}

pub struct AuthRegistry {
    pub soundcloud: Arc<soundcloud::ScAuth>,
    pub ytmusic: Arc<ytmusic::YtAuth>,
}

impl AuthRegistry {
    pub fn init(app_data_dir: &Path) -> Arc<Self> {
        let ytmusic = ytmusic::YtAuth::init(app_data_dir);
        // сессия youtube продлевается сама, пока по ней ходят
        ytmusic.spawn_rotation();
        Arc::new(Self {
            soundcloud: soundcloud::ScAuth::init(app_data_dir),
            ytmusic,
        })
    }
}

fn registry(app: &tauri::AppHandle) -> Result<Arc<AuthRegistry>, String> {
    app.try_state::<Arc<AuthRegistry>>()
        .map(|state| state.inner().clone())
        .ok_or_else(|| "auth не инициализирован".to_string())
}

fn source_of(source: Option<&str>) -> String {
    source
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "soundcloud".to_string())
}

#[tauri::command]
pub async fn auth_status(source: Option<String>, app: tauri::AppHandle) -> Result<AuthStatus, String> {
    let registry = registry(&app)?;
    Ok(match source_of(source.as_deref()).as_str() {
        "ytmusic" => registry.ytmusic.status(),
        _ => registry.soundcloud.status(),
    })
}

#[tauri::command]
pub async fn auth_login_start(source: Option<String>, app: tauri::AppHandle) -> Result<(), String> {
    let registry = registry(&app)?;
    match source_of(source.as_deref()).as_str() {
        "ytmusic" => {
            ytmusic::login_start(&app, registry.ytmusic.clone());
            Ok(())
        }
        _ => {
            soundcloud::login_start(&app, registry.soundcloud.clone());
            Ok(())
        }
    }
}

// живая проверка по кнопке: у soundcloud троттлинг 30 секунд, у yt каждый раз
#[tauri::command]
pub async fn auth_check_session(
    source: Option<String>,
    app: tauri::AppHandle,
) -> Result<AuthStatus, String> {
    let registry = registry(&app)?;
    match source_of(source.as_deref()).as_str() {
        "ytmusic" => {
            if let Err(err) = registry.ytmusic.check().await {
                log::info!("[auth] yt сессия не прошла проверку: {err}");
            }
            let _ = app.emit("auth:changed", true);
            Ok(registry.ytmusic.status())
        }
        _ => {
            if registry.soundcloud.check_due(Duration::from_secs(30)) {
                registry.soundcloud.refresh_user().await;
                let _ = app.emit("auth:changed", true);
            }
            Ok(registry.soundcloud.status())
        }
    }
}

#[tauri::command]
pub async fn auth_logout(source: Option<String>, app: tauri::AppHandle) -> Result<(), String> {
    let registry = registry(&app)?;
    match source_of(source.as_deref()).as_str() {
        "ytmusic" => registry.ytmusic.logout(),
        _ => {
            registry.soundcloud.logout();
            // без этого cookie звука облака останется в webview и следующий вход
            // подхватит старый аккаунт
            soundcloud::clear_login_cookie(&app).await;
        }
    }
    let _ = app.emit("auth:changed", false);
    Ok(())
}

// cookie-путь для youtube music: google не пускает логин в чужой webview,
// поэтому cookies.txt или строка name=value из браузера
#[tauri::command]
pub async fn auth_import_cookies(
    source: Option<String>,
    data: String,
    app: tauri::AppHandle,
) -> Result<AuthStatus, String> {
    let registry = registry(&app)?;
    if source_of(source.as_deref()) != "ytmusic" {
        return Err("импорт cookie поддержан только для youtube music".into());
    }
    registry.ytmusic.import(&data).await?;
    let _ = app.emit("auth:changed", true);
    Ok(registry.ytmusic.status())
}

// хуки soundcloud ставим один раз
pub fn install(app: &tauri::AppHandle) {
    soundcloud::install_hooks(app);
}

// профиль подтягиваем после старта, чтобы не держать запуск на сети
pub fn spawn_profile_refresh(app: &tauri::AppHandle) {
    soundcloud::spawn_profile_refresh(app);
}

// возврат фокуса в окно: тихо проверяем сессию soundcloud
pub fn check_in_background(app: &tauri::AppHandle) {
    soundcloud::check_in_background(app);
}
