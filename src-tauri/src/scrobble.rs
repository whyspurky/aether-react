// скробблинг: listenbrainz и last.fm. rust следит за воспроизведением,
// фронт отдаёт аккаунты и метаданные трека

use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::Value;
use tauri::State;
use tauri_plugin_opener::OpenerExt;

use crate::audio::AppState;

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
}

impl Clone for ScrobbleState {
    fn clone(&self) -> Self {
        Self { inner: self.inner.clone() }
    }
}

impl ScrobbleState {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Inner {
                config: Mutex::new(ScrobbleConfig::default()),
                track: Mutex::new(None),
                wake: Mutex::new(None),
                last_error: Mutex::new(String::new()),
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

#[tauri::command]
pub fn scrobble_configure(config: ScrobbleConfig, state: State<'_, ScrobbleState>) {
    let changed = {
        let current = state.inner.config.lock().unwrap_or_else(|e| e.into_inner());
        current.listenbrainz.as_ref().map(|lb| lb.token.clone())
            != config.listenbrainz.as_ref().map(|lb| lb.token.clone())
            || current.lastfm.as_ref().map(|fm| fm.session.clone())
                != config.lastfm.as_ref().map(|fm| fm.session.clone())
            || current.librefm.as_ref().map(|lf| lf.session.clone())
                != config.librefm.as_ref().map(|lf| lf.session.clone())
            || current.maloja.as_ref().map(|mj| mj.key.clone())
                != config.maloja.as_ref().map(|mj| mj.key.clone())
    };
    *state.inner.config.lock().unwrap_or_else(|e| e.into_inner()) = config;
    if changed {
        state.clear_error();
    }
    state.wake();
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
    let value = audioscrobbler_post(api, key, secret, vec![("method", "auth.getToken".into())])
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
            ("method", "auth.getSession".to_string()),
            ("token", token.clone()),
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
                send_listenbrainz_scrobble(&state, account, &track, play.started_at);
            }
        }
        if !play.sent_lastfm {
            if let Some(account) = fm.as_ref() {
                play.sent_lastfm = true;
                send_audioscrobbler_scrobble(
                    &state,
                    LASTFM_API,
                    &account.key,
                    &account.secret,
                    &account.session,
                    &track,
                    play.started_at,
                    "last.fm",
                );
            }
        }
        if !play.sent_librefm {
            if let Some(account) = lf.as_ref() {
                play.sent_librefm = true;
                send_audioscrobbler_scrobble(
                    &state,
                    LIBREFM_API,
                    LIBREFM_KEY,
                    LIBREFM_KEY,
                    &account.session,
                    &track,
                    play.started_at,
                    "libre.fm",
                );
            }
        }
        if !play.sent_maloja {
            if let Some(account) = mj.as_ref() {
                play.sent_maloja = true;
                send_maloja_scrobble(&state, account, &track, play.started_at);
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

fn send_listenbrainz_scrobble(
    state: &ScrobbleState,
    account: &ListenbrainzConfig,
    track: &ScrobbleTrack,
    started_at: SystemTime,
) {
    let token = account.token.clone();
    let body = listen_body(track, "single", Some(timestamp(started_at)));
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
            ("method", "track.updateNowPlaying".to_string()),
            ("artist", track.artist.clone()),
            ("track", track.title.clone()),
            ("duration", (track.duration_ms / 1000).to_string()),
            ("sk", session),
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

fn send_audioscrobbler_scrobble(
    state: &ScrobbleState,
    api: &'static str,
    key: &str,
    secret: &str,
    session: &str,
    track: &ScrobbleTrack,
    started_at: SystemTime,
    service: &'static str,
) {
    let state = state.clone();
    let (key, secret, session) = (key.to_string(), secret.to_string(), session.to_string());
    let track = track.clone();
    let at = timestamp(started_at).to_string();
    tauri::async_runtime::spawn(async move {
        let params = vec![
            ("method", "track.scrobble".to_string()),
            ("artist", track.artist.clone()),
            ("track", track.title.clone()),
            ("timestamp", at),
            ("duration", (track.duration_ms / 1000).to_string()),
            ("sk", session),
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

fn send_maloja_scrobble(
    state: &ScrobbleState,
    account: &MalojaConfig,
    track: &ScrobbleTrack,
    started_at: SystemTime,
) {
    let state = state.clone();
    let server = account.server.clone();
    let key = account.key.clone();
    let track = track.clone();
    let at = timestamp(started_at);
    tauri::async_runtime::spawn(async move {
        let body = serde_json::json!({
            "key": key,
            "artists": [track.artist.clone()],
            "title": track.title.clone(),
            "length": track.duration_ms / 1000,
            "time": at,
        });
        let response = crate::api::core::http::http()
            .post(format!("{server}{MALOJA_API}/newscrobble"))
            .header("Content-Type", "application/json")
            .body(serde_json::to_vec(&body).unwrap_or_default())
            .send()
            .await;

        let result = match response {
            Ok(response) => response.json::<Value>().await.map_err(|e| e.to_string()),
            Err(error) => Err(error.to_string()),
        };
        match result {
            Ok(value) => {
                let status = value
                    .get("status")
                    .and_then(|status| status.as_str())
                    .unwrap_or_default();
                if status == "success" || status == "ok" {
                    state.clear_error();
                } else {
                    let reason = value
                        .pointer("/error/desc")
                        .and_then(|reason| reason.as_str())
                        .unwrap_or(status)
                        .to_string();
                    let error = format!("maloja отказал: {reason}");
                    log::warn!("[scrobble] {error}");
                    state.set_error(error);
                }
            }
            Err(error) => {
                let error = format!("maloja недоступен: {error}");
                log::warn!("[scrobble] {error}");
                state.set_error(error);
            }
        }
    });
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
    params: Vec<(&str, String)>,
) -> Result<Value, (i64, String)> {
    let mut signed: Vec<(String, String)> = params
        .into_iter()
        .map(|(name, value)| (name.to_string(), value))
        .collect();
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

    let text = response.text().await.map_err(|e| (-1, e.to_string()))?;
    let value: Value = serde_json::from_str(&text).map_err(|_| {
        let short: String = text.chars().take(200).collect();
        (-1, format!("не json: {short}"))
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
