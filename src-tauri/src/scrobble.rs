// скробблинг: listenbrainz и last.fm. rust следит за воспроизведением,
// фронт отдаёт аккаунты и метаданные трека

use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::State;
use tauri_plugin_opener::OpenerExt;

use crate::audio::AppState;
use crate::db::Db;

const LB_API: &str = "https://api.listenbrainz.org/1";
const LASTFM_API: &str = "https://ws.audioscrobbler.com/2.0/";
const LASTFM_AUTH: &str = "https://www.last.fm/api/auth/";
const LIBREFM_API: &str = "https://libre.fm/2.0/";
const LIBREFM_AUTH: &str = "https://libre.fm/api/auth/";
// GNU FM принимает любой ключ, отдельная регистрация приложения не нужна
const LIBREFM_KEY: &str = "aether";
const MALOJA_API: &str = "/apis/mlj_1";
const TICK: Duration = Duration::from_millis(250);
// сколько ждем подтверждения в браузере
const AUTH_WAIT: Duration = Duration::from_secs(300);
const AUTH_POLL: Duration = Duration::from_secs(3);
// last.fm не принимает скробблы старше двух недель
const LASTFM_MAX_AGE_SECS: i64 = 14 * 24 * 3600;
// служебные имена сервисов в очереди
const SVC_LASTFM: &str = "lastfm";
const SVC_LIBREFM: &str = "librefm";
const SVC_LISTENBRAINZ: &str = "listenbrainz";
const SVC_MALOJA: &str = "maloja";
// сколько записей отдаем сервису за один запрос
const BATCH_LASTFM: usize = 50;
const BATCH_LISTENBRAINZ: usize = 50;
const QUEUE_POLL: Duration = Duration::from_secs(20);
// правила зачёта общие у last.fm и listenbrainz
const MIN_LENGTH_SECS: f64 = 30.0;
const FULL_PLAY_SECS: f64 = 240.0;
// скачок позиции больше этого прослушанным временем не считаем: seek не дает зачета
const MAX_STEP_SECS: f64 = 3.0;
// позиция откатилась в начало: трек запустили заново
const RESTART_AT_SECS: f64 = 3.0;

#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrobbleConfig {
    #[serde(default)]
    pub listenbrainz: Option<ListenbrainzConfig>,
    #[serde(default)]
    pub lastfm: Option<LastfmConfig>,
    #[serde(default)]
    pub librefm: Option<LibrefmConfig>,
    #[serde(default)]
    pub maloja: Option<MalojaConfig>,
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenbrainzConfig {
    pub enabled: bool,
    pub token: String,
}

#[derive(Clone, Debug, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastfmConfig {
    pub enabled: bool,
    pub key: String,
    pub secret: String,
    pub session: String,
    pub name: String,
}

#[derive(Clone, Debug, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibrefmConfig {
    pub enabled: bool,
    pub session: String,
    pub name: String,
}

#[derive(Clone, Debug, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MalojaConfig {
    pub enabled: bool,
    pub server: String,
    pub key: String,
    pub name: String,
}

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrobbleTrack {
    pub id: u64,
    pub title: String,
    pub artist: String,
    pub duration_ms: u32,
}

pub struct ScrobbleState {
    inner: Arc<Inner>,
}

struct Inner {
    config: Mutex<ScrobbleConfig>,
    track: Mutex<Option<ScrobbleTrack>>,
    wake: Mutex<Option<Sender<()>>>,
    // последняя ошибка отправки: показываем в настройках, а не только в логе
    last_error: Mutex<String>,
    db: Db,
    drain_wake: tokio::sync::Notify,
}

impl Clone for ScrobbleState {
    fn clone(&self) -> Self {
        Self { inner: self.inner.clone() }
    }
}

impl ScrobbleState {
    pub fn new(db: Db) -> Self {
        Self {
            inner: Arc::new(Inner {
                config: Mutex::new(ScrobbleConfig::default()),
                track: Mutex::new(None),
                wake: Mutex::new(None),
                last_error: Mutex::new(String::new()),
                db,
                drain_wake: tokio::sync::Notify::new(),
            }),
        }
    }

    pub fn spawn(&self, audio: AppState) {
        let (tx, rx) = mpsc::channel();
        *self.inner.wake.lock().unwrap_or_else(|e| e.into_inner()) = Some(tx);
        let state = self.clone();
        let _ = thread::Builder::new()
            .name("scrobble".into())
            .spawn(move || run(state, audio, rx));
        let drainer = self.clone();
        tauri::async_runtime::spawn(async move {
            drain_queue_loop(drainer).await;
        });
    }

    fn config(&self) -> ScrobbleConfig {
        self.inner.config.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn track(&self) -> Option<ScrobbleTrack> {
        self.inner.track.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn wake(&self) {
        if let Some(tx) = self.inner.wake.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            let _ = tx.send(());
        }
    }

    fn set_error(&self, error: String) {
        *self.inner.last_error.lock().unwrap_or_else(|e| e.into_inner()) = error;
    }

    fn clear_error(&self) {
        self.set_error(String::new());
    }

    fn error(&self) -> String {
        self.inner.last_error.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

// сервисы, у которых сменились учетные данные: старую очередь нельзя
// отправить под новым аккаунтом, поэтому чистим ее по сервису
fn changed_services(old: &ScrobbleConfig, new: &ScrobbleConfig) -> Vec<&'static str> {
    let mut changed = Vec::new();
    let old_lb = old.listenbrainz.as_ref().map(|item| item.token.clone());
    let new_lb = new.listenbrainz.as_ref().map(|item| item.token.clone());
    if old_lb != new_lb {
        changed.push(SVC_LISTENBRAINZ);
    }
    let old_fm = old.lastfm.as_ref().map(|item| item.session.clone());
    let new_fm = new.lastfm.as_ref().map(|item| item.session.clone());
    if old_fm != new_fm {
        changed.push(SVC_LASTFM);
    }
    let old_lf = old.librefm.as_ref().map(|item| item.session.clone());
    let new_lf = new.librefm.as_ref().map(|item| item.session.clone());
    if old_lf != new_lf {
        changed.push(SVC_LIBREFM);
    }
    let old_mj = old.maloja.as_ref().map(|item| (item.server.clone(), item.key.clone()));
    let new_mj = new.maloja.as_ref().map(|item| (item.server.clone(), item.key.clone()));
    if old_mj != new_mj {
        changed.push(SVC_MALOJA);
    }
    changed
}

#[tauri::command]
pub fn scrobble_configure(config: ScrobbleConfig, state: State<'_, ScrobbleState>) {
    let changed = {
        let current = state.inner.config.lock().unwrap_or_else(|e| e.into_inner());
        changed_services(&current, &config)
    };
    for service in &changed {
        if let Err(err) = state.inner.db.with(|conn| {
            conn.execute("DELETE FROM scrobble_queue WHERE service = ?1", [service])
                .map(|_| ())
        }) {
            log::warn!("[scrobble] очередь {service} не очищена: {err}");
        }
    }
    *state.inner.config.lock().unwrap_or_else(|e| e.into_inner()) = config;
    if !changed.is_empty() {
        state.clear_error();
    }
    state.wake();
    state.inner.drain_wake.notify_one();
}

#[tauri::command]
pub fn scrobble_set_track(track: Option<ScrobbleTrack>, state: State<'_, ScrobbleState>) {
    *state.inner.track.lock().unwrap_or_else(|e| e.into_inner()) = track;
    state.wake();
}

#[tauri::command]
pub fn scrobble_status(state: State<'_, ScrobbleState>) -> String {
    state.error()
}

// проверка токена из настроек listenbrainz, возвращает имя пользователя
#[tauri::command]
pub async fn scrobble_validate_token(token: String) -> Result<String, String> {
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err("токен пустой".into());
    }

    let response = crate::api::core::http::http()
        .get(format!("{LB_API}/validate-token"))
        .header("Authorization", format!("Token {token}"))
        .send()
        .await
        .map_err(|e| e.to_string())?;

    let value: Value = response.json().await.map_err(|e| e.to_string())?;
    if value.get("valid").and_then(|valid| valid.as_bool()) != Some(true) {
        return Err("listenbrainz не принял токен".into());
    }

    value
        .get("user_name")
        .and_then(|name| name.as_str())
        .map(|name| name.to_string())
        .ok_or_else(|| "в ответе нет имени пользователя".to_string())
}

// last.fm и libre.fm: общий протокол audioscrobbler. открываем браузер и ждем,
// пока пользователь подтвердит доступ. getSession отвечает 14, пока не подтвердил
#[tauri::command]
pub async fn scrobble_lastfm_connect(
    app: tauri::AppHandle,
    key: String,
    secret: String,
) -> Result<LastfmConfig, String> {
    let key = key.trim().to_string();
    let secret = secret.trim().to_string();
    if key.is_empty() || secret.is_empty() {
        return Err("нужны api key и secret".into());
    }
    let (session, name) =
        audioscrobbler_connect(&app, LASTFM_API, LASTFM_AUTH, &key, &secret, "last.fm").await?;
    Ok(LastfmConfig {
        enabled: true,
        key,
        secret,
        session,
        name,
    })
}

// libre.fm: ключ приложения не нужен, GNU FM принимает постоянный
#[tauri::command]
pub async fn scrobble_librefm_connect(app: tauri::AppHandle) -> Result<LibrefmConfig, String> {
    let (session, name) = audioscrobbler_connect(
        &app,
        LIBREFM_API,
        LIBREFM_AUTH,
        LIBREFM_KEY,
        LIBREFM_KEY,
        "libre.fm",
    )
    .await?;
    Ok(LibrefmConfig {
        enabled: true,
        session,
        name,
    })
}

// maloja: свой сервер и его api key, проверяем ключ через /test
#[tauri::command]
pub async fn scrobble_maloja_connect(
    server: String,
    key: String,
) -> Result<MalojaConfig, String> {
    let server = maloja_root(&server);
    let key = key.trim().to_string();
    if server.is_empty() || key.is_empty() {
        return Err("нужны адрес сервера и api key".into());
    }

    let url = format!(
        "{server}{MALOJA_API}/test?key={}",
        urlencoding::encode(&key)
    );
    let response = crate::api::core::http::http()
        .get(url)
        .send()
        .await
        .map_err(|e| format!("сервер maloja недоступен: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("сервер maloja отказал ({})", response.status()));
    }

    let name = maloja_name(&server)
        .await
        .unwrap_or_else(|| maloja_host(&server));
    Ok(MalojaConfig {
        enabled: true,
        server,
        key,
        name,
    })
}

async fn audioscrobbler_connect(
    app: &tauri::AppHandle,
    api: &str,
    auth: &str,
    key: &str,
    secret: &str,
    service: &str,
) -> Result<(String, String), String> {
    let value = audioscrobbler_post(
        api,
        key,
        secret,
        vec![("method".to_string(), "auth.getToken".to_string())],
    )
        .await
        .map_err(|(_, message)| format!("{service} отказал: {message}"))?;
    let token = value
        .get("token")
        .and_then(|token| token.as_str())
        .ok_or_else(|| format!("{service} не выдал token"))?
        .to_string();

    let url = format!(
        "{auth}?api_key={}&token={}",
        urlencoding::encode(key),
        urlencoding::encode(&token)
    );
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| format!("не удалось открыть браузер: {e}"))?;

    let deadline = Instant::now() + AUTH_WAIT;
    loop {
        let params = vec![
            ("method".to_string(), "auth.getSession".to_string()),
            ("token".to_string(), token.clone()),
        ];
        match audioscrobbler_post(api, key, secret, params).await {
            Ok(value) => {
                let session = value
                    .get("session")
                    .ok_or_else(|| format!("{service} не вернул сессию"))?;
                let session_key = session
                    .get("key")
                    .and_then(|key| key.as_str())
                    .ok_or_else(|| "в сессии нет ключа".to_string())?
                    .to_string();
                let name = session
                    .get("name")
                    .and_then(|name| name.as_str())
                    .unwrap_or_default()
                    .to_string();
                return Ok((session_key, name));
            }
            // 14: пользователь еще не нажал Allow в браузере
            Err((14, _)) => {}
            Err((code, message)) => {
                return Err(format!("{service} отказал ({code}): {message}"));
            }
        }

        if Instant::now() >= deadline {
            return Err("не дождались подтверждения в браузере".into());
        }
        tokio::time::sleep(AUTH_POLL).await;
    }
}

// адрес сервера без хвостового слэша, схема добавляется если ее не было
fn maloja_root(url: &str) -> String {
    let url = url.trim().trim_end_matches('/');
    match url.is_empty() || url.contains("://") {
        true => url.to_owned(),
        false => format!("https://{url}"),
    }
}

fn maloja_host(url: &str) -> String {
    url.split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(url)
        .split('/')
        .next()
        .unwrap_or(url)
        .to_owned()
}

async fn maloja_name(server: &str) -> Option<String> {
    let response = crate::api::core::http::http()
        .get(format!("{server}{MALOJA_API}/serverinfo"))
        .send()
        .await
        .ok()?;
    let value: Value = response.json().await.ok()?;
    value
        .get("name")
        .and_then(|name| name.as_str())
        .filter(|name| !name.is_empty())
        .map(|name| name.to_string())
}

struct PlayState {
    track_id: u64,
    started_at: SystemTime,
    // сколько реально проиграно: полоса на половине после seek зачета не дает
    listened: f64,
    last_position: f64,
    sent_listenbrainz: bool,
    sent_lastfm: bool,
    sent_librefm: bool,
    sent_maloja: bool,
    playing: bool,
}

fn run(state: ScrobbleState, audio: AppState, rx: Receiver<()>) {
    let mut current: Option<PlayState> = None;

    loop {
        let config = state.config();
        let live = live_listenbrainz(&config).is_some()
            || live_lastfm(&config).is_some()
            || live_librefm(&config).is_some()
            || live_maloja(&config).is_some();
        if !live || state.track().is_none() {
            // без сервиса или трека ждём команду, а не тикаем вхолостую
            match rx.recv() {
                Ok(()) => {}
                Err(_) => break,
            }
        } else {
            match rx.recv_timeout(TICK) {
                Ok(()) | Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
        while rx.try_recv().is_ok() {}

        let lb = live_listenbrainz(&config);
        let fm = live_lastfm(&config);
        let lf = live_librefm(&config);
        let mj = live_maloja(&config);
        if lb.is_none() && fm.is_none() && lf.is_none() && mj.is_none() {
            current = None;
            continue;
        }

        let Some(track) = state.track() else {
            current = None;
            continue;
        };

        // без артиста или названия сервис ответит ошибкой: не шлем зазря
        if track.artist.trim().is_empty() || track.title.trim().is_empty() {
            current = None;
            continue;
        }

        let (is_playing, engine_id, engine_duration, position) = {
            let pb = audio.playback.lock().unwrap_or_else(|e| e.into_inner());
            let id = pb.current_track_id;
            let playing = pb.is_playing;
            let duration = pb.duration_ms;
            drop(pb);
            (playing, id, duration, crate::audio::output_position(&audio))
        };

        // метаданные фронта ждут реально играющий трек (копии имеют свой id)
        if engine_id != track.id {
            current = None;
            continue;
        }

        // повтор одного и повторный клик по играющему треку начинают с нуля,
        // но id тот же: без сброса второй заход никогда не заскробблится
        if current
            .as_ref()
            .is_some_and(|play| play.track_id == track.id && restarted(play.last_position, position))
        {
            current = None;
            continue;
        }

        if current.as_ref().is_none_or(|play| play.track_id != track.id) {
            current = Some(PlayState {
                track_id: track.id,
                started_at: SystemTime::now() - Duration::from_secs_f64(position.max(0.0)),
                listened: 0.0,
                last_position: position,
                sent_listenbrainz: false,
                sent_lastfm: false,
                sent_librefm: false,
                sent_maloja: false,
                playing: false,
            });
        }
        let Some(play) = current.as_mut() else {
            continue;
        };

        if is_playing && !play.playing {
            play.playing = true;
            if let Some(account) = lb.as_ref() {
                send_listenbrainz_now_playing(&state, account, &track);
            }
            if let Some(account) = fm.as_ref() {
                send_audioscrobbler_now_playing(
                    &state,
                    LASTFM_API,
                    &account.key,
                    &account.secret,
                    &account.session,
                    &track,
                    "last.fm",
                );
            }
            if let Some(account) = lf.as_ref() {
                send_audioscrobbler_now_playing(
                    &state,
                    LIBREFM_API,
                    LIBREFM_KEY,
                    LIBREFM_KEY,
                    &account.session,
                    &track,
                    "libre.fm",
                );
            }
        }
        if !is_playing {
            play.playing = false;
        }
        if is_playing {
            play.listened += listen_step(play.last_position, position);
        }
        play.last_position = position;

        let duration_ms = if track.duration_ms > 0 {
            track.duration_ms
        } else {
            engine_duration
        };
        if !is_playing || !earned(play.listened, duration_ms) {
            continue;
        }

        if !play.sent_listenbrainz {
            if let Some(account) = lb.as_ref() {
                play.sent_listenbrainz = true;
                enqueue_scrobble(
                    &state,
                    SVC_LISTENBRAINZ,
                    &fingerprint(SVC_LISTENBRAINZ, &account.token),
                    &track,
                    play.started_at,
                );
            }
        }
        if !play.sent_lastfm {
            if let Some(account) = fm.as_ref() {
                play.sent_lastfm = true;
                enqueue_scrobble(
                    &state,
                    SVC_LASTFM,
                    &fingerprint(SVC_LASTFM, &account.session),
                    &track,
                    play.started_at,
                );
            }
        }
        if !play.sent_librefm {
            if let Some(account) = lf.as_ref() {
                play.sent_librefm = true;
                enqueue_scrobble(
                    &state,
                    SVC_LIBREFM,
                    &fingerprint(SVC_LIBREFM, &account.session),
                    &track,
                    play.started_at,
                );
            }
        }
        if !play.sent_maloja {
            if let Some(account) = mj.as_ref() {
                play.sent_maloja = true;
                enqueue_scrobble(
                    &state,
                    SVC_MALOJA,
                    &fingerprint(SVC_MALOJA, &format!("{}|{}", account.server, account.key)),
                    &track,
                    play.started_at,
                );
            }
        }
    }
}

fn live_listenbrainz(config: &ScrobbleConfig) -> Option<ListenbrainzConfig> {
    config
        .listenbrainz
        .as_ref()
        .filter(|account| account.enabled && !account.token.trim().is_empty())
        .cloned()
}

fn live_lastfm(config: &ScrobbleConfig) -> Option<LastfmConfig> {
    config
        .lastfm
        .as_ref()
        .filter(|account| account.enabled && !account.session.is_empty())
        .cloned()
}

fn live_librefm(config: &ScrobbleConfig) -> Option<LibrefmConfig> {
    config
        .librefm
        .as_ref()
        .filter(|account| account.enabled && !account.session.is_empty())
        .cloned()
}

fn live_maloja(config: &ScrobbleConfig) -> Option<MalojaConfig> {
    config
        .maloja
        .as_ref()
        .filter(|account| {
            account.enabled && !account.server.trim().is_empty() && !account.key.trim().is_empty()
        })
        .cloned()
}

fn earned(listened: f64, duration_ms: u32) -> bool {
    let duration = duration_ms as f64 / 1000.0;
    duration >= MIN_LENGTH_SECS
        && (listened >= FULL_PLAY_SECS || listened * 2.0 >= duration)
}

// проигранное время за тик: прыжок по полосе ограничен, иначе seek сразу давал бы зачет
fn listen_step(last_position: f64, position: f64) -> f64 {
    (position - last_position).clamp(0.0, MAX_STEP_SECS)
}

// трек начали заново: позиция вернулась в начало, но id остался прежним
fn restarted(last_position: f64, position: f64) -> bool {
    position < RESTART_AT_SECS && position + RESTART_AT_SECS < last_position
}

fn send_listenbrainz_now_playing(
    state: &ScrobbleState,
    account: &ListenbrainzConfig,
    track: &ScrobbleTrack,
) {
    let token = account.token.clone();
    let body = listen_body(track, "playing_now", None);
    post_listenbrainz(state.clone(), token, body);
}

fn send_audioscrobbler_now_playing(
    state: &ScrobbleState,
    api: &'static str,
    key: &str,
    secret: &str,
    session: &str,
    track: &ScrobbleTrack,
    service: &'static str,
) {
    let state = state.clone();
    let (key, secret, session) = (key.to_string(), secret.to_string(), session.to_string());
    let track = track.clone();
    tauri::async_runtime::spawn(async move {
        let params = vec![
            ("method".to_string(), "track.updateNowPlaying".to_string()),
            ("artist".to_string(), track.artist.clone()),
            ("track".to_string(), track.title.clone()),
            ("duration".to_string(), (track.duration_ms / 1000).to_string()),
            ("sk".to_string(), session),
        ];
        match audioscrobbler_post(api, &key, &secret, params).await {
            Ok(_) => state.clear_error(),
            Err((code, message)) => {
                let error = format!("{service} ответил {code}: {message}");
                log::warn!("[scrobble] {error}");
                state.set_error(error);
            }
        }
    });
}

// короткий отпечаток учетных данных: в очередь не попадают токены и ключи,
// а после смены аккаунта старые записи не уйдут под новым именем
fn fingerprint(service: &str, secret: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(service.as_bytes());
    hasher.update(b":");
    hasher.update(secret.as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    digest.chars().take(16).collect()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct ScrobbleSnapshot {
    title: String,
    artist: String,
    duration_ms: u32,
    // unix-время начала прослушивания: его ждут сервисы
    at: i64,
}

impl ScrobbleSnapshot {
    fn track(&self) -> ScrobbleTrack {
        ScrobbleTrack {
            id: 0,
            title: self.title.clone(),
            artist: self.artist.clone(),
            duration_ms: self.duration_ms,
        }
    }
}

#[derive(Clone, Debug)]
struct QueueRow {
    id: i64,
    payload: ScrobbleSnapshot,
    attempts: i64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum RetryClass {
    Transient,
    RateLimited,
    Auth,
    Permanent,
}

impl RetryClass {
    fn label(self) -> &'static str {
        match self {
            RetryClass::Transient => "transient",
            RetryClass::RateLimited => "rate_limited",
            RetryClass::Auth => "auth",
            RetryClass::Permanent => "permanent",
        }
    }
}

struct SendFailure {
    class: RetryClass,
    message: String,
    hint: Option<u64>,
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn http_class(status: i64) -> RetryClass {
    match status {
        429 => RetryClass::RateLimited,
        401 | 403 => RetryClass::Auth,
        408 | 500..=599 => RetryClass::Transient,
        400..=499 => RetryClass::Permanent,
        _ => RetryClass::Transient,
    }
}

// коды ошибок last.fm/libre.fm: 4/9/26 это авторизация, 29 лимит,
// 11 сервис недоступен, 16 временная ошибка; остальные не лечатся повтором
fn audioscrobbler_class(code: i64) -> RetryClass {
    match code {
        29 | 429 => RetryClass::RateLimited,
        4 | 9 | 26 | 401 | 403 => RetryClass::Auth,
        -1 | 11 | 16 | 408 | 500..=599 => RetryClass::Transient,
        _ => RetryClass::Permanent,
    }
}

fn retry_at(now: i64, class: RetryClass, attempts: i64, hint: Option<u64>) -> i64 {
    match class {
        // навсегда оставляем в очереди, но больше не трогаем
        RetryClass::Permanent => i64::MAX / 2,
        RetryClass::Auth => now + 1800,
        RetryClass::RateLimited => {
            let wait = hint.unwrap_or(300).clamp(30, 21600) as i64;
            now + wait
        }
        RetryClass::Transient => {
            let shift = attempts.clamp(0, 9) as u32;
            now + (60i64 << shift).min(21600)
        }
    }
}

enum LiveCreds {
    Listenbrainz {
        token: String,
    },
    Audioscrobbler {
        api: &'static str,
        key: String,
        secret: String,
        session: String,
        service: &'static str,
    },
    Maloja {
        server: String,
        key: String,
    },
}

struct LiveTarget {
    service: &'static str,
    account: String,
    creds: LiveCreds,
    limit: usize,
}

fn live_targets(config: &ScrobbleConfig) -> Vec<LiveTarget> {
    let mut targets = Vec::new();
    if let Some(account) = live_listenbrainz(config) {
        targets.push(LiveTarget {
            service: SVC_LISTENBRAINZ,
            account: fingerprint(SVC_LISTENBRAINZ, &account.token),
            creds: LiveCreds::Listenbrainz {
                token: account.token,
            },
            limit: BATCH_LISTENBRAINZ,
        });
    }
    if let Some(account) = live_lastfm(config) {
        targets.push(LiveTarget {
            service: SVC_LASTFM,
            account: fingerprint(SVC_LASTFM, &account.session),
            creds: LiveCreds::Audioscrobbler {
                api: LASTFM_API,
                key: account.key,
                secret: account.secret,
                session: account.session,
                service: "last.fm",
            },
            limit: BATCH_LASTFM,
        });
    }
    if let Some(account) = live_librefm(config) {
        targets.push(LiveTarget {
            service: SVC_LIBREFM,
            account: fingerprint(SVC_LIBREFM, &account.session),
            creds: LiveCreds::Audioscrobbler {
                api: LIBREFM_API,
                key: LIBREFM_KEY.to_string(),
                secret: LIBREFM_KEY.to_string(),
                session: account.session,
                service: "libre.fm",
            },
            limit: BATCH_LASTFM,
        });
    }
    if let Some(account) = live_maloja(config) {
        targets.push(LiveTarget {
            service: SVC_MALOJA,
            account: fingerprint(SVC_MALOJA, &format!("{}|{}", account.server, account.key)),
            creds: LiveCreds::Maloja {
                server: maloja_root(&account.server),
                key: account.key,
            },
            limit: 1,
        });
    }
    targets
}

fn enqueue_scrobble(
    state: &ScrobbleState,
    service: &str,
    account: &str,
    track: &ScrobbleTrack,
    started_at: SystemTime,
) {
    let snapshot = ScrobbleSnapshot {
        title: track.title.clone(),
        artist: track.artist.clone(),
        duration_ms: track.duration_ms,
        at: timestamp(started_at),
    };
    let payload = match serde_json::to_string(&snapshot) {
        Ok(payload) => payload,
        Err(err) => {
            log::warn!("[scrobble] снимок не собрался: {err}");
            return;
        }
    };
    let result = state.inner.db.with(|conn| {
        conn.execute(
            "INSERT INTO scrobble_queue (service, account, payload, created_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![service, account, payload, snapshot.at],
        )
        .map(|_| ())
    });
    if let Err(err) = result {
        log::warn!("[scrobble] очередь недоступна: {err}");
        return;
    }
    state.inner.drain_wake.notify_one();
}

fn due_rows(
    state: &ScrobbleState,
    service: &str,
    account: &str,
    now: i64,
    limit: usize,
) -> Result<Vec<QueueRow>, String> {
    state.inner.db.with(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, payload, attempts FROM scrobble_queue
             WHERE service = ?1 AND account = ?2 AND retry_at <= ?3
             ORDER BY id LIMIT ?4",
        )?;
        let mapped = stmt.query_map(params![service, account, now, limit as i64], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        let mut rows = Vec::new();
        let mut broken = Vec::new();
        for item in mapped {
            let (id, payload, attempts) = item?;
            match serde_json::from_str::<ScrobbleSnapshot>(&payload) {
                Ok(payload) => rows.push(QueueRow {
                    id,
                    payload,
                    attempts,
                }),
                Err(_) => broken.push(id),
            }
        }
        for id in broken {
            conn.execute("DELETE FROM scrobble_queue WHERE id = ?1", [id])?;
        }
        Ok(rows)
    })
}

fn delete_rows(state: &ScrobbleState, rows: &[QueueRow]) -> Result<(), String> {
    state.inner.db.with(|conn| {
        let tx = conn.transaction()?;
        for row in rows {
            tx.execute("DELETE FROM scrobble_queue WHERE id = ?1", [row.id])?;
        }
        tx.commit()
    })
}

fn reschedule_rows(
    state: &ScrobbleState,
    rows: &[QueueRow],
    class: RetryClass,
    at: i64,
) -> Result<(), String> {
    state.inner.db.with(|conn| {
        let tx = conn.transaction()?;
        for row in rows {
            tx.execute(
                "UPDATE scrobble_queue
                 SET attempts = attempts + 1, retry_at = ?2, last_class = ?3
                 WHERE id = ?1",
                params![row.id, at, class.label()],
            )?;
        }
        tx.commit()
    })
}

fn prune_expired(state: &ScrobbleState, now: i64) -> Result<(), String> {
    state.inner.db.with(|conn| {
        conn.execute(
            "DELETE FROM scrobble_queue WHERE service = ?1 AND created_at < ?2",
            params![SVC_LASTFM, now - LASTFM_MAX_AGE_SECS],
        )
        .map(|_| ())
    })
}

async fn drain_queue_loop(state: ScrobbleState) {
    loop {
        drain_queue(&state).await;
        tokio::select! {
            _ = state.inner.drain_wake.notified() => {}
            _ = tokio::time::sleep(QUEUE_POLL) => {}
        }
    }
}

// сбой одного сервиса не мешает остальным: у каждой цели свой цикл батчей
async fn drain_queue(state: &ScrobbleState) {
    let now = now_secs();
    if let Err(err) = prune_expired(state, now) {
        log::warn!("[scrobble] чистка очереди: {err}");
    }
    let config = state.config();
    for target in live_targets(&config) {
        loop {
            let rows = match due_rows(state, target.service, &target.account, now_secs(), target.limit)
            {
                Ok(rows) => rows,
                Err(err) => {
                    log::warn!("[scrobble] очередь не прочиталась: {err}");
                    break;
                }
            };
            if rows.is_empty() {
                break;
            }
            match send_batch(&target.creds, &rows).await {
                Ok(()) => {
                    if let Err(err) = delete_rows(state, &rows) {
                        // at-least-once shortcut: ответ уже получен, но без удаления строка уйдет повторно
                        log::warn!("[scrobble] подтверждение не записалось: {err}");
                        break;
                    }
                    state.clear_error();
                }
                Err(fail) => {
                    let at = retry_at(now_secs(), fail.class, rows[0].attempts, fail.hint);
                    if let Err(err) = reschedule_rows(state, &rows, fail.class, at) {
                        log::warn!("[scrobble] повтор не записался: {err}");
                    }
                    let error = format!("{}: {}", target.service, fail.message);
                    log::warn!("[scrobble] {error} ({}, повтор в {at})", fail.class.label());
                    state.set_error(error);
                    break;
                }
            }
        }
    }
}

async fn send_batch(creds: &LiveCreds, rows: &[QueueRow]) -> Result<(), SendFailure> {
    match creds {
        LiveCreds::Listenbrainz { token } => send_listenbrainz_batch(token, rows).await,
        LiveCreds::Audioscrobbler {
            api,
            key,
            secret,
            session,
            service,
        } => send_audioscrobbler_batch(api, key, secret, session, service, rows).await,
        LiveCreds::Maloja { server, key } => send_maloja_scrobble(server, key, &rows[0].payload).await,
    }
}

async fn send_listenbrainz_batch(token: &str, rows: &[QueueRow]) -> Result<(), SendFailure> {
    let kind = if rows.len() > 1 { "import" } else { "single" };
    let payload: Vec<Value> = rows
        .iter()
        .map(|row| {
            let track = row.payload.track();
            listen_body(&track, "single", Some(row.payload.at))["payload"][0].clone()
        })
        .collect();
    let body = serde_json::json!({
        "listen_type": kind,
        "payload": payload,
    });
    let bytes = serde_json::to_vec(&body).map_err(|err| SendFailure {
        class: RetryClass::Permanent,
        message: err.to_string(),
        hint: None,
    })?;
    let response = crate::api::core::http::http()
        .post(format!("{LB_API}/submit-listens"))
        .header("Authorization", format!("Token {token}"))
        .header("Content-Type", "application/json")
        .body(bytes)
        .send()
        .await
        .map_err(|err| SendFailure {
            class: RetryClass::Transient,
            message: format!("listenbrainz недоступен: {err}"),
            hint: None,
        })?;

    let status = response.status().as_u16();
    if response.status().is_success() {
        return Ok(());
    }
    let hint = response
        .headers()
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok());
    let body = response.text().await.unwrap_or_default();
    let reason: String = body.chars().take(300).collect();
    Err(SendFailure {
        class: http_class(status as i64),
        message: format!("listenbrainz ответил {status}: {reason}"),
        hint,
    })
}

async fn send_audioscrobbler_batch(
    api: &'static str,
    key: &str,
    secret: &str,
    session: &str,
    service: &'static str,
    rows: &[QueueRow],
) -> Result<(), SendFailure> {
    let mut params: Vec<(String, String)> = vec![("method".to_string(), "track.scrobble".to_string())];
    for (index, row) in rows.iter().enumerate() {
        params.push((format!("artist[{index}]"), row.payload.artist.clone()));
        params.push((format!("track[{index}]"), row.payload.title.clone()));
        params.push((format!("timestamp[{index}]"), row.payload.at.to_string()));
        params.push((
            format!("duration[{index}]"),
            (row.payload.duration_ms / 1000).to_string(),
        ));
    }
    params.push(("sk".to_string(), session.to_string()));
    match audioscrobbler_post(api, key, secret, params).await {
        Ok(_) => Ok(()),
        Err((code, message)) => Err(SendFailure {
            class: audioscrobbler_class(code),
            message: format!("{service} ответил {code}: {message}"),
            hint: None,
        }),
    }
}

async fn send_maloja_scrobble(
    server: &str,
    key: &str,
    snapshot: &ScrobbleSnapshot,
) -> Result<(), SendFailure> {
    let body = serde_json::json!({
        "key": key,
        "artists": [snapshot.artist],
        "title": snapshot.title,
        "length": snapshot.duration_ms / 1000,
        "time": snapshot.at,
    });
    let response = crate::api::core::http::http()
        .post(format!("{server}{MALOJA_API}/newscrobble"))
        .header("Content-Type", "application/json")
        .body(serde_json::to_vec(&body).unwrap_or_default())
        .send()
        .await
        .map_err(|err| SendFailure {
            class: RetryClass::Transient,
            message: format!("maloja недоступен: {err}"),
            hint: None,
        })?;
    let status = response.status().as_u16();
    let hint = response
        .headers()
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok());
    let text = response.text().await.unwrap_or_default();
    let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    let state = value.get("status").and_then(|item| item.as_str()).unwrap_or_default();
    if status == 200 && (state == "success" || state == "ok") {
        return Ok(());
    }
    let reason = value
        .pointer("/error/desc")
        .and_then(|reason| reason.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if text.is_empty() {
                format!("HTTP {status}")
            } else {
                text.chars().take(200).collect()
            }
        });
    let class = if status == 200 {
        RetryClass::Permanent
    } else {
        http_class(status as i64)
    };
    Err(SendFailure {
        class,
        message: format!("maloja отказал: {reason}"),
        hint,
    })
}

fn timestamp(at: SystemTime) -> i64 {
    at.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64
}

fn listen_body(track: &ScrobbleTrack, kind: &str, timestamp: Option<i64>) -> Value {
    let mut listen = serde_json::json!({
        "track_metadata": {
            "artist_name": track.artist,
            "track_name": track.title,
            "additional_info": {
                "duration_ms": track.duration_ms,
                "submission_client": "aether",
            },
        },
    });
    if let Some(timestamp) = timestamp {
        listen["listened_at"] = serde_json::json!(timestamp);
    }

    serde_json::json!({
        "listen_type": kind,
        "payload": [listen],
    })
}

fn post_listenbrainz(state: ScrobbleState, token: String, body: Value) {
    tauri::async_runtime::spawn(async move {
        match post_listenbrainz_request(&token, body).await {
            Ok(()) => state.clear_error(),
            Err(error) => {
                log::warn!("[scrobble] {error}");
                state.set_error(error);
            }
        }
    });
}

async fn post_listenbrainz_request(token: &str, body: Value) -> Result<(), String> {
    let response = crate::api::core::http::http()
        .post(format!("{LB_API}/submit-listens"))
        .header("Authorization", format!("Token {token}"))
        .header("Content-Type", "application/json")
        .body(serde_json::to_vec(&body).map_err(|e| e.to_string())?)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !response.status().is_success() {
        // listenbrainz кладет причину отказа в тело: например, неподтвержденную почту
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        let reason: String = body.chars().take(300).collect();
        return Err(format!("listenbrainz ответил {status}: {reason}"));
    }
    Ok(())
}

// подпись last.fm и libre.fm: сортируем поля, склеиваем name+value, добавляем secret, md5
async fn audioscrobbler_post(
    api: &str,
    key: &str,
    secret: &str,
    params: Vec<(String, String)>,
) -> Result<Value, (i64, String)> {
    let mut signed: Vec<(String, String)> = params;
    signed.push(("api_key".to_string(), key.to_string()));
    let signature = lastfm_signature(&signed, secret);

    signed.push(("api_sig".to_string(), signature));
    signed.push(("format".to_string(), "json".to_string()));
    let body = signed
        .iter()
        .map(|(name, value)| format!("{}={}", name, urlencoding::encode(value)))
        .collect::<Vec<_>>()
        .join("&");

    let response = crate::api::core::http::http()
        .post(api)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|e| (-1, e.to_string()))?;

    let status = response.status().as_u16() as i64;
    let text = response.text().await.map_err(|e| (-1, e.to_string()))?;
    if status == 429 {
        let short: String = text.chars().take(200).collect();
        return Err((429, short));
    }
    let value: Value = serde_json::from_str(&text).map_err(|_| {
        let short: String = text.chars().take(200).collect();
        let code = if status >= 400 { status } else { -1 };
        (code, format!("не json: {short}"))
    })?;

    if let Some(code) = value.get("error").and_then(|code| code.as_i64()) {
        let message = value
            .get("message")
            .and_then(|message| message.as_str())
            .unwrap_or_default()
            .to_string();
        return Err((code, message));
    }

    Ok(value)
}

// подпись last.fm: поля сортируются по имени, склеиваются name+value, в конец secret
fn lastfm_signature(params: &[(String, String)], secret: &str) -> String {
    let mut sorted = params.to_vec();
    sorted.sort_by(|left, right| left.0.cmp(&right.0));

    let mut base = String::new();
    for (name, value) in &sorted {
        base.push_str(name);
        base.push_str(value);
    }
    base.push_str(secret);
    format!("{:x}", md5::compute(base.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_tracks_never_earn_a_listen() {
        assert!(!earned(300.0, 20_000));
        assert!(earned(30.0, 60_000));
    }

    #[test]
    fn half_or_four_minutes_earns_the_listen() {
        assert!(!earned(100.0, 300_000));
        assert!(earned(150.0, 300_000));
        assert!(earned(240.0, 3_600_000));
    }

    #[test]
    fn seek_forward_does_not_earn_a_listen() {
        // перемотка в середину: за тик идет только шаг, а не весь прыжок
        assert_eq!(listen_step(10.0, 150.0), MAX_STEP_SECS);
        assert!(!earned(listen_step(10.0, 150.0), 300_000));
        // обычное воспроизведение считается как есть
        assert_eq!(listen_step(10.0, 10.25), 0.25);
    }

    #[test]
    fn replay_from_zero_starts_a_new_play() {
        assert!(restarted(150.0, 0.0));
        assert!(!restarted(150.0, 20.0));
        // мелкий откат назад это seek, а не новый заход
        assert!(!restarted(5.0, 2.0));
    }

    #[test]
    fn body_carries_timestamp_only_for_finished_listens() {
        let track = ScrobbleTrack {
            id: 1,
            title: "t".into(),
            artist: "a".into(),
            duration_ms: 200_000,
        };
        let playing = listen_body(&track, "playing_now", None);
        assert!(playing["payload"][0].get("listened_at").is_none());
        let single = listen_body(&track, "single", Some(42));
        assert_eq!(single["payload"][0]["listened_at"], 42);
        assert_eq!(single["payload"][0]["track_metadata"]["artist_name"], "a");
    }

    #[test]
    fn retry_classes_set_next_attempt() {
        let now = 1_000;
        assert_eq!(retry_at(now, RetryClass::Transient, 0, None), 1_060);
        assert_eq!(retry_at(now, RetryClass::Transient, 100, None), now + 21_600);
        assert_eq!(retry_at(now, RetryClass::RateLimited, 0, Some(7)), now + 30);
        assert_eq!(retry_at(now, RetryClass::RateLimited, 0, Some(99_999)), now + 21_600);
        assert_eq!(retry_at(now, RetryClass::Auth, 0, None), now + 1_800);
        assert!(retry_at(now, RetryClass::Permanent, 0, None) > now + 1_000_000);
    }

    #[test]
    fn scrobble_codes_split_by_class() {
        assert_eq!(http_class(429), RetryClass::RateLimited);
        assert_eq!(http_class(401), RetryClass::Auth);
        assert_eq!(http_class(403), RetryClass::Auth);
        assert_eq!(http_class(503), RetryClass::Transient);
        assert_eq!(http_class(400), RetryClass::Permanent);
        assert_eq!(audioscrobbler_class(29), RetryClass::RateLimited);
        assert_eq!(audioscrobbler_class(9), RetryClass::Auth);
        assert_eq!(audioscrobbler_class(16), RetryClass::Transient);
        assert_eq!(audioscrobbler_class(6), RetryClass::Permanent);
    }

    #[test]
    fn fingerprint_is_short_and_does_not_leak_secret() {
        let fp = fingerprint(SVC_LASTFM, "super-secret-session");
        assert_eq!(fp.len(), 16);
        assert!(!fp.contains("super-secret-session"));
        assert_eq!(fp, fingerprint(SVC_LASTFM, "super-secret-session"));
        assert_ne!(fp, fingerprint(SVC_LISTENBRAINZ, "super-secret-session"));
    }

    #[test]
    fn queue_survives_restart_and_retries_by_class() {
        let dir = std::env::temp_dir().join(format!("aether-scrobble-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let db = Db::open(&dir).unwrap();
        let track = ScrobbleTrack {
            id: 7,
            title: "t".into(),
            artist: "a".into(),
            duration_ms: 200_000,
        };
        let at = UNIX_EPOCH + Duration::from_secs(1_000);
        {
            let state = ScrobbleState::new(db.clone());
            enqueue_scrobble(&state, SVC_LASTFM, "acc", &track, at);
            let rows = due_rows(&state, SVC_LASTFM, "acc", 10_000, 50).unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].payload.title, "t");
            assert_eq!(rows[0].payload.artist, "a");
            assert_eq!(rows[0].payload.at, 1_000);
        }
        drop(db);
        // новый процесс открывает ту же БД и видит неотправленный скроббл
        let reopened = Db::open(&dir).unwrap();
        let state = ScrobbleState::new(reopened);
        let rows = due_rows(&state, SVC_LASTFM, "acc", 10_000, 50).unwrap();
        assert_eq!(rows.len(), 1);
        reschedule_rows(&state, &rows, RetryClass::Transient, 10_060).unwrap();
        assert!(due_rows(&state, SVC_LASTFM, "acc", 10_059, 50).unwrap().is_empty());
        let rows = due_rows(&state, SVC_LASTFM, "acc", 10_061, 50).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].attempts, 1);
        reschedule_rows(&state, &rows, RetryClass::Permanent, i64::MAX / 2).unwrap();
        assert!(due_rows(&state, SVC_LASTFM, "acc", i64::MAX / 2 - 1, 50).unwrap().is_empty());
        delete_rows(&state, &rows).unwrap();
        assert!(due_rows(&state, SVC_LASTFM, "acc", i64::MAX / 2 - 1, 50).unwrap().is_empty());

        // last.fm не принимает то, что старше двух недель
        let expired_at = UNIX_EPOCH + Duration::from_secs(100);
        enqueue_scrobble(&state, SVC_LASTFM, "acc", &track, expired_at);
        prune_expired(&state, LASTFM_MAX_AGE_SECS + 101_000).unwrap();
        assert!(due_rows(&state, SVC_LASTFM, "acc", i64::MAX / 2 - 1, 50).unwrap().is_empty());
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lastfm_signature_matches_known_vector() {
        let params = vec![
            ("method".to_string(), "auth.getToken".to_string()),
            ("api_key".to_string(), "key".to_string()),
        ];
        assert_eq!(
            lastfm_signature(&params, "secret"),
            "b4705499705a550b07ca058a15bde9b0"
        );
    }
}
