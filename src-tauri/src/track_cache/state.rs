use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufWriter};
use tokio::sync::{Mutex, Notify, Semaphore};

use crate::api::core::http as api_http;
use crate::api::core::quality::AudioQuality;
use crate::api::core::source::Source;
use crate::api::core::stream::{StreamFail, StreamInfo};
use crate::api::soundcloud::client;
use crate::track_cache::hls;
use crate::track_cache::http;
use crate::track_cache::stream_resolver::{
    classify_media_failure, CandidateOrigin, ResolvePurpose, ResolveRequest, StreamResolver,
};

const MIN_AUDIO_SIZE: u64 = 8192;
const AUDIO_SNIFF_LEN: usize = 16;
const STREAM_WRITE_BUFFER_SIZE: usize = 256 * 1024;
// запасной предел по числу треков: работает, пока фронт не прислал лимит в мб
const MAX_TEMP_TRACKS: usize = 500;
const MAX_PARALLEL_BULK: usize = 2;
// сколько трек защищен от вытеснения после последнего использования
const RECENT_TTL_SECS: u64 = 120;
const RECENT_MAX: usize = 16;
const WAIT_DOWNLOAD_SECS: u64 = 90;
// сколько трек не дергает уровень качества, который уже упал
const REFUSAL_TTL_SECS: u64 = 600;
// drm не пропадет, поэтому помним дольше; остальные причины могут сняться
const BLOCKED_TTL_SECS: u64 = 600;
const NO_FORMATS_TTL_SECS: u64 = 300;
// хост не отдал поток: свежий url может отдаться, поэтому пауза короткая
const UNREACHABLE_TTL_SECS: u64 = 120;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Priority {
    Playback,
    Background,
    Bulk,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkTrack {
    pub track_id: u64,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub source: Option<Source>,
    #[serde(default)]
    pub external_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkStatus {
    pub scope: String,
    pub phase: String,
    pub total: u32,
    pub done: u32,
    pub failed: u32,
    pub skipped: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackCacheEntry {
    pub track_id: u64,
    pub path: String,
    pub quality: String,
    pub preset: String,
    pub bitrate: Option<u32>,
    pub source: String,
    pub offline: bool,
    pub size: u64,
    pub duration_ms: Option<u64>,
    // в кэше 30-секундное превью, а не полный трек
    pub preview: bool,
    // прогрев для режима потока: в статистике и списках не показывается
    pub hidden: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureCachedResult {
    pub entry: TrackCacheEntry,
    pub stream: Option<StreamInfo>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheSizes {
    pub temp: u64,
    pub offline: u64,
}

#[derive(Clone, Serialize, Deserialize)]
struct TrackCacheMetadata {
    quality: String,
    preset: String,
    #[serde(default)]
    bitrate: Option<u32>,
    #[serde(default)]
    source: String,
    #[serde(default)]
    expected_duration_ms: Option<u64>,
    #[serde(default)]
    preview: bool,
    // прогрев режима потока: не показывается в ui и не считается в статистике
    #[serde(default)]
    hidden: bool,
}

// ошибка кэша с кодом: фронт не должен разбирать русский текст
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheError {
    pub code: &'static str,
    pub message: String,
}

impl CacheError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for CacheError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

// почему трек не отдается: причина живет в кэше, чтобы не долбить sc заново
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BlockReason {
    Encrypted,
    NoFormats,
    Geo,
    // хост не отдает поток: подпись url или сам файл. живет недолго,
    // свежий url может отдаться
    Unreachable,
}

struct BlockedEntry {
    reason: BlockReason,
    at: std::time::Instant,
    generation: u64,
    // смена прокси снимает отказ: трек мог быть закрыт по стране
    net: u64,
}

struct FetchError {
    code: &'static str,
    message: String,
    // уровень качества тут ни при чем: не режем его на следующую попытку
    downgrade: bool,
}

// ответ меньше килобайта это не трек: декодер получит пустоту, а кэш запишет
// битый файл. такие ответы считаем сетевой ошибкой и не сохраняем
const MIN_AUDIO_BYTES: usize = 1024;

// 403 и 401 это про подпись url, а не про полосу: понижать качество
// бессмысленно, свежий url того же уровня может отдаться
fn downgrade_allowed(message: &str) -> bool {
    !(message.contains("403")
        || message.contains("401")
        || message.contains("отменена")
        || message.contains("пустой ответ"))
}

struct ActiveDownload {
    notify: Arc<Notify>,
    result: Arc<Mutex<Option<Result<EnsureCachedResult, CacheError>>>>,
    // ошибку уже показал один из ожидающих: второй announce не нужен
    error_announced: Arc<AtomicBool>,
}

pub struct CacheRequest {
    pub track_id: u64,
    // источник и внешний id: у yt music числовой id это хэш, video id отдельно
    pub source: Option<Source>,
    pub external_id: Option<String>,
    pub quality: AudioQuality,
    pub expected_duration_ms: Option<u64>,
    pub offline: bool,
    pub priority: Priority,
    // можно ли сохранить превью: для bulk нет, это не полный трек
    pub allow_preview: bool,
    // прогрев режима потока: файл живет в temp, но в ui не показывается
    pub hidden: bool,
    // закешированное превью могло устареть: пробуем перекачать полный трек
    pub upgrade_preview: bool,
    // общий флаг отмены очереди: bulk останавливает уже начатые загрузки
    pub cancel: Option<Arc<AtomicBool>>,
}

struct DownloadedAudio {
    data: Bytes,
    stream: Option<StreamInfo>,
    preset: String,
    bitrate: Option<u32>,
    source: String,
    preview: bool,
    // длина из плейлиста: нужна превью, у fmp4 symphonia total не отдает
    duration_ms: Option<u64>,
}

#[derive(Clone)]
pub struct TrackCacheState {
    pub temp_dir: PathBuf,
    pub offline_dir: PathBuf,
    http: Arc<http::CacheHttp>,
    active: Arc<Mutex<HashMap<String, ActiveDownload>>>,
    // id активных загрузок без async-лока, чтобы eviction не зависел от него;
    // счетчик нужен, когда один трек качают в разных качествах
    active_ids: Arc<StdMutex<HashMap<u64, usize>>>,
    // недавно отданные плееру треки: их нельзя вытеснять
    recent: Arc<StdMutex<Vec<(u64, std::time::Instant)>>>,
    offline_locks: Arc<Mutex<HashMap<u64, Arc<Mutex<()>>>>>,
    bulk_limiter: Arc<Semaphore>,
    app_handle: Arc<StdMutex<Option<AppHandle>>>,
    bulk_status: Arc<StdMutex<Option<BulkStatus>>>,
    bulk_cancel: Arc<AtomicBool>,
    temp_limit_mb: Arc<AtomicU64>,
    // максимальный возраст временного файла в днях, 0 значит без ограничения по сроку
    temp_max_age_days: Arc<AtomicU64>,
    // трек плюс уровень, который для него не отдался: следующая попытка идет уровнем ниже
    refusals: Arc<StdMutex<HashMap<u64, (AudioQuality, std::time::Instant)>>>,
    // треки, которые sc не отдает: причина и срок, чтобы не ходить в сеть зря
    blocked: Arc<StdMutex<HashMap<u64, BlockedEntry>>>,
    // трек, который сейчас играет: вытеснение и ручная очистка его не трогают
    playing: Arc<StdMutex<Option<u64>>>,
    // трек, который сейчас реально запускают: чужие playback-загрузки отменяются
    playback_target: Arc<AtomicU64>,
    // растет при очистке кэша: загрузка, начатая до очистки, не должна записаться после
    generation: Arc<AtomicU64>,
    #[cfg(test)]
    download_starts: Arc<AtomicU64>,
    #[cfg(test)]
    download_pause_ms: Arc<AtomicU64>,
}

impl TrackCacheState {
    pub fn init(cache_root: PathBuf, offline_dir: PathBuf) -> Result<Self, String> {
        let temp_dir = cache_root.join("temp");
        std::fs::create_dir_all(&temp_dir).map_err(|e| format!("create temp cache: {e}"))?;
        std::fs::create_dir_all(&offline_dir).map_err(|e| format!("create offline cache: {e}"))?;

        let http = http::shared();

        Ok(Self {
            temp_dir,
            offline_dir,
            http,
            active: Arc::new(Mutex::new(HashMap::new())),
            active_ids: Arc::new(StdMutex::new(HashMap::new())),
            recent: Arc::new(StdMutex::new(Vec::new())),
            offline_locks: Arc::new(Mutex::new(HashMap::new())),
            bulk_limiter: Arc::new(Semaphore::new(MAX_PARALLEL_BULK)),
            app_handle: Arc::new(StdMutex::new(None)),
            bulk_status: Arc::new(StdMutex::new(None)),
            bulk_cancel: Arc::new(AtomicBool::new(false)),
            temp_limit_mb: Arc::new(AtomicU64::new(0)),
            temp_max_age_days: Arc::new(AtomicU64::new(0)),
            refusals: Arc::new(StdMutex::new(HashMap::new())),
            blocked: Arc::new(StdMutex::new(HashMap::new())),
            playing: Arc::new(StdMutex::new(None)),
            playback_target: Arc::new(AtomicU64::new(0)),
            generation: Arc::new(AtomicU64::new(0)),
            #[cfg(test)]
            download_starts: Arc::new(AtomicU64::new(0)),
            #[cfg(test)]
            download_pause_ms: Arc::new(AtomicU64::new(0)),
        })
    }

    // уборка после старта: трогаем только файлы, созданные до запуска процесса,
    // чтобы не удалить то, что уже успела записать новая сессия
    pub fn cleanup_stale(&self, before: SystemTime) {
        clear_stale_dir(&self.temp_dir, before);
        clear_stale_parts(&self.offline_dir, before);
        // частичный кэш не стираем по возрасту файла: только lru и срок доверия
        crate::track_cache::partial::cleanup();
    }

    // помечаем трек как используемый: вытеснение и очистка его не тронут
    pub fn touch(&self, track_id: u64) {
        if track_id == 0 {
            return;
        }
        let Ok(mut recent) = self.recent.lock() else {
            return;
        };
        let now = std::time::Instant::now();
        recent.retain(|(id, at)| {
            *id != track_id && now.duration_since(*at).as_secs() < RECENT_TTL_SECS
        });
        recent.push((track_id, now));
        if recent.len() > RECENT_MAX {
            let drop_count = recent.len() - RECENT_MAX;
            recent.drain(0..drop_count);
        }
    }

    fn is_recent(&self, track_id: u64) -> bool {
        let Ok(mut recent) = self.recent.lock() else {
            return false;
        };
        let now = std::time::Instant::now();
        recent.retain(|(_, at)| now.duration_since(*at).as_secs() < RECENT_TTL_SECS);
        recent.iter().any(|(id, _)| *id == track_id)
    }

    fn is_active(&self, track_id: u64) -> bool {
        self.active_ids
            .lock()
            .map(|ids| ids.get(&track_id).is_some_and(|count| *count > 0))
            .unwrap_or(false)
    }

    // пин текущего трека: даже после RECENT_TTL его нельзя вытеснять и удалять
    pub fn set_playing(&self, track_id: Option<u64>) {
        if let Ok(mut slot) = self.playing.lock() {
            *slot = track_id.filter(|id| *id != 0);
        }
        self.set_playback_target(track_id);
    }

    // цель реального запуска: загрузки других треков видят смену и прекращают качать
    pub fn set_playback_target(&self, track_id: Option<u64>) {
        let target = track_id.filter(|id| *id != 0);
        self.playback_target
            .store(target.unwrap_or(0), Ordering::Relaxed);
        // смена цели отменяет прогрев других треков, текущий поток не трогаем
        crate::track_cache::prefetch_scheduler::set_generation(target);
    }

    pub(crate) fn is_playback_target(&self, track_id: u64) -> bool {
        self.playback_target.load(Ordering::Relaxed) == track_id
    }

    fn is_playing(&self, track_id: u64) -> bool {
        self.playing
            .lock()
            .map(|slot| *slot == Some(track_id))
            .unwrap_or(false)
    }

    fn mark_active(&self, track_id: u64, active: bool) {
        if let Ok(mut ids) = self.active_ids.lock() {
            if active {
                *ids.entry(track_id).or_insert(0) += 1;
            } else if let Some(count) = ids.get_mut(&track_id) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    ids.remove(&track_id);
                }
            }
        }
    }

    async fn offline_lock(&self, track_id: u64) -> Arc<Mutex<()>> {
        self.offline_locks
            .lock()
            .await
            .entry(track_id)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub fn set_app_handle(&mut self, handle: AppHandle) {
        *self.app_handle.lock().unwrap_or_else(|e| e.into_inner()) = Some(handle);
    }

    fn emit(&self, event: &str, payload: serde_json::Value) {
        if let Some(app) = self.app_handle.lock().ok().and_then(|g| g.clone()) {
            let _ = app.emit(event, payload);
        }
    }

    pub(crate) fn emit_event(&self, event: &str, payload: serde_json::Value) {
        self.emit(event, payload);
    }

    fn announce_changed(&self, track_id: u64, offline: bool) {
        self.emit(
            "track:cache-changed",
            serde_json::json!({
                "trackId": track_id,
                "offline": offline,
            }),
        );
    }

    pub(crate) fn progress_emitter(
        &self,
        track_id: u64,
        source: &'static str,
        hidden: bool,
    ) -> impl Fn(f64) + Send + Sync {
        let app = self.app_handle.lock().ok().and_then(|g| g.clone());
        let last = Arc::new(AtomicU32::new(0));
        move |progress| {
            // скрытый прогрев не показываем ни в статистике, ни в прогрессе
            if hidden {
                return;
            }
            let Some(app) = app.as_ref() else {
                return;
            };
            let percent = (progress.clamp(0.0, 1.0) * 100.0) as u32;
            if last.fetch_max(percent, Ordering::Relaxed) >= percent {
                return;
            }
            let _ = app.emit(
                "track:download-progress",
                serde_json::json!({
                    "trackId": track_id,
                    "progress": progress,
                    "source": source,
                }),
            );
        }
    }

    pub fn get_cache_path(&self, track_id: u64) -> Option<String> {
        self.get_entry(track_id).map(|e| e.path)
    }

    pub fn get_cache_entry(&self, track_id: u64) -> Option<TrackCacheEntry> {
        self.get_entry(track_id)
    }

    pub fn is_cached(&self, track_id: u64) -> bool {
        self.get_entry(track_id).is_some()
    }

    fn get_entry(&self, track_id: u64) -> Option<TrackCacheEntry> {
        let name = file_name(track_id);
        let offline = self.offline_dir.join(&name);
        if is_valid_file(&offline) {
            return Some(self.entry_at(track_id, &offline, true));
        }
        let temp = self.temp_dir.join(&name);
        if is_valid_file(&temp) {
            return Some(self.entry_at(track_id, &temp, false));
        }
        None
    }

    fn entry_at(&self, track_id: u64, path: &Path, offline: bool) -> TrackCacheEntry {
        let meta = read_metadata(path);
        let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        let preview = meta.as_ref().map(|m| m.preview).unwrap_or(false);
        let hidden = meta.as_ref().map(|m| m.hidden).unwrap_or(false);
        let duration_ms = meta.as_ref().and_then(|m| m.expected_duration_ms);
        TrackCacheEntry {
            track_id,
            path: path.to_string_lossy().into_owned(),
            quality: meta
                .as_ref()
                .map(|m| m.quality.clone())
                .unwrap_or_else(|| AudioQuality::Best.label().to_string()),
            preset: meta.as_ref().map(|m| m.preset.clone()).unwrap_or_default(),
            bitrate: meta.as_ref().and_then(|m| m.bitrate),
            source: meta
                .as_ref()
                .map(|m| m.source.clone())
                .unwrap_or_default(),
            // превью не считается сохраненным в offline, даже если файл лежит там
            offline: offline && !preview,
            size,
            duration_ms,
            preview,
            hidden,
        }
    }

    pub async fn ensure_cached(
        &self,
        req: CacheRequest,
    ) -> Result<EnsureCachedResult, CacheError> {
        let track_id = req.track_id;
        let wanted = self.allowed_quality(track_id, req.quality);

        if let Some(entry) = self.get_entry(track_id) {
            // offline копия играет всегда, даже если качество ниже текущей настройки
            if entry.offline {
                // явно просят сохранить выше качеством: пробуем, но игру не срываем
                if req.offline && !cached_satisfies(&entry, wanted) {
                    match self.download_shared(&req, wanted).await {
                        Ok(upgraded) => return Ok(upgraded),
                        Err(err) => {
                            log::info!(
                                "[cache] {track_id}: апгрейд offline не вышел ({err}), играю что есть"
                            );
                        }
                    }
                }
                self.mark_played(track_id);
                self.touch(track_id);
                return self
                    .finish_ready(
                        &req,
                        EnsureCachedResult {
                            entry,
                            stream: None,
                        },
                    )
                    .await;
            }

            // закешированное превью могло устареть: трек уже отдают целиком
            if entry.preview && req.upgrade_preview && preview_is_stale(&entry) {
                if let Ok(upgraded) = self.download_shared(&req, wanted).await {
                    return Ok(upgraded);
                }
            }

            if cached_satisfies(&entry, wanted) {
                // bulk просит сохранить насовсем: из кэша с превью полный трек не сделать
                if req.offline && entry.preview && !req.allow_preview {
                    return Err(preview_only_error(track_id));
                }
                // превью не переносим в offline: там должен лежать полный трек
                if req.offline && !entry.preview {
                    match self.move_to_offline(track_id).await {
                        Ok(entry) => {
                            return self
                                .finish_ready(
                                    &req,
                                    EnsureCachedResult {
                                        entry,
                                        stream: None,
                                    },
                                )
                                .await
                        }
                        Err(err) => {
                            // файл уже есть: лучше играть его, чем сорвать воспроизведение
                            log::info!(
                                "[cache] {track_id}: offline копия не вышла ({err}), играю temp"
                            );
                            return self
                                .finish_ready(
                                    &req,
                                    EnsureCachedResult {
                                        entry,
                                        stream: None,
                                    },
                                )
                                .await;
                        }
                    }
                }
                self.mark_played(track_id);
                self.touch(track_id);
                return self
                    .finish_ready(
                        &req,
                        EnsureCachedResult {
                            entry,
                            stream: None,
                        },
                    )
                    .await;
            }
        }

        self.download_shared(&req, wanted).await
    }

    // один полет на трек, источник, external id и желаемое качество;
    // preview/hidden/offline применяются каждым ожидающим к общему результату
    async fn download_shared(
        &self,
        req: &CacheRequest,
        wanted: AudioQuality,
    ) -> Result<EnsureCachedResult, CacheError> {
        let track_id = req.track_id;
        let key = active_key(req, wanted);
        for attempt in 0..2 {
            let mut active = self.active.lock().await;
            if let Some(existing) = active.get(&key) {
                let notify = existing.notify.clone();
                let result_slot = existing.result.clone();
                let error_announced = existing.error_announced.clone();
                drop(active);
                let notified = notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                let mut result = result_slot.lock().await.clone();
                if result.is_none() {
                    // лидер мог зависнуть на сети, ждем не бесконечно
                    if tokio::time::timeout(Duration::from_secs(WAIT_DOWNLOAD_SECS), notified)
                        .await
                        .is_err()
                    {
                        if !req.hidden && !error_announced.swap(true, Ordering::AcqRel) {
                            self.announce_changed(track_id, false);
                        }
                        return self.existing_or_err(
                            track_id,
                            "timeout",
                            "ожидание загрузки истекло",
                        );
                    }
                    result = result_slot.lock().await.clone();
                }
                let Some(result) = result else {
                    if !req.hidden && !error_announced.swap(true, Ordering::AcqRel) {
                        self.announce_changed(track_id, false);
                    }
                    return self.existing_or_err(
                        track_id,
                        "io",
                        "download finished without result",
                    );
                };
                // отмена bulk-лидера или его запрет превью не должны ломать
                // ожидающего, который просил полный поток или умеет принять превью
                if attempt == 0 {
                    if let Err(err) = &result {
                        if should_retry_shared(req, err) {
                            continue;
                        }
                    }
                }
                return self.finish_shared(req, result, &error_announced).await;
            }

            let notify = Arc::new(Notify::new());
            let result_slot: Arc<Mutex<Option<Result<EnsureCachedResult, CacheError>>>> =
                Arc::new(Mutex::new(None));
            let error_announced = Arc::new(AtomicBool::new(false));
            active.insert(
                key.clone(),
                ActiveDownload {
                    notify: notify.clone(),
                    result: result_slot.clone(),
                    error_announced: error_announced.clone(),
                },
            );
            drop(active);
            self.mark_active(track_id, true);

            let raw = self.download_and_store(req).await;
            let result = self.finish_shared(req, raw, &error_announced).await;

            // сначала убираем ключ, потом публикуем результат: ожидающий,
            // увидевший отмену/запрет превью лидера, не должен снова попасть
            // в тот же завершенный полет и обязан начать новую загрузку
            self.active.lock().await.remove(&key);
            {
                let mut slot = result_slot.lock().await;
                *slot = Some(result.clone());
            }
            notify.notify_waiters();
            self.mark_active(track_id, false);
            return result;
        }
        unreachable!("shared download retries at most once")
    }

    async fn finish_shared(
        &self,
        req: &CacheRequest,
        result: Result<EnsureCachedResult, CacheError>,
        error_announced: &AtomicBool,
    ) -> Result<EnsureCachedResult, CacheError> {
        let result = match result {
            Ok(ready) => self.finish_ready(req, ready).await,
            Err(err) => Err(err),
        };
        if result.is_err() && !req.hidden && !error_announced.swap(true, Ordering::AcqRel) {
            // ошибка/отмена: фронт уберет застрявший прогресс и недокешированный трек
            self.announce_changed(req.track_id, false);
        }
        result
    }

    async fn finish_ready(
        &self,
        req: &CacheRequest,
        mut ready: EnsureCachedResult,
    ) -> Result<EnsureCachedResult, CacheError> {
        if ready.entry.preview && !req.allow_preview {
            return Err(preview_only_error(req.track_id));
        }
        if req.offline && !ready.entry.offline && !ready.entry.preview {
            match self.move_to_offline(req.track_id).await {
                Ok(entry) => {
                    ready = EnsureCachedResult {
                        entry,
                        stream: None,
                    }
                }
                Err(err) => {
                    // файл уже есть: лучше играть его, чем сорвать воспроизведение
                    log::info!(
                        "[cache] {}: offline копия не вышла ({err}), играю temp",
                        req.track_id
                    );
                }
            }
        }
        if !req.hidden && ready.entry.hidden {
            if let Some(entry) = self.reveal_hidden(req.track_id, &ready.entry)? {
                ready.entry = entry;
            }
        }
        Ok(ready)
    }

    fn reveal_hidden(
        &self,
        track_id: u64,
        entry: &TrackCacheEntry,
    ) -> Result<Option<TrackCacheEntry>, CacheError> {
        if !entry.hidden {
            return Ok(None);
        }
        let path = Path::new(&entry.path);
        let mut meta = read_metadata(path)
            .ok_or_else(|| CacheError::new("io", "нет метаданных скрытого кэша"))?;
        if meta.hidden {
            meta.hidden = false;
            write_metadata(path, &meta);
        }
        let updated = self.entry_at(track_id, path, entry.offline);
        if updated.hidden {
            return Err(CacheError::new("io", "не удалось снять скрытую метку кэша"));
        }
        self.announce_changed(track_id, updated.offline);
        Ok(Some(updated))
    }

    // уровень, который упал для трека, не дергаем 10 минут: сразу идем ниже
    fn allowed_quality(&self, track_id: u64, wanted: AudioQuality) -> AudioQuality {
        let Ok(mut refusals) = self.refusals.lock() else {
            return wanted;
        };
        let now = std::time::Instant::now();
        refusals.retain(|_, (_, at)| now.duration_since(*at).as_secs() < REFUSAL_TTL_SECS);
        refusals
            .get(&track_id)
            .map_or(wanted, |(failed, _)| capped(wanted, Some(*failed)))
    }

    fn note_refusal(&self, track_id: u64, quality: AudioQuality) {
        if quality == AudioQuality::Low {
            return;
        }
        if let Ok(mut refusals) = self.refusals.lock() {
            refusals.insert(track_id, (quality, std::time::Instant::now()));
        }
    }

    fn clear_refusal(&self, track_id: u64) {
        if let Ok(mut refusals) = self.refusals.lock() {
            refusals.remove(&track_id);
        }
    }

    // трек уже признан неиграбельным: не тратим на него запрос, пока причина не снялась
    fn blocked_reason(&self, track_id: u64) -> Option<BlockReason> {
        let Ok(mut map) = self.blocked.lock() else {
            return None;
        };
        let generation = client::auth_generation();
        let net = api_http::net_generation();
        let now = std::time::Instant::now();
        map.retain(|_, entry| {
            entry.generation == generation
                && entry.net == net
                && now.duration_since(entry.at).as_secs() < block_ttl(entry.reason)
        });
        map.get(&track_id).map(|entry| entry.reason)
    }

    fn note_blocked(&self, track_id: u64, reason: BlockReason) {
        let Ok(mut map) = self.blocked.lock() else {
            return;
        };
        let inserted = map
            .insert(
                track_id,
                BlockedEntry {
                    reason,
                    at: std::time::Instant::now(),
                    generation: client::auth_generation(),
                    net: api_http::net_generation(),
                },
            )
            .is_none();
        drop(map);
        if inserted {
            log::info!(
                "[cache] {track_id}: неиграбелен ({}), не дергаем {} с",
                block_label(reason),
                block_ttl(reason)
            );
        }
    }

    fn clear_blocked(&self, track_id: u64) {
        if let Ok(mut map) = self.blocked.lock() {
            map.remove(&track_id);
        }
    }

    // обновление yt-dlp: старые отказы и паузы качества больше не актуальны
    pub fn clear_transient_state(&self) {
        if let Ok(mut map) = self.blocked.lock() {
            map.clear();
        }
        if let Ok(mut map) = self.refusals.lock() {
            map.clear();
        }
    }

    // если скачать не вышло, но файл уже есть, играем его вместо ошибки
    fn existing_or_err(
        &self,
        track_id: u64,
        code: &'static str,
        err: &str,
    ) -> Result<EnsureCachedResult, CacheError> {
        match self.get_entry(track_id) {
            Some(entry) => Ok(EnsureCachedResult {
                entry,
                stream: None,
            }),
            None => Err(CacheError::new(code, format!("{err} (трек {track_id})"))),
        }
    }

    async fn download_and_store(
        &self,
        req: &CacheRequest,
    ) -> Result<EnsureCachedResult, CacheError> {
        #[cfg(test)]
        {
            self.download_starts.fetch_add(1, Ordering::Relaxed);
            let pause = self.download_pause_ms.load(Ordering::Relaxed);
            if pause > 0 {
                tokio::time::sleep(Duration::from_millis(pause)).await;
            }
        }
        // очистка кэша во время загрузки должна отменить запись результата
        let generation = self.generation.load(Ordering::Relaxed);
        let quality = self.allowed_quality(req.track_id, req.quality);
        let downloaded = match self.fetch_audio(req, quality).await
        {
            Ok(downloaded) => {
                // пустой ответ хоста не кэшируем: декодер получит ноль байт
                if downloaded.data.len() < MIN_AUDIO_BYTES {
                    log::warn!(
                        "[cache] {}: пустой ответ {} байт",
                        req.track_id,
                        downloaded.data.len()
                    );
                    return Err(CacheError::new(
                        "network",
                        format!("пустой ответ: {} байт", downloaded.data.len()),
                    ));
                }
                self.clear_refusal(req.track_id);
                downloaded
            }
            Err(err) => {
                // уровень упал: следующая попытка пойдет ниже и не будет ждать таймаутов
                if err.downgrade {
                    self.note_refusal(req.track_id, quality);
                }
                // локальная копия лучше ошибки: сеть могла отвалиться
                if let Some(entry) = self.get_entry(req.track_id) {
                    if cached_playable(&entry) && (req.allow_preview || !entry.preview) {
                        log::info!("[cache] {} fetch failed, играем из кэша", req.track_id);
                        return Ok(EnsureCachedResult {
                            entry,
                            stream: None,
                        });
                    }
                }
                return Err(CacheError::new(err.code, err.message));
            }
        };

        // bulk сохраняет насовсем: 30 секунд превью туда нельзя, иначе
        // офлайн-копия трека окажется обрезанной
        if downloaded.preview && !req.allow_preview {
            return Err(CacheError::new(
                "preview_only",
                format!(
                    "только 30-секундное превью, полный трек недоступен (трек {})",
                    req.track_id
                ),
            ));
        }

        // превью: длина из плейлиста, иначе оценка по размеру и битрейту,
        // иначе полоса и seek будут считать превью полным треком
        let expected_duration_ms = if downloaded.preview {
            downloaded
                .duration_ms
                .or_else(|| preview_duration_ms(&downloaded))
        } else {
            req.expected_duration_ms
        };

        // если копия уже лежит в offline, обновляем ее же: иначе апгрейд качества
        // каждый раз качал бы трек заново поверх более старой offline версии
        let existing_offline =
            !downloaded.preview && is_valid_file(&self.offline_dir.join(file_name(req.track_id)));
        let offline = (req.offline || existing_offline) && !downloaded.preview;
        let entry = match self
            .store(
                req.track_id,
                &downloaded,
                quality,
                expected_duration_ms,
                offline,
                req.hidden,
                generation,
            )
            .await
        {
            Ok(entry) => entry,
            Err(err) => {
                // запись не удалась, но старая копия могла остаться на диске
                if let Some(entry) = self.get_entry(req.track_id) {
                    if req.allow_preview || !entry.preview {
                        log::info!(
                            "[cache] {} не записался ({err}), играю что есть",
                            req.track_id
                        );
                        return Ok(EnsureCachedResult {
                            entry,
                            stream: None,
                        });
                    }
                }
                return Err(err);
            }
        };

        // трек только что появился: до вызова play_cached его нельзя вытеснять
        self.touch(req.track_id);
        self.evict_temp();

        // скрытый прогрев не должен появляться ни в статистике, ни в списках
        if !req.hidden {
            self.announce_changed(req.track_id, offline);
        }
        // обычная загрузка это рутина: в info она топит все остальные события
        log::debug!(
            "[cache] {} {} {} kbps via {}{}{} prio {:?}",
            if offline { "offline" } else { "temp" },
            req.track_id,
            downloaded.bitrate.map_or(0, |b| b),
            downloaded.source,
            if downloaded.preview { " preview" } else { "" },
            if req.hidden { " hidden" } else { "" },
            req.priority
        );

        Ok(EnsureCachedResult {
            entry,
            stream: downloaded.stream,
        })
    }

    async fn fetch_audio(
        &self,
        req: &CacheRequest,
        quality: AudioQuality,
    ) -> Result<DownloadedAudio, FetchError> {
        let source = req
            .source
            .unwrap_or_else(|| Source::from_track_id(req.track_id));
        let watch = self.is_playback_target(req.track_id);
        let cancel = req.cancel.clone();
        match source {
            Source::Soundcloud => {
                self.fetch_soundcloud(
                    req.track_id,
                    quality,
                    req.allow_preview,
                    req.hidden,
                    watch,
                    cancel,
                )
                .await
            }
            Source::Ytmusic => {
                self.fetch_ytmusic(
                    req.track_id,
                    req.external_id.as_deref(),
                    quality,
                    req.hidden,
                    watch,
                    cancel,
                )
                .await
            }
        }
    }

    // youtube music: прямой url из innertube, если не вышло, внешний yt-dlp
    async fn fetch_ytmusic(
        &self,
        track_id: u64,
        external_id: Option<&str>,
        quality: AudioQuality,
        hidden: bool,
        watch: bool,
        cancel: Option<Arc<AtomicBool>>,
    ) -> Result<DownloadedAudio, FetchError> {
        let Some(video_id) = external_id.filter(|id| !id.is_empty()) else {
            return Err(FetchError {
                code: "source",
                message: format!("нет youtube id для трека {track_id}"),
                downgrade: false,
            });
        };
        // трек уже признан неотдаваемым: пауза короче, чем у sc, и снимается
        // сменой сессии или маршрута
        if let Some(reason) = self.blocked_reason(track_id) {
            return Err(FetchError {
                code: block_code(reason),
                message: format!(
                    "трек не отдается ({}), пауза {} с",
                    block_label(reason),
                    block_ttl(reason)
                ),
                downgrade: false,
            });
        }
        let cancelled = || {
            (watch && !self.is_playback_target(track_id))
                || cancel
                    .as_ref()
                    .is_some_and(|flag| flag.load(Ordering::Relaxed))
        };
        if cancelled() {
            return Err(FetchError {
                code: "cancelled",
                message: "загрузка отменена".into(),
                downgrade: false,
            });
        }

        let info = match crate::api::ytmusic::player::resolve_stream(video_id, quality).await {
            Ok(info) => info,
            Err(err) => {
                log::info!("[ytmusic] {track_id}: innertube не дал поток ({err}), пробую yt-dlp");
                crate::api::ytmusic::ytdlp::resolve(video_id, quality)
                    .await
                    .map_err(|err| FetchError {
                        code: "ytmusic",
                        message: err.message,
                        downgrade: false,
                    })?
            }
        };
        if cancelled() {
            return Err(FetchError {
                code: "cancelled",
                message: "загрузка отменена".into(),
                downgrade: false,
            });
        }

        let client = self.http.client();
        let progress = self.progress_emitter(track_id, "ytmusic", hidden);
        let download_started = std::time::Instant::now();
        let (data, duration_ms) =
            match hls::download_ranged(
                &client,
                &info.url,
                &progress,
                &cancelled,
                info.content_length,
            )
            .await
            {
                Ok(result) => result,
                Err(err) if err.contains("отменена") => {
                    return Err(FetchError {
                        code: "cancelled",
                        message: err,
                        downgrade: false,
                    })
                }
                Err(err) => {
                    // url мог протухнуть или хост перестал отдавать поток: один раз
                    // перевыпускаем через yt-dlp и качаем заново
                    log::warn!("[ytmusic] {track_id}: поток не скачался ({err}), пробую yt-dlp");
                    crate::api::ytmusic::player::invalidate(video_id, quality);
                    crate::api::ytmusic::ytdlp::invalidate(video_id, quality);
                    let fallback = crate::api::ytmusic::ytdlp::resolve(video_id, quality)
                        .await
                        .map_err(|err| FetchError {
                            code: "ytmusic",
                            message: err.message,
                            downgrade: false,
                        })?;
                    if cancelled() {
                        return Err(FetchError {
                            code: "cancelled",
                            message: "загрузка отменена".into(),
                            downgrade: false,
                        });
                    }
                    let progress = self.progress_emitter(track_id, "ytmusic", hidden);
                    hls::download_ranged(
                        &client,
                        &fallback.url,
                        &progress,
                        &cancelled,
                        fallback.content_length,
                    )
                    .await
                        .map_err(|err| {
                            let cancelled = err.contains("отменена");
                            // и первый url, и запасной от yt-dlp не отдались:
                            // трек не дергаем пару минут, иначе чанковый поток и
                            // обычная загрузка крутят yt-dlp по кругу
                            if !cancelled && err.contains("403") {
                                self.note_blocked(track_id, BlockReason::Unreachable);
                            }
                            FetchError {
                                code: if cancelled { "cancelled" } else { "network" },
                                message: err.clone(),
                                // 403 значит протух url, а не полоса: качество не режем
                                downgrade: downgrade_allowed(&err),
                            }
                        })?
                }
            };

        log::info!(
            "[ytmusic] {track_id}: скачано {} байт за {:?}",
            data.len(),
            download_started.elapsed()
        );
        Ok(DownloadedAudio {
            data,
            stream: Some(info.clone()),
            preset: info.preset,
            bitrate: info.bitrate,
            source: "ytmusic".into(),
            preview: false,
            duration_ms,
        })
    }

    async fn fetch_soundcloud(
        &self,
        track_id: u64,
        quality: AudioQuality,
        allow_preview: bool,
        hidden: bool,
        watch: bool,
        cancel: Option<Arc<AtomicBool>>,
    ) -> Result<DownloadedAudio, FetchError> {
        if let Some(reason) = self.blocked_reason(track_id) {
            return Err(FetchError {
                code: block_code(reason),
                message: format!("{track_id}: {}", block_label(reason)),
                downgrade: false,
            });
        }
        // полный путь soundcloud тоже бросается после скипа или отмены bulk
        let cancelled = || {
            (watch && !self.is_playback_target(track_id))
                || cancel
                    .as_ref()
                    .is_some_and(|flag| flag.load(Ordering::Relaxed))
        };

        // те же кандидаты, кулдаун и коды ошибок, что у streaming
        let resolver = StreamResolver::new(ResolveRequest::new(
            track_id,
            quality,
            ResolvePurpose::FullCache,
            allow_preview,
        ));
        let started_at = crate::stream_availability::started_at_ms();
        let mut last_download_error: Option<String> = None;
        loop {
            if cancelled() {
                return Err(FetchError {
                    code: "cancelled",
                    message: "загрузка отменена".into(),
                    downgrade: false,
                });
            }
            let resolved = match resolver.next().await {
                Ok(resolved) => resolved,
                Err(err) => {
                    crate::stream_availability::record_unavailable(
                        "soundcloud",
                        track_id,
                        quality.label(),
                        started_at,
                        &err,
                    );
                    if let Some(reason) = block_of(err.fail) {
                        self.note_blocked(track_id, reason);
                    }
                    return Err(FetchError {
                        code: err.code(),
                        message: err.message,
                        downgrade: last_download_error
                            .as_deref()
                            .is_some_and(downgrade_allowed),
                    });
                }
            };
            let info = &resolved.info;
            let origin = resolved.origin();
            // anon тянет длинные ответы своим клиентом с увеличенным общим таймаутом
            let client = if origin == CandidateOrigin::Anon {
                self.http.anon()
            } else {
                self.http.client()
            };
            let progress = self.progress_emitter(track_id, origin.label(), hidden);
            let data = if info.protocol == "progressive" {
                hls::download_progressive(&client, &info.url, &progress, &cancelled).await
            } else {
                hls::download_hls_full(&client, &info.url, &progress, &cancelled).await
            };
            match data {
                Ok((data, duration_ms)) => {
                    crate::stream_availability::record_ok(
                        "soundcloud",
                        track_id,
                        quality.label(),
                        origin.cache_label(),
                        &info.protocol,
                        &info.preset,
                    );
                    self.clear_blocked(track_id);
                    return Ok(DownloadedAudio {
                        data,
                        stream: Some(info.clone()),
                        preset: info.preset.clone(),
                        bitrate: info.bitrate,
                        source: origin.label().into(),
                        preview: info.preview,
                        duration_ms,
                    });
                }
                Err(err) => {
                    if cancelled() || err.contains("отменена") {
                        return Err(FetchError {
                            code: "cancelled",
                            message: "загрузка отменена".into(),
                            downgrade: false,
                        });
                    }
                    log::info!(
                        "[cache] {track_id}: кандидат {:?} {} {} не скачался: {err}",
                        origin,
                        info.protocol,
                        info.preset
                    );
                    let error = classify_media_failure(&err);
                    last_download_error = Some(err);
                    resolver.mark_failed(&resolved.token, error).await;
                }
            }
        }
    }

    async fn store(
        &self,
        track_id: u64,
        downloaded: &DownloadedAudio,
        quality: AudioQuality,
        expected_duration_ms: Option<u64>,
        offline: bool,
        hidden: bool,
        generation: u64,
    ) -> Result<TrackCacheEntry, CacheError> {
        // два сохранения одного трека (чанковое и обычная загрузка) пишут один
        // .part и могли смешать байты: сериализуем записи по треку
        let lock = self.offline_lock(track_id).await;
        let _guard = lock.lock().await;
        let total_size = downloaded.data.len() as u64;
        let sniff_len = AUDIO_SNIFF_LEN.min(downloaded.data.len());
        if !is_valid_audio(&downloaded.data[..sniff_len], total_size) {
            return Err(CacheError::new("io", "скачанный файл не похож на аудио"));
        }

        let dir = if offline {
            &self.offline_dir
        } else {
            &self.temp_dir
        };
        let final_path = dir.join(file_name(track_id));
        let temp_path = dir.join(format!("{}.part", file_name(track_id)));

        let file = File::create(&temp_path)
            .await
            .map_err(|e| CacheError::new("io", format!("cache create: {e}")))?;
        let mut writer = BufWriter::with_capacity(STREAM_WRITE_BUFFER_SIZE, file);
        let write_result = async {
            writer
                .write_all(&downloaded.data)
                .await
                .map_err(|e| format!("cache write: {e}"))?;
            writer
                .flush()
                .await
                .map_err(|e| format!("cache flush: {e}"))
        }
        .await;
        drop(writer);
        if let Err(err) = write_result {
            // недописанный part иначе останется на диске навсегда
            let _ = tokio::fs::remove_file(&temp_path).await;
            return Err(CacheError::new("io", err));
        }

        if let Err(err) = replace_file(&temp_path, &final_path).await {
            let _ = tokio::fs::remove_file(&temp_path).await;
            // файл занят плеером: играем то, что уже есть, вместо ошибки
            if is_valid_file(&final_path) {
                log::info!("[cache] {track_id} занят плеером, оставляем старый файл");
                return Ok(self.entry_at(track_id, &final_path, offline));
            }
            return Err(CacheError::new("io", format!("cache rename: {err}")));
        }

        // кэш очистили, пока шла загрузка: файл не возвращаем, иначе очистка не работает
        if self.generation.load(Ordering::Relaxed) != generation {
            log::info!("[cache] {track_id}: кэш очищен во время загрузки, файл не сохраняю");
            let _ = tokio::fs::remove_file(&final_path).await;
            remove_metadata(&final_path);
            return Err(CacheError::new("io", "кэш очищен во время загрузки"));
        }

        let meta = TrackCacheMetadata {
            quality: quality.label().to_string(),
            preset: downloaded.preset.clone(),
            bitrate: downloaded.bitrate,
            source: downloaded.source.clone(),
            // у превью тут длина превью, у полного трека длина из метаданных sc
            expected_duration_ms,
            preview: downloaded.preview,
            hidden,
        };
        write_metadata(&final_path, &meta);

        Ok(self.entry_at(track_id, &final_path, offline))
    }

    // завершенный чанковый поток: тот же путь, что у обычной загрузки,
    // чтобы повторный запуск играл с диска и работал offline
    pub async fn store_streamed(
        &self,
        track_id: u64,
        data: Bytes,
        stream: Option<StreamInfo>,
        quality: AudioQuality,
        duration_ms: Option<u64>,
        offline: bool,
        hidden: bool,
    ) -> Result<TrackCacheEntry, CacheError> {
        let preset = stream
            .as_ref()
            .map(|info| info.preset.clone())
            .unwrap_or_default();
        // длина из ответа player авторитетна: несовпадение значит поток пришел
        // неполным или с дырками, и такой файл нельзя класть в кэш как целый
        if let Some(expected) = stream.as_ref().and_then(|info| info.content_length) {
            if expected > 0 && expected != data.len() as u64 {
                return Err(CacheError::new(
                    "io",
                    format!("поток неполный: {} из {expected} байт", data.len()),
                ));
            }
        }
        let bitrate = stream.as_ref().and_then(|info| info.bitrate);
        let preview = stream.as_ref().is_some_and(|info| info.preview);
        let downloaded = DownloadedAudio {
            data,
            stream,
            preset,
            bitrate,
            source: Source::from_track_id(track_id).as_str().to_string(),
            preview,
            duration_ms,
        };
        let entry = self
            .store(
                track_id,
                &downloaded,
                quality,
                duration_ms,
                offline,
                hidden,
                self.generation.load(Ordering::Relaxed),
            )
            .await?;
        self.touch(track_id);
        self.evict_temp();
        if !hidden {
            self.announce_changed(track_id, offline);
        }
        Ok(entry)
    }

    // завершенный chunked-поток пишется в кэш из spool батчами: без копии всего трека в памяти
    pub async fn store_streamed_spool(
        &self,
        track_id: u64,
        data: &crate::track_cache::chunked::ChunkedStream,
        stream: StreamInfo,
        quality: AudioQuality,
        duration_ms: Option<u64>,
        offline: bool,
        hidden: bool,
    ) -> Result<TrackCacheEntry, CacheError> {
        let generation = self.generation.load(Ordering::Relaxed);
        let lock = self.offline_lock(track_id).await;
        let _guard = lock.lock().await;
        let len = data
            .completed_len()
            .ok_or_else(|| CacheError::new("io", "поток ещё не завершён"))?;
        if let Some(expected) = stream.content_length {
            if expected > 0 && expected != len {
                return Err(CacheError::new(
                    "io",
                    format!("поток неполный: {len} из {expected} байт"),
                ));
            }
        }
        let dir = if offline {
            &self.offline_dir
        } else {
            &self.temp_dir
        };
        let final_path = dir.join(file_name(track_id));
        let temp_path = dir.join(format!("{}.part", file_name(track_id)));
        if let Err(err) = data.write_to_file(&temp_path).await {
            let _ = tokio::fs::remove_file(&temp_path).await;
            return Err(CacheError::new("io", err));
        }

        let sniffed = async {
            let mut check = File::open(&temp_path).await?;
            let mut sniff = [0u8; AUDIO_SNIFF_LEN];
            let n = usize::try_from(len)
                .unwrap_or(usize::MAX)
                .min(AUDIO_SNIFF_LEN);
            check.read_exact(&mut sniff[..n]).await?;
            Ok::<_, std::io::Error>((sniff, n))
        }
        .await;
        let (sniff, n) = match sniffed {
            Ok(value) => value,
            Err(err) => {
                let _ = tokio::fs::remove_file(&temp_path).await;
                return Err(CacheError::new("io", format!("cache read: {err}")));
            }
        };
        if !is_valid_audio(&sniff[..n], len) {
            let _ = tokio::fs::remove_file(&temp_path).await;
            return Err(CacheError::new("io", "скачанный файл не похож на аудио"));
        }

        if let Err(err) = replace_file(&temp_path, &final_path).await {
            let _ = tokio::fs::remove_file(&temp_path).await;
            // файл занят плеером: играем то, что уже есть, вместо ошибки
            if is_valid_file(&final_path) {
                log::info!("[cache] {track_id} занят плеером, оставляем старый файл");
                return Ok(self.entry_at(track_id, &final_path, offline));
            }
            return Err(CacheError::new("io", format!("cache rename: {err}")));
        }

        // кэш очистили, пока шла запись: файл не возвращаем, иначе очистка не работает
        if self.generation.load(Ordering::Relaxed) != generation {
            log::info!("[cache] {track_id}: кэш очищен во время загрузки, файл не сохраняю");
            let _ = tokio::fs::remove_file(&final_path).await;
            remove_metadata(&final_path);
            return Err(CacheError::new("io", "кэш очищен во время загрузки"));
        }

        let meta = TrackCacheMetadata {
            quality: quality.label().to_string(),
            preset: stream.preset.clone(),
            bitrate: stream.bitrate,
            source: Source::from_track_id(track_id).as_str().to_string(),
            expected_duration_ms: duration_ms,
            preview: stream.preview,
            hidden,
        };
        write_metadata(&final_path, &meta);
        // готовый файл отдельный уровень: его частичная копия больше не нужна
        crate::track_cache::partial::remove_track(track_id, Some(quality));
        let entry = self.entry_at(track_id, &final_path, offline);
        self.touch(track_id);
        self.evict_temp();
        if !hidden {
            self.announce_changed(track_id, offline);
        }
        Ok(entry)
    }

    pub async fn move_to_offline(&self, track_id: u64) -> Result<TrackCacheEntry, CacheError> {        let name = file_name(track_id);
        let temp = self.temp_dir.join(&name);
        let offline = self.offline_dir.join(&name);

        // два одновременных запроса не должны копировать в один путь
        let lock = self.offline_lock(track_id).await;
        let _guard = lock.lock().await;

        if is_valid_file(&offline) {
            return Ok(self.entry_at(track_id, &offline, true));
        }
        if !is_valid_file(&temp) {
            return Err(CacheError::new("io", "трека нет в temp"));
        }

        tokio::fs::create_dir_all(&self.offline_dir)
            .await
            .map_err(|e| CacheError::new("io", e.to_string()))?;
        let meta = read_metadata(&temp);
        // превью в offline не переносим: 30 секунд не должны считаться сохраненным треком
        if meta.as_ref().is_some_and(|m| m.preview) {
            return Err(CacheError::new(
                "preview_only",
                "в кэше только превью, полный трек недоступен",
            ));
        }
        // копируем в part, чтобы плеер не открыл недописанный offline файл
        let part = self.offline_dir.join(format!("{}.part", name));
        let copied = tokio::fs::copy(&temp, &part)
            .await
            .map_err(|e| CacheError::new("io", format!("copy offline: {e}")));
        let copy_result = match copied {
            Ok(_) => replace_file(&part, &offline).await,
            Err(err) => {
                let _ = tokio::fs::remove_file(&part).await;
                return Err(err);
            }
        };
        if let Err(err) = copy_result {
            let _ = tokio::fs::remove_file(&part).await;
            return Err(CacheError::new("io", format!("rename offline: {err}")));
        }
        if let Some(mut meta) = meta {
            // в offline скрытого прогрева быть не должно: это уже обычная копия
            meta.hidden = false;
            write_metadata(&offline, &meta);
        }
        // temp больше не нужен, но удалим его только если плеер не держит файл
        if !self.is_recent(track_id) && !self.is_playing(track_id) {
            remove_file_and_meta(&temp);
        }

        self.announce_changed(track_id, true);
        Ok(self.entry_at(track_id, &offline, true))
    }

    pub fn remove_cached(&self, track_id: u64, offline_only: bool) -> bool {
        // играемый трек не удаляем, иначе seek и повторное включение сломаются
        if self.is_playing(track_id) || self.is_recent(track_id) || self.is_active(track_id) {
            return false;
        }
        let mut removed = false;
        let offline = self.offline_dir.join(file_name(track_id));
        if offline.exists() && remove_file_and_meta(&offline) {
            removed = true;
        }
        if !offline_only {
            let temp = self.temp_dir.join(file_name(track_id));
            if temp.exists() && remove_file_and_meta(&temp) {
                removed = true;
            }
            if crate::track_cache::partial::remove_track(track_id, None) {
                removed = true;
            }
        }
        if removed {
            self.announce_changed(track_id, false);
        }
        removed
    }

    // убираем только temp-копию прослушанного: offline не трогаем, активную загрузку тоже
    pub fn remove_temp(&self, track_id: u64) -> bool {
        if self.is_playing(track_id) || self.is_active(track_id) {
            return false;
        }
        let temp = self.temp_dir.join(file_name(track_id));
        let partial_removed = crate::track_cache::partial::remove_track(track_id, None);
        if !temp.exists() {
            return partial_removed;
        }
        let removed = remove_file_and_meta(&temp) || partial_removed;
        if removed {
            self.announce_changed(track_id, false);
        }
        removed
    }

    pub fn mark_played(&self, track_id: u64) {
        let path = if is_valid_file(&self.offline_dir.join(file_name(track_id))) {
            self.offline_dir.join(file_name(track_id))
        } else {
            self.temp_dir.join(file_name(track_id))
        };
        if let Ok(file) = std::fs::OpenOptions::new().write(true).open(path) {
            let _ = file.set_modified(SystemTime::now());
        }
    }

    pub fn temp_size(&self) -> u64 {
        // скрытый прогрев не считаем в статистике
        audio_files(&self.temp_dir)
            .into_iter()
            .filter(|(path, _, _)| !read_metadata(path).is_some_and(|m| m.hidden))
            .map(|(_, size, _)| size)
            .sum()
    }

    pub fn offline_size(&self) -> u64 {
        dir_size(&self.offline_dir)
    }

    pub fn sizes(&self) -> CacheSizes {
        CacheSizes {
            temp: self.temp_size(),
            offline: self.offline_size(),
        }
    }

    pub fn clear_cache(&self, scope: &str) {
        // загрузки, начатые до этой точки, не должны вернуть удаленное обратно
        self.generation.fetch_add(1, Ordering::Relaxed);
        let keep = self.recent_ids();
        match scope {
            "temp" => clear_dir(&self.temp_dir, &keep),
            "offline" => clear_dir(&self.offline_dir, &keep),
            _ => {
                clear_dir(&self.temp_dir, &keep);
                clear_dir(&self.offline_dir, &keep);
            }
        }
        if scope != "offline" {
            crate::track_cache::partial::clear_inactive();
        }
        self.emit("track:cache-cleared", serde_json::json!({ "scope": scope }));
    }

    fn recent_ids(&self) -> HashSet<u64> {
        let mut out = HashSet::new();
        if let Ok(slot) = self.playing.lock() {
            if let Some(id) = *slot {
                out.insert(id);
            }
        }
        let Ok(mut recent) = self.recent.lock() else {
            return out;
        };
        let now = std::time::Instant::now();
        recent.retain(|(_, at)| now.duration_since(*at).as_secs() < RECENT_TTL_SECS);
        for (id, _) in recent.iter() {
            out.insert(*id);
        }
        out
    }

    // лимит в мб приходит с фронта при старте и при смене настроек;
    // дальше его же использует evict_temp, иначе кэш жил бы по числу треков
    pub fn enforce_limit(&self, limit_mb: u64) {
        self.temp_limit_mb.store(limit_mb, Ordering::Relaxed);
        if limit_mb > 0 {
            self.trim_temp_to_size(limit_mb);
        }
    }

    // общая политика временного кэша: лимит размера и срок жизни в днях; офлайн не трогается
    pub fn enforce_policy(&self, limit_mb: u64, max_age_days: u64) {
        self.temp_max_age_days.store(max_age_days, Ordering::Relaxed);
        self.enforce_limit(limit_mb);
        if max_age_days > 0 {
            self.trim_temp_by_age(max_age_days);
        }
    }

    fn trim_temp_by_age(&self, max_age_days: u64) {
        let Some(cutoff) = SystemTime::now().checked_sub(Duration::from_secs(max_age_days.saturating_mul(86_400))) else {
            return;
        };
        for (path, _size, used) in audio_files(&self.temp_dir) {
            if used >= cutoff {
                continue;
            }
            let track_id = path
                .file_name()
                .and_then(|name| name.to_str())
                .and_then(track_id_from_name);
            if let Some(id) = track_id {
                // играющий, недавний и активный файл не удаляем даже по сроку
                if self.is_playing(id) || self.is_recent(id) || self.is_active(id) {
                    continue;
                }
            }
            if remove_file_and_meta(&path) {
                if let Some(id) = track_id {
                    self.announce_changed(id, false);
                }
            }
        }
    }

    fn trim_temp_to_size(&self, limit_mb: u64) {
        let limit = limit_mb.saturating_mul(1024 * 1024);
        let mut files = audio_files(&self.temp_dir);
        let mut total: u64 = files.iter().map(|(_, size, _)| *size).sum();
        if total <= limit {
            return;
        }
        files.sort_by_key(|(_, _, used)| *used);
        for (path, size, _) in files {
            if total <= limit {
                break;
            }
            let track_id = path
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(track_id_from_name);
            // играемый трек не трогаем даже под лимитом
            if let Some(id) = track_id {
                if self.is_playing(id) || self.is_recent(id) || self.is_active(id) {
                    continue;
                }
            }
            if std::fs::remove_file(&path).is_ok() {
                remove_metadata(&path);
                total = total.saturating_sub(size);
                if let Some(id) = track_id {
                    self.announce_changed(id, false);
                }
            }
        }
    }

    fn evict_temp(&self) {
        let limit_mb = self.temp_limit_mb.load(Ordering::Relaxed);
        if limit_mb > 0 {
            self.trim_temp_to_size(limit_mb);
        } else {
            self.trim_temp_to_count(MAX_TEMP_TRACKS);
        }
        let max_age_days = self.temp_max_age_days.load(Ordering::Relaxed);
        if max_age_days > 0 {
            self.trim_temp_by_age(max_age_days);
        }
    }

    fn trim_temp_to_count(&self, max: usize) {
        let mut files: Vec<(PathBuf, u64, SystemTime, u64)> = audio_files(&self.temp_dir)
            .into_iter()
            .filter_map(|(path, size, used)| {
                let track_id = track_id_from_name(path.file_name()?.to_str()?)?;
                if self.is_active(track_id) || self.is_recent(track_id) || self.is_playing(track_id) {
                    return None;
                }
                Some((path, size, used, track_id))
            })
            .collect();

        if files.len() <= max {
            return;
        }
        files.sort_by_key(|(_, _, used, _)| *used);
        let remove_count = files.len().saturating_sub(max);
        for (path, _, _, track_id) in files.into_iter().take(remove_count) {
            if remove_file_and_meta(&path) {
                self.announce_changed(track_id, false);
            }
        }
    }

    pub fn cache_inventory(&self, scope: &str) -> Vec<TrackCacheEntry> {
        let mut out = Vec::new();
        if scope == "temp" || scope == "all" {
            out.extend(self.inventory_dir(&self.temp_dir, false));
        }
        if scope == "offline" || scope == "all" {
            out.extend(self.inventory_dir(&self.offline_dir, true));
        }
        out.sort_by_key(|e| e.track_id);
        out
    }

    fn inventory_dir(&self, dir: &Path, offline: bool) -> Vec<TrackCacheEntry> {
        let mut out = Vec::new();
        let Ok(entries) = std::fs::read_dir(dir) else {
            return out;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("audio") {
                continue;
            }
            let Some(track_id) = path
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(track_id_from_name)
            else {
                continue;
            };
            if is_valid_file(&path) {
                let entry = self.entry_at(track_id, &path, offline);
                // прогрев режима потока не показываем в списках кэша
                if !entry.hidden {
                    out.push(entry);
                }
            }
        }
        out
    }

    pub fn begin_bulk(&self, scope: String, total: u32) -> Result<(), String> {
        let mut slot = self
            .bulk_status
            .lock()
            .map_err(|_| "bulk state poisoned".to_string())?;
        if let Some(current) = slot.as_ref() {
            if current.phase == "running" {
                return Err(format!("уже качается {}", current.scope));
            }
        }
        *slot = Some(BulkStatus {
            scope,
            phase: "running".into(),
            total,
            done: 0,
            failed: 0,
            skipped: 0,
        });
        self.bulk_cancel.store(false, Ordering::Relaxed);
        Ok(())
    }

    pub fn bulk_status(&self) -> Option<BulkStatus> {
        self.bulk_status
            .lock()
            .ok()
            .and_then(|s| s.clone())
    }

    pub fn cancel_bulk(&self) {
        self.bulk_cancel.store(true, Ordering::Relaxed);
    }

    pub fn run_bulk(self, tracks: Vec<BulkTrack>, quality: AudioQuality) {
        tauri::async_runtime::spawn(async move {
            let mut handles = Vec::new();
            for track in tracks {
                if self.bulk_cancel.load(Ordering::Relaxed) {
                    break;
                }
                if self
                    .get_entry(track.track_id)
                    .is_some_and(|e| e.offline)
                {
                    self.record_bulk(BulkOutcome::Skipped);
                    continue;
                }
                let Ok(permit) = self.bulk_limiter.clone().acquire_owned().await else {
                    break;
                };
                let state = self.clone();
                handles.push(tokio::spawn(async move {
                    let _permit = permit;
                    if state.bulk_cancel.load(Ordering::Relaxed) {
                        return;
                    }
                    let result = state
                        .ensure_cached(CacheRequest {
                            track_id: track.track_id,
                            source: track.source,
                            external_id: track.external_id,
                            quality,
                            expected_duration_ms: track.duration_ms,
                            offline: true,
                            priority: Priority::Bulk,
                            // bulk сохраняет насовсем: превью за полный трек не считаем
                            allow_preview: false,
                            hidden: false,
                            upgrade_preview: false,
                            cancel: Some(state.bulk_cancel.clone()),
                        })
                        .await;
                    state.record_bulk(if result.is_ok() {
                        BulkOutcome::Cached
                    } else if state.bulk_cancel.load(Ordering::Relaxed) {
                        BulkOutcome::Skipped
                    } else {
                        BulkOutcome::Failed
                    });
                }));
            }
            for handle in handles {
                let _ = handle.await;
            }
            let cancelled = self.bulk_cancel.swap(false, Ordering::Relaxed);
            if let Ok(mut slot) = self.bulk_status.lock() {
                if let Some(status) = slot.as_mut() {
                    status.phase = if cancelled { "cancelled" } else { "done" }.into();
                }
            }
            self.emit_bulk("finished");
        });
    }

    fn record_bulk(&self, outcome: BulkOutcome) {
        if let Ok(mut slot) = self.bulk_status.lock() {
            if let Some(status) = slot.as_mut() {
                status.done += 1;
                match outcome {
                    BulkOutcome::Cached => {}
                    BulkOutcome::Skipped => status.skipped += 1,
                    BulkOutcome::Failed => status.failed += 1,
                }
            }
        }
        self.emit_bulk("progress");
    }

    fn emit_bulk(&self, phase: &str) {
        let Some(status) = self.bulk_status() else {
            return;
        };
        self.emit(
            "track:bulk-cache-progress",
            serde_json::json!({
                "phase": phase,
                "scope": status.scope,
                "status": status.phase,
                "total": status.total,
                "done": status.done,
                "failed": status.failed,
                "skipped": status.skipped,
            }),
        );
    }
}

enum BulkOutcome {
    Cached,
    Skipped,
    Failed,
}

fn preview_only_error(track_id: u64) -> CacheError {
    CacheError::new(
        "preview_only",
        format!("только 30-секундное превью, полный трек недоступен (трек {track_id})"),
    )
}

fn active_key(req: &CacheRequest, wanted: AudioQuality) -> String {
    let source = req
        .source
        .unwrap_or_else(|| Source::from_track_id(req.track_id));
    let external = req
        .external_id
        .as_deref()
        .filter(|id| !id.is_empty())
        .unwrap_or("");
    format!(
        "{}|{}|{}|{}",
        urn(req.track_id),
        source.as_str(),
        external,
        wanted.label()
    )
}

fn should_retry_shared(req: &CacheRequest, err: &CacheError) -> bool {
    match err.code {
        // лидер не принял превью, а этот ожидающий умеет с ним работать
        "preview_only" => req.allow_preview,
        // отмена лидера (bulk или уход playback) не отменяет наш запрос
        "cancelled" => !req
            .cancel
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Relaxed)),
        _ => false,
    }
}

fn cached_satisfies(entry: &TrackCacheEntry, quality: AudioQuality) -> bool {
    // сравниваем запрошенное качество при загрузке, а не фактический битрейт,
    // иначе при отсутствии точного пресета трек будет перекачиваться каждый раз
    AudioQuality::from_label(Some(&entry.quality)).rank() >= quality.rank()
}

const PREVIEW_RECHECK_SECS: u64 = 1800;

// превью перекачиваем не чаще раза в полчаса: трек мог стать доступен целиком
fn preview_is_stale(entry: &TrackCacheEntry) -> bool {
    let Ok(meta) = std::fs::metadata(&entry.path) else {
        return false;
    };
    let Ok(modified) = meta.modified() else {
        return false;
    };
    modified
        .elapsed()
        .map(|age| age.as_secs() > PREVIEW_RECHECK_SECS)
        .unwrap_or(false)
}

// у progressive длины в заголовках нет: оценка по размеру и битрейту,
// точности хватает, чтобы полоса превью не считала его полным треком
fn preview_duration_ms(downloaded: &DownloadedAudio) -> Option<u64> {
    let bitrate = downloaded.bitrate.filter(|b| *b > 0)? as u64;
    let ms = downloaded.data.len() as u64 * 8000 / bitrate;
    (ms > 0).then_some(ms)
}

fn block_ttl(reason: BlockReason) -> u64 {
    match reason {
        // drm сам не исчезнет, держим дольше
        BlockReason::Encrypted => BLOCKED_TTL_SECS,
        BlockReason::NoFormats | BlockReason::Geo => NO_FORMATS_TTL_SECS,
        BlockReason::Unreachable => UNREACHABLE_TTL_SECS,
    }
}

fn block_code(reason: BlockReason) -> &'static str {
    match reason {
        BlockReason::Encrypted => "drm",
        BlockReason::NoFormats => "no_formats",
        BlockReason::Geo => "geo",
        BlockReason::Unreachable => "unreachable",
    }
}

fn block_label(reason: BlockReason) -> &'static str {
    match reason {
        BlockReason::Encrypted => "drm, только encrypted hls",
        BlockReason::NoFormats => "нет доступных форматов",
        BlockReason::Geo => "недоступен в регионе (policy BLOCK)",
        BlockReason::Unreachable => "хост не отдает поток",
    }
}

fn block_of(fail: StreamFail) -> Option<BlockReason> {
    match fail {
        StreamFail::Encrypted => Some(BlockReason::Encrypted),
        StreamFail::NoFormats => Some(BlockReason::NoFormats),
        StreamFail::Geo => Some(BlockReason::Geo),
        // форматы были, но не отдались: это сеть или протухший id, запоминать нельзя
        StreamFail::Unavailable => None,
        // сеть заблокирована: снимется само, трек не помечаем
        StreamFail::Blocked => None,
        // просто нет полного формата: это не отказ хоста
        StreamFail::PreviewOnly => None,
    }
}

fn below(quality: AudioQuality) -> AudioQuality {
    match quality {
        AudioQuality::Best => AudioQuality::High,
        AudioQuality::High => AudioQuality::Medium,
        AudioQuality::Medium | AudioQuality::Low => AudioQuality::Low,
    }
}

fn capped(wanted: AudioQuality, failed: Option<AudioQuality>) -> AudioQuality {
    match failed {
        Some(failed) if wanted.rank() >= failed.rank() => below(failed),
        _ => wanted,
    }
}

fn urn(track_id: u64) -> String {
    format!("{}:tracks:{track_id}", Source::from_track_id(track_id).as_str())
}

fn file_name(track_id: u64) -> String {
    let prefix = match Source::from_track_id(track_id) {
        Source::Soundcloud => "soundcloud_tracks_",
        Source::Ytmusic => "ytmusic_tracks_",
    };
    format!("{prefix}{track_id}.audio")
}

fn track_id_from_name(name: &str) -> Option<u64> {
    let rest = name
        .strip_prefix("soundcloud_tracks_")
        .or_else(|| name.strip_prefix("ytmusic_tracks_"))?;
    rest.strip_suffix(".audio")?.parse().ok()
}

fn metadata_path(path: &Path) -> PathBuf {
    PathBuf::from(format!("{}.meta.json", path.display()))
}

fn read_metadata(path: &Path) -> Option<TrackCacheMetadata> {
    let raw = std::fs::read_to_string(metadata_path(path)).ok()?;
    serde_json::from_str(&raw).ok()
}

// ожидаемая длина трека из метаданных рядом с файлом: нужна скану тишины по краям
pub(crate) fn cached_duration_ms(path: &Path) -> Option<u32> {
    let meta = read_metadata(path)?;
    if let Some(ms) = meta.expected_duration_ms {
        return Some(ms.min(u32::MAX as u64) as u32);
    }
    // длины нет: грубая оценка по размеру и битрейту, скан все равно уточняет total по факту
    let bitrate = meta.bitrate.filter(|v| *v > 0)? as u64;
    let size = std::fs::metadata(path).ok()?.len();
    let ms = size.saturating_mul(8) / bitrate;
    Some(ms.min(u32::MAX as u64) as u32)
}

fn write_metadata(path: &Path, meta: &TrackCacheMetadata) {
    let Ok(raw) = serde_json::to_vec(meta) else {
        return;
    };
    let final_path = metadata_path(path);
    let temp = PathBuf::from(format!("{}.tmp", final_path.display()));
    if std::fs::write(&temp, raw).is_ok() {
        if std::fs::rename(&temp, &final_path).is_err() {
            // на windows rename поверх существующего файла не работает
            let _ = std::fs::remove_file(&final_path);
            if std::fs::rename(&temp, &final_path).is_err() {
                let _ = std::fs::remove_file(&temp);
            }
        }
    }
}

fn remove_metadata(path: &Path) {
    let _ = std::fs::remove_file(metadata_path(path));
}

// true только если аудиофайл реально удален: иначе metadata останется без файла
fn remove_file_and_meta(path: &Path) -> bool {
    let removed = std::fs::remove_file(path).is_ok();
    if removed {
        remove_metadata(path);
    }
    removed
}

async fn replace_file(temp: &Path, final_path: &Path) -> Result<(), String> {
    match tokio::fs::rename(temp, final_path).await {
        Ok(()) => Ok(()),
        Err(_) => {
            tokio::fs::remove_file(final_path).await.ok();
            tokio::fs::rename(temp, final_path)
                .await
                .map_err(|e| e.to_string())
        }
    }
}

fn is_valid_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if meta.len() < MIN_AUDIO_SIZE {
        return false;
    }
    // заголовок отсекает html страницу прокси, сохраненную как .audio
    let mut head = [0u8; AUDIO_SNIFF_LEN];
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let Ok(n) = file.read(&mut head) else {
        return false;
    };
    is_valid_audio(&head[..n], meta.len())
}

fn cached_playable(entry: &TrackCacheEntry) -> bool {
    entry.size >= MIN_AUDIO_SIZE
}

fn is_audio_file(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()) == Some("audio")
}

fn is_valid_audio(prefix: &[u8], total_size: u64) -> bool {
    if total_size < MIN_AUDIO_SIZE {
        return false;
    }
    if prefix.len() >= 3 && &prefix[..3] == b"ID3" {
        return true;
    }
    if prefix.len() >= 2 && prefix[0] == 0xff && (prefix[1] & 0xe0) == 0xe0 {
        return true;
    }
    if prefix.len() >= 8 && &prefix[4..8] == b"ftyp" {
        return true;
    }
    if prefix.len() >= 4 && (&prefix[..4] == b"OggS" || &prefix[..4] == b"fLaC" || &prefix[..4] == b"RIFF") {
        return true;
    }
    false
}

fn audio_files(dir: &Path) -> Vec<(PathBuf, u64, SystemTime)> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() || !is_audio_file(&path) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        // accessed на windows не обновляется, порядок вытеснения только по mtime
        let used = meta.modified().unwrap_or(UNIX_EPOCH);
        out.push((path, meta.len(), used));
    }
    out
}

fn dir_size(dir: &Path) -> u64 {
    audio_files(dir).iter().map(|(_, size, _)| *size).sum()
}

fn clear_dir(dir: &Path, keep: &HashSet<u64>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if let Some(track_id) = track_id_from_name(name) {
            if keep.contains(&track_id) {
                continue;
            }
        }
        if is_audio_file(&path)
            || name.ends_with(".meta.json")
            || name.ends_with(".tmp")
            || name.contains(".part")
        {
            let _ = std::fs::remove_file(&path);
        }
    }
}

fn older_than(path: &Path, before: SystemTime) -> bool {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .is_ok_and(|modified| modified < before)
}

fn clear_stale_dir(dir: &Path, before: SystemTime) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let stale_cache_file = is_audio_file(&path)
            || name.ends_with(".meta.json")
            || name.ends_with(".tmp")
            || name.contains(".part");
        if stale_cache_file && older_than(&path, before) {
            let _ = std::fs::remove_file(&path);
        }
    }
}

fn clear_stale_parts(dir: &Path, before: SystemTime) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.contains(".part") && older_than(&path, before) {
            let _ = std::fs::remove_file(&path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        active_key, below, cached_satisfies, capped, file_name, is_valid_audio, preview_only_error,
        should_retry_shared, track_id_from_name, CacheError, CacheRequest, EnsureCachedResult,
        Priority, TrackCacheEntry, TrackCacheState,
    };
    use crate::api::core::quality::AudioQuality;
    use crate::api::core::source::Source;
    use bytes::Bytes;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    fn entry(track_id: u64, bitrate: Option<u32>, quality: &str) -> TrackCacheEntry {
        TrackCacheEntry {
            track_id,
            path: String::new(),
            quality: quality.into(),
            preset: String::new(),
            bitrate,
            source: "test".into(),
            offline: false,
            size: 0,
            duration_ms: None,
            preview: false,
            hidden: false,
        }
    }

    fn request(track_id: u64) -> CacheRequest {
        CacheRequest {
            track_id,
            source: Some(Source::Soundcloud),
            external_id: None,
            quality: AudioQuality::Best,
            expected_duration_ms: None,
            offline: false,
            priority: Priority::Background,
            allow_preview: true,
            hidden: false,
            upgrade_preview: false,
            cancel: None,
        }
    }

    fn test_cache(name: &str) -> (TrackCacheState, std::path::PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "aether-cache-policy-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let cache =
            TrackCacheState::init(root.join("temp"), root.join("offline")).expect("cache init");
        (cache, root)
    }

    #[test]
    fn shared_download_key_ignores_request_flags() {
        let base = request(42);
        let wanted = AudioQuality::Best;
        let key = active_key(&base, wanted);

        let other_flags = CacheRequest {
            allow_preview: false,
            hidden: true,
            offline: true,
            ..request(42)
        };
        assert_eq!(key, active_key(&other_flags, wanted));

        assert_ne!(
            key,
            active_key(
                &CacheRequest {
                    quality: AudioQuality::Low,
                    ..request(42)
                },
                AudioQuality::Low
            )
        );

        let first_video = CacheRequest {
            source: Some(Source::Ytmusic),
            external_id: Some("video-a".into()),
            ..request(42)
        };
        let second_video = CacheRequest {
            source: Some(Source::Ytmusic),
            external_id: Some("video-b".into()),
            ..request(42)
        };
        assert_ne!(key, active_key(&first_video, wanted));
        assert_ne!(
            active_key(&first_video, wanted),
            active_key(&second_video, wanted)
        );
    }

    #[test]
    fn shared_error_retry_respects_waiter_flags() {
        let mut req = request(1);
        let preview = preview_only_error(1);
        assert!(should_retry_shared(&req, &preview));
        req.allow_preview = false;
        assert!(!should_retry_shared(&req, &preview));

        let cancelled = CacheError::new("cancelled", "загрузка отменена");
        assert!(should_retry_shared(&req, &cancelled));
        req.cancel = Some(Arc::new(AtomicBool::new(true)));
        assert!(!should_retry_shared(&req, &cancelled));
        assert!(!should_retry_shared(
            &req,
            &CacheError::new("network", "нет сети")
        ));
    }

    #[tokio::test]
    async fn shared_result_policy_checks_preview_flags() {
        let (cache, root) = test_cache("preview");
        let mut preview = entry(7, Some(128), "best");
        preview.preview = true;

        let mut req = request(7);
        req.allow_preview = false;
        let err = cache
            .finish_ready(
                &req,
                EnsureCachedResult {
                    entry: preview.clone(),
                    stream: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, "preview_only");

        req.allow_preview = true;
        let ok = cache
            .finish_ready(
                &req,
                EnsureCachedResult {
                    entry: preview,
                    stream: None,
                },
            )
            .await
            .unwrap();
        assert!(ok.entry.preview);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn visible_waiter_unhides_and_moves_shared_result_offline() {
        let (cache, root) = test_cache("visible");
        let mut data = vec![0u8; 9000];
        data[..3].copy_from_slice(b"ID3");

        let hidden = cache
            .store_streamed(
                100,
                Bytes::from(data.clone()),
                None,
                AudioQuality::Best,
                Some(1000),
                false,
                true,
            )
            .await
            .unwrap();
        assert!(hidden.hidden && !hidden.offline);
        let visible = cache
            .finish_ready(
                &request(100),
                EnsureCachedResult {
                    entry: hidden,
                    stream: None,
                },
            )
            .await
            .unwrap();
        assert!(!visible.entry.hidden);
        assert!(!cache.get_cache_entry(100).unwrap().hidden);

        let hidden = cache
            .store_streamed(
                101,
                Bytes::from(data),
                None,
                AudioQuality::Best,
                Some(1000),
                false,
                true,
            )
            .await
            .unwrap();
        let mut offline_req = request(101);
        offline_req.offline = true;
        let saved = cache
            .finish_ready(
                &offline_req,
                EnsureCachedResult {
                    entry: hidden,
                    stream: None,
                },
            )
            .await
            .unwrap();
        assert!(saved.entry.offline);
        assert!(!saved.entry.hidden);
        assert!(Path::new(&saved.entry.path).exists());
        assert!(cache.get_cache_entry(101).unwrap().offline);

        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn differently_flagged_requests_share_one_download() {
        let (cache, root) = test_cache("single-flight");
        cache.download_pause_ms.store(60, Ordering::Relaxed);
        let id = crate::api::core::source::yt_track_id("missing-shared-flight");

        let first_cache = cache.clone();
        let first = tokio::spawn(async move {
            first_cache
                .ensure_cached(CacheRequest {
                    track_id: id,
                    source: Some(Source::Ytmusic),
                    external_id: None,
                    quality: AudioQuality::Best,
                    expected_duration_ms: None,
                    offline: false,
                    priority: Priority::Background,
                    allow_preview: false,
                    hidden: true,
                    upgrade_preview: false,
                    cancel: None,
                })
                .await
        });

        for _ in 0..1000 {
            if cache.download_starts.load(Ordering::Relaxed) == 1 {
                break;
            }
            tokio::task::yield_now().await;
        }
        let second = cache
            .ensure_cached(CacheRequest {
                track_id: id,
                source: Some(Source::Ytmusic),
                external_id: None,
                quality: AudioQuality::Best,
                expected_duration_ms: None,
                offline: true,
                priority: Priority::Playback,
                allow_preview: true,
                hidden: false,
                upgrade_preview: false,
                cancel: None,
            })
            .await;
        let first = first.await.unwrap();
        assert!(first.is_err());
        assert!(second.is_err());
        assert_eq!(cache.download_starts.load(Ordering::Relaxed), 1);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn files_are_valid_only_with_a_known_audio_header() {
        assert!(is_valid_audio(b"ID3\x04\x00\x00", 8192));
        assert!(is_valid_audio(b"\x00\x00\x00\x20ftypM4A ", 8192));
        assert!(is_valid_audio(b"OggS\x00\x02", 8192));
        assert!(!is_valid_audio(b"<html>", 8192));
        assert!(!is_valid_audio(b"ID3", 100));
    }

    #[test]
    fn file_names_round_trip() {
        assert_eq!(track_id_from_name(&file_name(42)), Some(42));
        assert_eq!(track_id_from_name("soundcloud_tracks_042.audio"), Some(42));
        assert_eq!(track_id_from_name("soundcloud_tracks_42.mp3"), None);
    }

    #[test]
    fn cache_quality_accepts_what_is_close_enough() {
        let best = entry(1, Some(128), "best");
        assert!(cached_satisfies(&best, AudioQuality::Best));
        assert!(cached_satisfies(&best, AudioQuality::High));
        assert!(cached_satisfies(&best, AudioQuality::Medium));

        let high = entry(2, Some(160), "high");
        assert!(cached_satisfies(&high, AudioQuality::High));
        assert!(cached_satisfies(&high, AudioQuality::Medium));
        assert!(!cached_satisfies(&high, AudioQuality::Best));

        let low = entry(3, None, "low");
        assert!(cached_satisfies(&low, AudioQuality::Low));
        assert!(!cached_satisfies(&low, AudioQuality::High));
    }

    #[test]
    fn refusal_moves_one_tier_down() {
        assert_eq!(below(AudioQuality::Best), AudioQuality::High);
        assert_eq!(below(AudioQuality::High), AudioQuality::Medium);
        assert_eq!(below(AudioQuality::Medium), AudioQuality::Low);
        assert_eq!(below(AudioQuality::Low), AudioQuality::Low);
    }

    #[test]
    fn refusal_caps_only_at_or_above_failed_tier() {
        // упал best: просим best, получаем high
        assert_eq!(capped(AudioQuality::Best, Some(AudioQuality::Best)), AudioQuality::High);
        // упал medium: high выше падения, тоже отступаем
        assert_eq!(capped(AudioQuality::High, Some(AudioQuality::Medium)), AudioQuality::Low);
        // упал high: просим medium, он и так ниже, не трогаем
        assert_eq!(capped(AudioQuality::Medium, Some(AudioQuality::High)), AudioQuality::Medium);
        // отказа не было
        assert_eq!(capped(AudioQuality::Best, None), AudioQuality::Best);
    }

    // завершенный чанковый поток должен лечь туда же, куда обычная загрузка
    #[tokio::test]
    async fn streamed_bytes_are_stored_for_replay() {
        let root = std::env::temp_dir().join(format!("aether-chunked-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let cache =
            TrackCacheState::init(root.join("temp"), root.join("offline")).expect("cache init");
        let mut data = vec![0u8; 9000];
        data[..3].copy_from_slice(b"ID3");
        let entry = cache
            .store_streamed(
                7,
                Bytes::from(data),
                None,
                AudioQuality::Best,
                Some(1000),
                false,
                false,
            )
            .await
            .expect("streamed bytes stored");
        assert!(std::path::Path::new(&entry.path).exists());
        assert!(cache.get_cache_path(7).is_some());
        let _ = std::fs::remove_dir_all(&root);
    }

}
