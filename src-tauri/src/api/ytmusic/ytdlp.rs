// внешний yt-dlp: страховка на случай, когда innertube просит подпись или
// подтверждение. бинарь ищем в PATH, в настройке AETHER_YTDLP и в app data,
// при отсутствии скачиваем официальный релиз

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::process::Command;
use tokio::sync::Mutex as AsyncMutex;

use crate::api::core::http::{effective_proxy, http, truncate};
use crate::api::core::net::Policy;
use crate::api::core::quality::AudioQuality;
use crate::api::core::stream::{StreamError, StreamInfo};

static TOOLS_DIR: OnceLock<PathBuf> = OnceLock::new();

const RUN_TIMEOUT: Duration = Duration::from_secs(20);
// url от yt-dlp живет часами, но повторный запуск процесса на каждый трек не нужен
const URL_TTL: Duration = Duration::from_secs(60 * 60);
// html-заглушка от github весит килобайты, живой бинарь заметно больше
const MIN_BINARY_BYTES: usize = 1024 * 1024;

struct CachedUrl {
    info: StreamInfo,
    at: Instant,
}

static URLS: OnceLock<Mutex<HashMap<(String, String), CachedUrl>>> = OnceLock::new();
// с cookie youtube отдает только opus, а m4a-селектору нужен mp4a: попытка падает
// всегда и стоит второго запуска процесса. помним отказ до смены сессии
const COOKIE_NO_M4A_TTL: Duration = Duration::from_secs(3600);
static COOKIE_NO_M4A: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
// один запуск yt-dlp на пару видео+качество
static INFLIGHT: OnceLock<Mutex<HashMap<(String, String), Arc<AsyncMutex<()>>>>> = OnceLock::new();
const INFLIGHT_MAX: usize = 200;
// трек, который трижды не отдался, не дергаем пять минут: иначе чанковый поток
// и обычная загрузка крутят yt-dlp по кругу минутами
static FAILS: OnceLock<Mutex<HashMap<(String, String), (u8, Instant)>>> = OnceLock::new();
const FAILS_MAX: u8 = 3;
const FAILS_WINDOW: Duration = Duration::from_secs(300);

fn fails() -> &'static Mutex<HashMap<(String, String), (u8, Instant)>> {
    FAILS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn note_failure(key: &(String, String)) {
    let Ok(mut guard) = fails().lock() else {
        return;
    };
    let entry = guard.entry(key.clone()).or_insert((0, Instant::now()));
    entry.0 = entry.0.saturating_add(1);
    entry.1 = Instant::now();
    if entry.0 == FAILS_MAX {
        log::warn!(
            "[ytmusic] {}: yt-dlp не отдает трек, пауза {} с",
            key.0,
            FAILS_WINDOW.as_secs()
        );
    }
}

fn note_success(key: &(String, String)) {
    if let Ok(mut guard) = fails().lock() {
        guard.remove(key);
    }
}

fn cooling(key: &(String, String)) -> bool {
    let Ok(mut guard) = fails().lock() else {
        return false;
    };
    let Some((count, at)) = guard.get(key).copied() else {
        return false;
    };
    if count == 0 {
        return false;
    }
    if at.elapsed() > FAILS_WINDOW {
        guard.remove(key);
        return false;
    }
    count >= FAILS_MAX
}

fn inflight() -> &'static Mutex<HashMap<(String, String), Arc<AsyncMutex<()>>>> {
    INFLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_for(key: &(String, String)) -> Arc<AsyncMutex<()>> {
    let Ok(mut guard) = inflight().lock() else {
        return Arc::new(AsyncMutex::new(()));
    };
    if guard.len() > INFLIGHT_MAX {
        guard.retain(|_, lock| Arc::strong_count(lock) > 1);
    }
    guard
        .entry(key.clone())
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone()
}

fn urls() -> &'static Mutex<HashMap<(String, String), CachedUrl>> {
    URLS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cookie_no_m4a() -> bool {
    let Ok(mut guard) = COOKIE_NO_M4A.get_or_init(|| Mutex::new(None)).lock() else {
        return false;
    };
    match *guard {
        Some(at) if at.elapsed() <= COOKIE_NO_M4A_TTL => true,
        Some(_) => {
            *guard = None;
            false
        }
        None => false,
    }
}

fn note_cookie_no_m4a() {
    if let Ok(mut guard) = COOKIE_NO_M4A.get_or_init(|| Mutex::new(None)).lock() {
        *guard = Some(Instant::now());
    }
}

fn cached_url(video_id: &str, quality: AudioQuality) -> Option<StreamInfo> {
    let key = (video_id.to_string(), format!("{quality:?}"));
    let mut guard = urls().lock().ok()?;
    let cached = guard.get(&key)?;
    if cached.at.elapsed() > URL_TTL
        || !crate::api::core::stream::url_alive(&cached.info, crate::api::core::stream::now_ms())
    {
        guard.remove(&key);
        return None;
    }
    Some(cached.info.clone())
}

fn store_url(video_id: &str, quality: AudioQuality, info: &StreamInfo) {
    let Ok(mut guard) = urls().lock() else {
        return;
    };
    guard.retain(|_, cached| cached.at.elapsed() <= URL_TTL);
    guard.insert(
        (video_id.to_string(), format!("{quality:?}")),
        CachedUrl {
            info: info.clone(),
            at: Instant::now(),
        },
    );
}

pub fn init(dir: PathBuf) {
    let _ = TOOLS_DIR.set(dir);
}

fn exe_name() -> &'static str {
    if cfg!(windows) {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    }
}

fn tools_dir() -> Option<&'static PathBuf> {
    TOOLS_DIR.get()
}

fn is_usable(path: &std::path::Path) -> bool {
    std::fs::metadata(path)
        .map(|meta| meta.is_file() && meta.len() >= MIN_BINARY_BYTES as u64)
        .unwrap_or(false)
}

pub fn binary() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("AETHER_YTDLP") {
        let path = PathBuf::from(path);
        if is_usable(&path) {
            return Some(path);
        }
    }
    if let Some(dir) = tools_dir() {
        let path = dir.join(exe_name());
        if is_usable(&path) {
            return Some(path);
        }
    }
    which()
}

// where/which запускает процесс и читает диск: в async-пути это только через blocking
async fn binary_async() -> Option<PathBuf> {
    tokio::task::spawn_blocking(binary).await.ok().flatten()
}

fn which() -> Option<PathBuf> {
    let program = if cfg!(windows) { "where" } else { "which" };
    let output = std::process::Command::new(program)
        .arg("yt-dlp")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(PathBuf::from)
        .find(|path| is_usable(path))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YtDlpStatus {
    pub installed: bool,
    pub path: Option<String>,
    // версия из --version: по ней видно, живой ли бинарь и когда обновлялся
    pub version: Option<String>,
}

// поиск и --version могут запускать внешний процесс, поэтому кэшируем ответ
static STATUS_CACHE: OnceLock<Mutex<Option<(YtDlpStatus, Instant)>>> = OnceLock::new();
const STATUS_TTL: Duration = Duration::from_secs(60);

// версию спрашиваем у самого бинаря: файл на диске может быть html-заглушкой
fn version_of(path: &std::path::Path) -> Option<String> {
    let mut command = std::process::Command::new(path);
    command.arg("--version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.lines().next()?.trim();
    (!line.is_empty()).then(|| line.to_string())
}

pub fn status() -> YtDlpStatus {
    if let Ok(guard) = STATUS_CACHE.get_or_init(|| Mutex::new(None)).lock() {
        if let Some((cached, at)) = guard.as_ref() {
            if at.elapsed() < STATUS_TTL {
                return cached.clone();
            }
        }
    }
    let path = binary();
    let version = path.as_deref().and_then(version_of);
    let status = YtDlpStatus {
        installed: path.is_some(),
        path: path.map(|path| path.display().to_string()),
        version,
    };
    if let Ok(mut guard) = STATUS_CACHE.get_or_init(|| Mutex::new(None)).lock() {
        *guard = Some((status.clone(), Instant::now()));
    }
    status
}

pub async fn ensure_installed() -> Result<PathBuf, String> {
    if let Some(path) = binary_async().await {
        return Ok(path);
    }
    install(false).await
}

// обновление поверх старого бинаря: youtube меняет клиентов, старый yt-dlp перестает
// разбирать поток, и обновление возвращает воспроизведение без релиза приложения
pub async fn update() -> Result<PathBuf, String> {
    install(true).await
}

static INSTALL: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static INSTALL_FAIL: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
const INSTALL_FAIL_COOLDOWN: Duration = Duration::from_secs(30);

async fn install(updating: bool) -> Result<PathBuf, String> {
    // параллельные резолвы не должны качать один бинарь в тот же путь
    let lock = INSTALL.get_or_init(|| tokio::sync::Mutex::new(()));
    let _guard = lock.lock().await;
    if !updating {
        if let Some(path) = binary_async().await {
            return Ok(path);
        }
        let cooling = INSTALL_FAIL
            .get_or_init(|| Mutex::new(None))
            .lock()
            .ok()
            .and_then(|at| *at)
            .is_some_and(|at| at.elapsed() < INSTALL_FAIL_COOLDOWN);
        if cooling {
            return Err("yt-dlp: прошлая установка не удалась, пробую позже".into());
        }
    }
    let result = install_locked(updating).await;
    if let Ok(mut fail) = INSTALL_FAIL.get_or_init(|| Mutex::new(None)).lock() {
        *fail = if result.is_err() && !updating {
            Some(Instant::now())
        } else {
            None
        };
    }
    result
}

async fn install_locked(updating: bool) -> Result<PathBuf, String> {
    let dir = tools_dir().ok_or("каталог инструментов не задан")?;
    tokio::fs::create_dir_all(dir)
        .await
        .map_err(|err| format!("tools dir: {err}"))?;
    let target = dir.join(exe_name());
    let url = if cfg!(windows) {
        "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"
    } else {
        "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp"
    };

    let resp = http()
        .get(url)
        // wreq по умолчанию не ходит по редиректам: github отдает 302 на
        // release-assets, без политики скачивание падает на первом же ответе
        .redirect(Policy::limited(10))
        // бинарь ~18 мб: общий таймаут клиента в 10 секунд его не пропустит
        .timeout(Duration::from_secs(180))
        .send()
        .await
        .map_err(|err| format!("скачать yt-dlp: {err}"))?;

    let status = resp.status();
    if !status.is_success() {
        let err = format!("скачать yt-dlp: http {status}");
        log::warn!("[ytmusic] {err}");
        return Err(err);
    }
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes = resp
        .bytes()
        .await
        .map_err(|err| format!("yt-dlp body: {err}"))?;
    if content_type.contains("text/html") {
        let err = format!(
            "скачать yt-dlp: github вернул html вместо файла ({} байт), проверь прокси",
            bytes.len()
        );
        log::warn!("[ytmusic] {err}");
        return Err(err);
    }
    if bytes.len() < MIN_BINARY_BYTES {
        let err = format!("yt-dlp подозрительно мал: {} байт", bytes.len());
        log::warn!("[ytmusic] {err}");
        return Err(err);
    }
    tokio::fs::write(&target, &bytes)
        .await
        .map_err(|err| format!("записать yt-dlp: {err}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755));
    }
    if let Ok(mut guard) = STATUS_CACHE.get_or_init(|| Mutex::new(None)).lock() {
        *guard = None;
    }
    log::info!(
        "[ytmusic] yt-dlp {}: {}",
        if updating { "обновлен" } else { "установлен" },
        target.display()
    );
    Ok(target)
}

fn selector(quality: AudioQuality) -> &'static str {
    // только m4a: webm/opus symphonia не разбирает, а bestaudio на youtube это
    // как раз opus. лучше честная ошибка, чем тишина на декодере
    match quality {
        AudioQuality::Best => "bestaudio[acodec^=mp4a]",
        AudioQuality::High => "bestaudio[acodec^=mp4a][abr<=160]/bestaudio[acodec^=mp4a]",
        AudioQuality::Medium => "bestaudio[acodec^=mp4a][abr<=128]/bestaudio[acodec^=mp4a]",
        AudioQuality::Low => "bestaudio[acodec^=mp4a][abr<=64]/bestaudio[acodec^=mp4a]",
    }
}

static COOKIE_SEQ: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

// временный файл cookie: удаляется сам, в том числе на раннем выходе по ошибке
struct CookiesFile {
    path: PathBuf,
    removed: bool,
}

impl CookiesFile {
    async fn remove(mut self) {
        if tokio::fs::remove_file(&self.path).await.is_err() {
            let _ = std::fs::remove_file(&self.path);
        }
        self.removed = true;
    }
}

impl Drop for CookiesFile {
    fn drop(&mut self) {
        // отмена future или паника: асинхронно удалить уже нельзя, чистим синхронно
        if !self.removed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

// cookie для yt-dlp кладем во временный файл, а не в аргументы: командную
// строку процесса видит любой процесс пользователя, а файл удаляем после запуска
async fn cookies_file(cookie: &str) -> Option<CookiesFile> {
    let dir = tools_dir()?;
    write_cookies_file(dir, cookie).await
}

async fn write_cookies_file(dir: &std::path::Path, cookie: &str) -> Option<CookiesFile> {
    let path = dir.join(format!(
        "cookies-{}-{}.txt",
        std::process::id(),
        COOKIE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let expires = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() + 3600)
        .unwrap_or(0);
    let mut text = String::from("# Netscape HTTP Cookie File\n");
    for pair in cookie.split(';') {
        let Some((name, value)) = pair.trim().split_once('=') else {
            continue;
        };
        let (name, value) = (name.trim(), value.trim());
        if name.is_empty() || value.is_empty() {
            continue;
        }
        text.push_str(&format!(
            ".youtube.com\tTRUE\t/\tTRUE\t{expires}\t{name}\t{value}\n"
        ));
    }
    tokio::fs::write(&path, text).await.ok()?;
    Some(CookiesFile { path, removed: false })
}

pub fn invalidate(video_id: &str, quality: AudioQuality) {
    if let Ok(mut guard) = urls().lock() {
        guard.remove(&(video_id.to_string(), format!("{quality:?}")));
    }
}

// сменилась сессия youtube: url, отказы и паузы к ней не относятся
pub fn reset_state() {
    if let Ok(mut guard) = urls().lock() {
        guard.clear();
    }
    if let Ok(mut guard) = fails().lock() {
        guard.clear();
    }
    if let Ok(mut guard) = COOKIE_NO_M4A.get_or_init(|| Mutex::new(None)).lock() {
        *guard = None;
    }
}

pub async fn resolve(video_id: &str, quality: AudioQuality) -> Result<StreamInfo, StreamError> {
    // в builtin внешний yt-dlp ходил бы через мост полными запросами и зависал на лимите:
    // в этом режиме остаёмся на innertube + нашем ranged-загрузчике
    if crate::bypass::is_bypass_active() {
        return Err(StreamError::other(
            "yt-dlp отключён в режиме встроенного обхода: поток не отдал innertube",
        ));
    }
    if let Some(info) = cached_url(video_id, quality) {
        return Ok(info);
    }
    let started = Instant::now();
    // один запуск процесса на пару видео+качество: параллельные вызовы ждут
    // и берут готовый url, а не поднимают три yt-dlp и три локальных прокси
    let key = (video_id.to_string(), format!("{quality:?}"));
    // трек только что трижды не отдался: не запускаем процесс снова
    if cooling(&key) {
        return Err(StreamError::other("yt-dlp недавно не отдал поток"));
    }
    let lock = lock_for(&key);
    let _guard = lock.lock().await;
    if let Some(info) = cached_url(video_id, quality) {
        return Ok(info);
    }
    let binary = match binary_async().await {
        Some(path) => path,
        None => match ensure_installed().await {
            Ok(path) => path,
            Err(err) => {
                log::warn!("[ytmusic] yt-dlp не установлен: {err}");
                return Err(StreamError::other(format!("yt-dlp: {err}")));
            }
        },
    };

    let url = format!("https://music.youtube.com/watch?v={video_id}");
    let configured = effective_proxy();
    // yt-dlp резолвит имена системным dns, а он может отдавать подмененный ip.
    // если своего прокси нет, поднимаем локальный и ведем yt-dlp через doh и
    // маршрут приложения, которым уже ходят остальные запросы
    let local = if configured.is_none() {
        match super::local_proxy::shared().await {
            Ok(url) => {
                log::info!(
                    "[ytmusic] {video_id} ({quality:?}): yt-dlp через локальный прокси {url}"
                );
                Some(url)
            }
            Err(err) => {
                log::warn!("[ytmusic] локальный прокси не поднялся: {err}");
                None
            }
        }
    } else {
        None
    };

    // возрастной фильтр youtube отдает только авторизованному: отдаем те же
    // cookie, что уходят в запросах приложения. но с cookie youtube иногда
    // отдает только opus, и m4a-селектор не находит ничего: тогда повторяем
    // гостем, ему m4a отдается
    let cookies = match crate::api::ytmusic::auth::cookie_header() {
        Some(cookie) => cookies_file(&cookie).await,
        None => None,
    };

    let build = |with_cookies: bool| {
        let mut command = Command::new(&binary);
        command
            // urls вместо -g: за один запуск забираем и ссылку, и битрейт,
            // иначе карточка трека показывает 0 kbps
            .arg("--print")
            .arg("%(urls)s")
            .arg("--print")
            .arg("%(abr)s")
            .arg("-f")
            .arg(selector(quality))
            .arg("--no-playlist")
            .arg("--no-warnings")
            .arg("--ignore-config")
            .arg("--no-cache-dir")
            // не ждем дефолтные 20 секунд на каждой попытке
            .arg("--socket-timeout")
            .arg("10")
            .arg("--extractor-retries")
            .arg("1");
        if with_cookies {
            if let Some(cookies) = &cookies {
                command.arg("--cookies").arg(&cookies.path);
            }
        }
        if let Some(proxy) = &local {
            command.arg("--proxy").arg(proxy);
        } else if let Some(proxy) = configured.as_ref() {
            command.arg("--proxy").arg(proxy.url());
        }
        command
            .arg(&url)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.as_std_mut().creation_flags(CREATE_NO_WINDOW);
        }
        command
    };

    let result = async {
        let mut with_cookies = cookies.is_some() && !cookie_no_m4a();
        let mut tried_cookie = with_cookies;
        let output = loop {
            let mut command = build(with_cookies);
            let output = tokio::time::timeout(RUN_TIMEOUT, command.output())
                .await
                .map_err(|_| {
                    log::warn!("[ytmusic] yt-dlp не ответил за 20 секунд");
                    StreamError::other("yt-dlp не ответил за 20 секунд")
                })?
                .map_err(|err| StreamError::other(format!("yt-dlp: {err}")))?;
            if output.status.success() {
                break output;
            }
            let stderr = String::from_utf8_lossy(&output.stderr);
            // с cookie youtube не дал m4a: повторяем гостем, у него формат есть
            if with_cookies && stderr.contains("Requested format is not available") {
                log::info!("[ytmusic] {video_id}: с cookie нет m4a, повторяю гостем");
                note_cookie_no_m4a();
                with_cookies = false;
                continue;
            }
            // гость не дал формат: трек мог быть возрастным, тогда последняя попытка с cookie
            if !with_cookies && !tried_cookie && cookies.is_some() {
                log::info!("[ytmusic] {video_id}: гость не дал m4a, пробую с cookie");
                tried_cookie = true;
                with_cookies = true;
                continue;
            }
            let last = stderr
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .last()
                .unwrap_or("ошибка");
            log::warn!("[ytmusic] yt-dlp: {last}");
            note_failure(&key);
            return Err(StreamError::other(format!("yt-dlp: {last}")));
        };

        let stdout = String::from_utf8_lossy(&output.stdout);
        let url = stdout
            .lines()
            .map(str::trim)
            .find(|line| line.starts_with("http"))
            .ok_or_else(|| StreamError::other("yt-dlp не вернул url"))?;
        // второй --print печатает битрейт числом; пустая строка значит "неизвестно"
        let bitrate = stdout
            .lines()
            .map(str::trim)
            .filter_map(|line| line.parse::<f64>().ok())
            .last()
            .map(|value| value.round() as u32)
            .filter(|value| *value > 0);

        let expires_at_ms = crate::api::core::stream::url_expiry_ms(url);
        let info = StreamInfo {
            url: url.to_string(),
            genre: None,
            playback_count: None,
            preset: match bitrate {
                Some(kbps) => format!("aac_{kbps}k"),
                None => "yt-dlp".into(),
            },
            protocol: "progressive".into(),
            bitrate,
            content_length: None,
            quality,
            preview: false,
            expires_at_ms,
            itag: None,
            loudness_lufs: None,
        };
        store_url(video_id, quality, &info);
        note_success(&key);
        log::info!(
            "[ytmusic] {video_id} ({quality:?}): yt-dlp дал url за {:?}",
            started.elapsed()
        );
        Ok::<_, StreamError>(info)
    }
    .await;
    if let Some(cookies) = cookies {
        cookies.remove().await;
    }
    result
}

// саундклауд: запасной путь, когда api и anon не дали полного потока.
// сначала прямой mp3, потом hls только с aac: opus декодер не разберёт
const SC_SELECTOR: &str = "http_mp3_128/bestaudio[ext=mp3][protocol^=http][protocol!=http_dash_segments]/bestaudio[acodec^=mp4a]";
const SC_RUN_TIMEOUT: Duration = Duration::from_secs(12);

fn sc_cache_key(track_id: u64) -> String {
    format!("sc:{track_id}")
}

fn unusable_sc_url(url: &str) -> bool {
    let direct = url.starts_with("https://") || url.starts_with("http://");
    !direct
        || url.contains("/preview/")
        || url.contains("cf-preview-media")
        || url.contains("/playlist/0/30/")
}

pub async fn resolve_soundcloud(
    track_id: u64,
    quality: AudioQuality,
) -> Result<StreamInfo, StreamError> {
    if crate::bypass::is_bypass_active() {
        return Err(StreamError::other(
            "yt-dlp отключён в режиме встроенного обхода: поток не отдал саундклауд",
        ));
    }
    let video = sc_cache_key(track_id);
    if let Some(info) = cached_url(&video, quality) {
        return Ok(info);
    }
    let started = Instant::now();
    let key = (video.clone(), format!("{quality:?}"));
    if cooling(&key) {
        return Err(StreamError::other(
            "yt-dlp недавно не отдал поток саундклауда",
        ));
    }
    let lock = lock_for(&key);
    let _guard = lock.lock().await;
    if let Some(info) = cached_url(&video, quality) {
        return Ok(info);
    }
    let binary = match binary_async().await {
        Some(path) => path,
        None => match ensure_installed().await {
            Ok(path) => path,
            Err(err) => {
                log::warn!("[soundcloud] yt-dlp не установлен: {err}");
                return Err(StreamError::other(format!("yt-dlp: {err}")));
            }
        },
    };

    let link = format!("https://api.soundcloud.com/tracks/{track_id}");
    let configured = effective_proxy();
    // без своего прокси ведем процесс через локальный мост с doh, как youtube
    let local = if configured.is_none() {
        match super::local_proxy::shared().await {
            Ok(url) => {
                log::info!(
                    "[soundcloud] {track_id} ({quality:?}): yt-dlp через локальный прокси {url}"
                );
                Some(url)
            }
            Err(err) => {
                log::warn!("[soundcloud] локальный прокси не поднялся: {err}");
                None
            }
        }
    } else {
        None
    };

    let mut command = Command::new(&binary);
    command
        .arg("-f")
        .arg(SC_SELECTOR)
        .arg("-g")
        .arg("--no-playlist")
        .arg("--no-warnings")
        .arg("--ignore-config")
        .arg("--no-cache-dir")
        .arg("--socket-timeout")
        .arg("10")
        .arg("--extractor-retries")
        .arg("1");
    if let Some(proxy) = &local {
        command.arg("--proxy").arg(proxy);
    } else if let Some(proxy) = configured.as_ref() {
        command.arg("--proxy").arg(proxy.url());
    }
    command
        .arg("--")
        .arg(&link)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.as_std_mut().creation_flags(CREATE_NO_WINDOW);
    }

    let output = match tokio::time::timeout(SC_RUN_TIMEOUT, command.output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(err)) => {
            note_failure(&key);
            return Err(StreamError::other(format!("yt-dlp: {err}")));
        }
        Err(_) => {
            note_failure(&key);
            log::warn!(
                "[soundcloud] {track_id}: yt-dlp не ответил за {} с",
                SC_RUN_TIMEOUT.as_secs()
            );
            return Err(StreamError::other("yt-dlp не ответил вовремя"));
        }
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let last = stderr
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .last()
            .unwrap_or("ошибка");
        let last = truncate(last, 160);
        note_failure(&key);
        log::warn!("[soundcloud] {track_id}: yt-dlp: {last}");
        return Err(StreamError::other(format!("yt-dlp: {last}")));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let Some(found) = stdout.lines().map(str::trim).find(|line| !line.is_empty()) else {
        note_failure(&key);
        return Err(StreamError::other("yt-dlp не вернул url"));
    };
    if unusable_sc_url(found) {
        note_failure(&key);
        log::info!(
            "[soundcloud] {track_id}: yt-dlp вернул неполный поток, пропускаю"
        );
        return Err(StreamError::other("yt-dlp вернул превью или неполный поток"));
    }
    let hls = found.contains(".m3u8");
    let (protocol, preset, bitrate) = if hls {
        ("hls", "aac_ytdlp", None)
    } else {
        ("progressive", "mp3_ytdlp", Some(128))
    };
    let info = StreamInfo {
        url: found.to_string(),
        genre: None,
        playback_count: None,
        preset: preset.into(),
        protocol: protocol.into(),
        bitrate,
        content_length: None,
        quality,
        preview: false,
        expires_at_ms: crate::api::core::stream::url_expiry_ms(found),
        itag: None,
        loudness_lufs: None,
    };
    store_url(&video, quality, &info);
    note_success(&key);
    log::info!(
        "[soundcloud] {track_id} ({quality:?}): yt-dlp дал запасной url за {:?}",
        started.elapsed()
    );
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::{unusable_sc_url, write_cookies_file};

    #[tokio::test]
    async fn cookie_file_is_removed_after_launch() {
        let dir = std::env::temp_dir().join(format!(
            "aether-cookie-test-{}-{}",
            std::process::id(),
            super::COOKIE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let cookies = write_cookies_file(&dir, "SID=abc; HSID=def; =bad")
            .await
            .unwrap();
        let path = cookies.path.clone();
        let text = tokio::fs::read_to_string(&path).await.unwrap();
        assert!(text.contains(".youtube.com\tTRUE\t/\tTRUE\t"));
        assert!(text.contains("\tSID\tabc\n"));
        assert!(text.contains("\tHSID\tdef\n"));
        assert!(!text.contains("bad"));
        cookies.remove().await;
        assert!(!path.exists());

        // паника или отмена future не оставляют файл на диске
        let fallback = write_cookies_file(&dir, "SID=abc").await.unwrap();
        let fallback_path = fallback.path.clone();
        drop(fallback);
        assert!(!fallback_path.exists());
        let _ = tokio::fs::remove_dir(dir).await;
    }

    #[test]
    fn sc_fallback_accepts_only_full_urls() {
        assert!(!unusable_sc_url(
            "https://cf-media.sndcdn.com/abc.128.mp3?Expires=1700000000"
        ));
        // hls от yt-dlp это тоже полный поток: его разбирает наш hls-загрузчик
        assert!(!unusable_sc_url(
            "https://playback.media-streaming.soundcloud.cloud/abc/aac_160k/playlist.m3u8?token=x"
        ));
        assert!(unusable_sc_url("https://cf-media.sndcdn.com/preview/abc.mp3"));
        assert!(unusable_sc_url("https://cf-preview-media.sndcdn.com/abc.mp3"));
        assert!(unusable_sc_url("https://cf-hls-media.sndcdn.com/playlist/0/30/abc.m3u8"));
        assert!(unusable_sc_url("/tmp/local.mp3"));
        assert!(unusable_sc_url(""));
    }
}
