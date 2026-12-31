// мгновенный стриминг: файл качается кусками, декодер читает его по мере
// поступления. в отличие от полной загрузки звук стартует после первого
// куска, а не после всего трека
//
// два вида источника:
// - ranged: один файл, качаем байтовые диапазоны в несколько соединений
// - hls: плейлист из сегментов, сегменты качаются с prefetch и приклеиваются
//   в конец буфера по порядку
//
// оба вида отдают декодеру один и тот же Read + Seek, поэтому плееру
// все равно, откуда пришли байты. новый источник добавляется сюда одним
// resolver'ом, который возвращает Plan

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures::StreamExt;
use tokio::sync::{Mutex as AsyncMutex, Notify};
use tokio::task::JoinSet;

use crate::api::core::net::Client;
use crate::api::core::quality::AudioQuality;
use crate::api::core::source::Source;
use crate::api::core::stream::{StreamError, StreamFail, StreamInfo};
use crate::track_cache::http::ClientSet;
use crate::track_cache::partial::{self, PartialFile, RangedInit};
use crate::track_cache::spool::Spool;
use crate::track_cache::stream_resolver::{
    classify_media_failure, mark_candidate_failed, RenewToken,
};

// первый кусок маленький, чтобы звук начался быстро, дальше читаем крупнее
const FIRST_CHUNK: u64 = 256 * 1024;
const CHUNK: u64 = 1024 * 1024;
// после перемотки первый кусок маленький: звук не должен ждать мегабайт
const SEEK_CHUNK: u64 = 128 * 1024;
const RANGE_CONNECTIONS: usize = 6;
// сколько соединений качает цель перемотки отдельно от основного потока
const AHEAD_CONNECTIONS: usize = 2;
// упреждение seek-окна: дальше него ahead не забирает канал, пока читатель не дойдет
const AHEAD_WINDOW: u64 = 2 * 1024 * 1024;
// сколько раундов повторов чанка с паузой до пометки потока мертвым
const CHUNK_FAILURE_ROUNDS: u32 = 3;
const HLS_PREFETCH: usize = 3;
// при seek вперед качаем больше сегментов сразу, чтобы догнать позицию
const HLS_SEEK_PREFETCH: usize = 8;
// сколько должно прийти до старта декодера: при 128 kbps это около 8 секунд,
// а ждем мы их на скорости канала, поэтому вдвое меньше значит вдвое быстрее старт
const PREBUFFER: u64 = 128 * 1024;
// hls сегменты крупные: одного хватает, чтобы начать, не ждать второй
const HLS_PREBUFFER: u64 = 128 * 1024;
// потолок на трек: битый content-length не должен съесть память
const MAX_BYTES: u64 = 200 * 1024 * 1024;
const PRIME_TIMEOUT: Duration = Duration::from_secs(30);
// rodio тянет декодер на аудиопотоке: ожидание там это тишина, но не вечная.
// бюджет должен быть больше всей цепочки повторов чанка (ATTEMPTS * REQUEST_TIMEOUT
// плюс паузы), иначе живой поток убивал себя на последней попытке
// ждем, пока загрузчик пишет хоть что-то: если прогресса нет совсем, он сам
// пройдет все раунды повторов и разбудит читателя ошибкой. большой запас нужен,
// чтобы seek пережил обрыв связи и дождался повтора, а не сорвался раньше него
// короткий watchdog: ждем только полезный для текущего чтения байт, а не любой скачанный
const READ_WAIT: Duration = Duration::from_secs(20);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
// минимальная скорость тела чанка: мегабайт на медленном канале не должен
// обрываться по восьмисекундному таймауту заголовков
const BODY_MIN_RATE: u64 = 64 * 1024;
const ATTEMPTS: u32 = 3;
// как часто проверяем, что поток еще кому-то нужен
const LIVENESS_TICK: Duration = Duration::from_millis(200);
// прогресс буфера шлем не на каждый сетевой кусок, а пачкой
const PROGRESS_INTERVAL: Duration = Duration::from_millis(80);
// до этого держим трек в памяти, дальше уводим на диск: длинные миксы
// не должны занимать десятки мегабайт кучи
const SPOOL_THRESHOLD: u64 = 32 * 1024 * 1024;

// упавший процесс не удаляет свой spool: подчищаем старые хвосты один раз за запуск
fn cleanup_stale_spool() {
    static ONCE: OnceLock<()> = OnceLock::new();
    ONCE.get_or_init(|| {
        let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else {
            return;
        };
        let now = std::time::SystemTime::now();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if !name.starts_with("aether-chunked-") || !name.ends_with(".part") {
                continue;
            }
            let old = entry
                .metadata()
                .ok()
                .and_then(|meta| meta.modified().ok())
                .and_then(|modified| now.duration_since(modified).ok())
                .is_some_and(|age| age > Duration::from_secs(6 * 3600));
            if old {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    });
}

// fsync и запись манифеста не должны занимать tokio-worker сетевого цикла
fn blocking_io<T>(work: impl FnOnce() -> T) -> T {
    match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(work)
        }
        _ => work(),
    }
}

// отпечаток формата без подписанных url: тот же трек в другом кодеке или качестве
// не должен смешиваться с уже скачанными байтами
fn partial_fingerprint(plan: &Plan, info: &StreamInfo, hint: &str) -> String {
    let base = format!(
        "r1|{}|{}|{}|{}|{}|{:?}|{}",
        info.protocol,
        info.preset,
        info.preview,
        info.bitrate.map_or_else(String::new, |value| value.to_string()),
        info.quality.label(),
        info.itag,
        hint
    );
    match plan {
        Plan::Ranged { total, .. } => format!("{base}|ranged|{total}"),
        Plan::Hls {
            init,
            segments,
            segment_durations_ms,
            duration_ms,
            ..
        } => {
            let durations: Vec<String> = segment_durations_ms.iter().map(u64::to_string).collect();
            format!(
                "{base}|hls|{:?}|{}|{}|{}",
                duration_ms,
                segments.len(),
                init.is_some(),
                durations.join(",")
            )
        }
    }
}

// ошибка открытия потока с машинным кодом: фронт не разбирает русский текст
#[derive(Clone, Debug)]
pub struct StreamOpenError {
    pub code: &'static str,
    pub message: String,
}

impl StreamOpenError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn from_stream(err: StreamError) -> Self {
        Self::new(err.code(), err.message)
    }
}

impl std::fmt::Display for StreamOpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl From<String> for StreamOpenError {
    fn from(message: String) -> Self {
        Self::new("stream", message)
    }
}

#[derive(Clone)]
pub struct ChunkedStream {
    inner: Arc<Inner>,
}

// новое поколение потока начинается с init и целевого сегмента, skip это смещение внутри него
pub struct HlsSeek {
    pub stream: ChunkedStream,
    pub skip: Duration,
}

#[derive(Clone, Copy)]
struct HlsRange {
    offset: u64,
    len: u64,
}

// общий дисковый склад сегментов для всех поколений одного воспроизведения:
// seek читает уже скачанное с диска, а фоновое первое поколение докачивает префикс
// RAM держит только сегмент в момент сетевой загрузки, temp живет до последнего Arc
struct HlsSession {
    spool: Spool,
    // слот 0 это init, слот i+1 это медиасегмент i
    ranges: Mutex<Vec<Option<HlsRange>>>,
    // разные сегменты качаются параллельно, один индекс ждет своего лидера
    fetch_locks: Vec<AsyncMutex<()>>,
    write_gate: AsyncMutex<()>,
    next_offset: AtomicU64,
    // готовность отдельно от лока: снимок прогресса не ждет диск
    ready: Vec<AtomicBool>,
    // прогресс принадлежит общей сессии, а не поколению: его продолжает и фоновый загрузчик
    progress_cb: Mutex<Option<Arc<dyn Fn(StreamProgress) + Send + Sync>>>,
    last_progress_at: Mutex<Option<Instant>>,
    // постоянный частичный кэш: сессия владеет манифестом и файлом данных
    partial: Option<Arc<PartialFile>>,
    // новые слоты с прошлого коммита манифеста
    dirty: AtomicBool,
}

impl HlsSession {
    fn new(count: usize) -> Self {
        Self {
            // порог 0 сразу уводит сессию на диск, а не копит длинный микс в куче
            spool: Spool::new(0, 0),
            ranges: Mutex::new(vec![None; count + 1]),
            fetch_locks: (0..=count).map(|_| AsyncMutex::new(())).collect(),
            write_gate: AsyncMutex::new(()),
            next_offset: AtomicU64::new(0),
            ready: (0..count).map(|_| AtomicBool::new(false)).collect(),
            progress_cb: Mutex::new(None),
            last_progress_at: Mutex::new(None),
            partial: None,
            dirty: AtomicBool::new(false),
        }
    }

    // сессия из прошлого запуска: готовые слоты читаются с того же файла без сети
    fn restored(count: usize, init: partial::HlsInit) -> Self {
        let partial::HlsInit {
            file,
            spool,
            mut slots,
            next_offset,
        } = init;
        slots.resize(count + 1, None);
        let ranges: Vec<Option<HlsRange>> = slots
            .into_iter()
            .map(|slot| slot.map(|(offset, len)| HlsRange { offset, len }))
            .collect();
        let ready = (0..count)
            .map(|index| AtomicBool::new(ranges.get(index + 1).is_some_and(Option::is_some)))
            .collect();
        Self {
            spool,
            ranges: Mutex::new(ranges),
            fetch_locks: (0..=count).map(|_| AsyncMutex::new(())).collect(),
            write_gate: AsyncMutex::new(()),
            next_offset: AtomicU64::new(next_offset),
            ready,
            progress_cb: Mutex::new(None),
            last_progress_at: Mutex::new(None),
            partial: Some(file),
            dirty: AtomicBool::new(false),
        }
    }

    // новый сегмент готов: публикуем слоты после сброса данных на диск
    fn commit_partial(&self) {
        let Some(partial) = &self.partial else {
            return;
        };
        if !self.dirty.swap(false, Ordering::AcqRel) {
            return;
        }
        let ranges = &self.ranges;
        blocking_io(|| {
            partial.commit_slots(&self.spool, || {
                ranges
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .iter()
                    .map(|slot| slot.map(|range| (range.offset, range.len)))
                    .collect()
            });
        });
    }

    // сегменты уже лежат в общей сессии: новое поколение заберет их без сети,
    // поэтому полоса прогресса не должна падать при каждом seek
    fn buffered_ranges(&self) -> Vec<(usize, usize)> {
        ready_segment_ranges(
            self.ready
                .iter()
                .map(|ready| ready.load(Ordering::Acquire)),
        )
    }

    fn range(&self, slot: usize) -> Option<HlsRange> {
        self.ranges
            .lock()
            .ok()
            .and_then(|ranges| ranges.get(slot).copied().flatten())
    }

    fn read_slot(&self, slot: usize, offset: u64, out: &mut [u8]) -> Result<(), String> {
        let range = self
            .range(slot)
            .ok_or_else(|| format!("hls слот {slot}: диапазон не готов"))?;
        let end = offset
            .checked_add(out.len() as u64)
            .ok_or_else(|| format!("hls слот {slot}: переполнение чтения"))?;
        if end > range.len {
            return Err(format!("hls слот {slot}: чтение за пределами сегмента"));
        }
        let at = range
            .offset
            .checked_add(offset)
            .ok_or_else(|| format!("hls слот {slot}: переполнение адреса"))?;
        self.spool
            .read(at, out)
            .map_err(|err| format!("hls spool read: {err}"))
    }

    fn read_slot_bytes(&self, slot: usize) -> Result<Bytes, String> {
        let range = self
            .range(slot)
            .ok_or_else(|| format!("hls слот {slot}: диапазон не готов"))?;
        let len = usize::try_from(range.len)
            .map_err(|_| format!("hls слот {slot}: слишком большой сегмент"))?;
        let mut out = vec![0u8; len];
        if len > 0 {
            self.read_slot(slot, 0, &mut out)?;
        }
        Ok(Bytes::from(out))
    }

    async fn store_bytes(&self, slot: usize, bytes: &Bytes) -> Result<HlsRange, String> {
        if slot >= self.fetch_locks.len() {
            return Err(format!("hls слот {slot} вне сессии"));
        }
        // offset выделяется под write_gate: после ошибки записи дыра не сдвигает следующие
        let _gate = self.write_gate.lock().await;
        let offset = self.next_offset.load(Ordering::Relaxed);
        let end = offset
            .checked_add(bytes.len() as u64)
            .ok_or_else(|| "hls: размер сессии переполнен".to_string())?;
        if end > MAX_BYTES {
            return Err(format!("файл больше лимита: {end}"));
        }
        let write = || self.spool.write(offset, bytes);
        let written = match tokio::runtime::Handle::try_current() {
            Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
                tokio::task::block_in_place(write)
            }
            _ => write(),
        };
        written.map_err(|err| format!("hls spool write: {err}"))?;
        self.next_offset.store(end, Ordering::Relaxed);
        let range = HlsRange {
            offset,
            len: bytes.len() as u64,
        };
        let mut ranges = self
            .ranges
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        ranges[slot] = Some(range);
        self.dirty.store(true, Ordering::Release);
        Ok(range)
    }

    async fn init_bytes(
        &self,
        client: &Client,
        alt: &Client,
        url: &str,
    ) -> Result<Bytes, String> {
        let lock = self
            .fetch_locks
            .first()
            .ok_or_else(|| "hls сессия без init".to_string())?;
        let _guard = lock.lock().await;
        if self.range(0).is_some() {
            log::debug!("[hls] init: из сессии");
            return self.read_slot_bytes(0);
        }
        let bytes = crate::track_cache::hls::fetch_segment(client, alt, url).await?;
        self.store_bytes(0, &bytes).await?;
        log::debug!("[hls] init: скачан в сессию");
        Ok(bytes)
    }

    async fn segment_len(
        &self,
        index: usize,
        client: &Client,
        alt: &Client,
        url: &str,
    ) -> Result<u64, String> {
        let slot = index
            .checked_add(1)
            .ok_or_else(|| format!("hls сегмент {index} вне сессии"))?;
        let Some(lock) = self.fetch_locks.get(slot) else {
            return Err(format!("hls сегмент {index} вне сессии"));
        };
        let _guard = lock.lock().await;
        if let Some(range) = self.range(slot) {
            if let Some(ready) = self.ready.get(index) {
                ready.store(true, Ordering::Release);
            }
            log::debug!("[hls] сегмент {index}: из сессии");
            return Ok(range.len);
        }
        let bytes = crate::track_cache::hls::fetch_segment(client, alt, url).await?;
        let range = self.store_bytes(slot, &bytes).await?;
        if let Some(ready) = self.ready.get(index) {
            ready.store(true, Ordering::Release);
        }
        log::debug!("[hls] сегмент {index}: скачан в сессию");
        Ok(range.len)
    }
}

fn hls_fork_plan(plan: &Plan, target: Duration) -> Option<(Plan, Duration)> {
    let Plan::Hls {
        init,
        segments,
        segment_durations_ms,
        duration_ms,
        ..
    } = plan
    else {
        return None;
    };
    let (index, skip) =
        crate::track_cache::hls::locate_segment(segment_durations_ms, target)?;
    Some((
        Plan::Hls {
            init: init.clone(),
            segments: segments.clone(),
            segment_durations_ms: segment_durations_ms.clone(),
            duration_ms: *duration_ms,
            start_index: index,
        },
        skip,
    ))
}

// снимок загрузки для ui: общая доля и залитые участки в долях длины трека
pub struct StreamProgress {
    pub value: f64,
    pub ranges: Vec<[f64; 2]>,
}

enum Plan {
    // обычный файл: диапазоны байтов и известная длина
    Ranged { url: String, total: u64 },
    // hls: инициализирующий сегмент и медиа-сегменты по порядку
    Hls {
        init: Option<String>,
        // полный список плейлиста хранится всегда: после перемотки по нему можно прыгнуть назад
        segments: Vec<String>,
        segment_durations_ms: Vec<u64>,
        duration_ms: Option<u64>,
        // с какого сегмента начинается байтовый поток этого поколения
        start_index: usize,
    },
}

struct Resolved {
    plan: Plan,
    info: StreamInfo,
    hint: &'static str,
    total: Option<u64>,
    segments_total: usize,
    renewal: Option<RenewToken>,
}

// подписанный url мог протухнуть: получаем свежий тем же путем, что и первый
async fn renew_plan(token: &RenewToken, client: &Client) -> Result<Plan, String> {
    let info = crate::track_cache::stream_resolver::renew(token)
        .await
        .map_err(|err| err.message)?;
    match token {
        RenewToken::Ytmusic { .. } => {
            let total = match info.content_length.filter(|total| *total > 0) {
                Some(total) => total,
                None => probe_total(client, &info.url).await?,
            };
            Ok(Plan::Ranged {
                url: info.url,
                total,
            })
        }
        RenewToken::Soundcloud { quality, .. } => {
            if info.protocol == "progressive" {
                let total = probe_total(client, &info.url).await?;
                return Ok(Plan::Ranged {
                    url: info.url,
                    total,
                });
            }
            let playlist = tokio::time::timeout(
                crate::track_cache::hls::PREPARE_TIMEOUT + Duration::from_secs(1),
                crate::track_cache::hls::prepare_hls_for_quality(
                    client,
                    &info.url,
                    Some(*quality),
                ),
            )
            .await
            .map_err(|_| "hls playlist: timeout".to_string())??;
            Ok(Plan::Hls {
                init: playlist.init,
                segments: playlist.segments,
                segment_durations_ms: playlist.segment_durations_ms,
                duration_ms: playlist.duration_ms,
                start_index: 0,
            })
        }
    }
}

struct Inner {
    plan: Mutex<Plan>,
    renewal: Option<RenewToken>,
    hint: &'static str,
    // весь набор клиентов одного поколения: старый поток не берет alt из нового
    clients: Arc<ClientSet>,
    info: StreamInfo,
    total: Option<u64>,
    segments_total: usize,
    // сколько сегментов полного плейлиста пропущено до начала этого поколения
    segments_base: usize,
    hls_session: Option<Arc<HlsSession>>,
    // тяжёлые чтения и записи spool идут без лока state; поле объявлено раньше
    // partial, чтобы файл закрылся до его удаления при отменённом partial
    spool: Spool,
    // ranged: постоянный частичный кэш этого поколения
    partial: Option<Arc<PartialFile>>,
    state: Mutex<State>,
    filled: Condvar,
    // будит загрузчик, когда читатель попросил другой участок
    request: Notify,
    // будит prime, finished и ждущих читателей после каждого куска
    progress_notify: Notify,
    progress_cb: Mutex<Option<Arc<dyn Fn(StreamProgress) + Send + Sync>>>,
    last_progress_at: Mutex<Option<Instant>>,
    failure_cb: Mutex<Option<Arc<dyn Fn(String) + Send + Sync>>>,
    // буферизация текущего поколения: callback получает buffering или resumed
    buffer_cb: Mutex<Option<Arc<dyn Fn(&'static str) + Send + Sync>>>,
    buffering: AtomicBool,
    // трек пролистнули: качать дальше ради кэша не нужно
    cancelled: AtomicBool,
    // hover-прогрев: после первого куска ждём play, а не качаем весь трек
    warm: AtomicBool,
    // поколение осталось в фоне докачивать кэш после hls seek: новым open его не отдаем
    detached: AtomicBool,
    // сколько раз уже перевыпускали url: защита от бесконечного 403
    renewals: std::sync::atomic::AtomicU32,
    // докачивать ли пропущенное после seek: нужно только для сохранения в кэш
    fill_holes: AtomicBool,
    // номер текущего читателя: seek и пересборка источника делают старых устаревшими
    seek_epoch: AtomicU64,
    // время начала зонда: поздний отказ не должен помечать более свежую запись
    probe_started_at: i64,
}

#[derive(Clone, Copy)]
struct HlsChunk {
    start: u64,
    end: u64,
    // слот общей дисковой сессии: 0 init, i+1 медиасегмент
    slot: usize,
}

// только метаданные диапазонов и координация загрузки; байты живут в Spool
struct State {
    len: u64,
    // скачанные участки, отсортированы и слиты
    ranges: Vec<(u64, u64)>,
    // hls: логическая карта позиций поколения на слоты общей сессии
    hls_chunks: Vec<HlsChunk>,
    // откуда качать дальше, если никто не попросил другой участок
    cursor: u64,
    requested: Option<u64>,
    // hls: до какой позиции нужно догнать загрузку после seek
    seek_pos: Option<u64>,
    downloaded: u64,
    segments_done: usize,
    complete: bool,
    failed: Option<String>,
}

// одинаковые запросы на один трек делят одну загрузку
static STREAMS: OnceLock<Mutex<HashMap<String, Weak<Inner>>>> = OnceLock::new();
// один резолв на трек и качество: hover, play и очередь не дублируют лестницу
static OPENING: OnceLock<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>> = OnceLock::new();
const OPENING_MAX: usize = 128;

fn open_lock(key: &str) -> Arc<AsyncMutex<()>> {
    let Ok(mut map) = OPENING.get_or_init(|| Mutex::new(HashMap::new())).lock() else {
        return Arc::new(AsyncMutex::new(()));
    };
    if map.len() >= OPENING_MAX {
        map.retain(|_, lock| Arc::strong_count(lock) > 1);
    }
    map.entry(key.to_string())
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone()
}
// detached-поколения hls докачивают кэш в фоне, но не выдаются как активный поток
static BACKGROUND: OnceLock<Mutex<Vec<Weak<Inner>>>> = OnceLock::new();
// скип мог прийти раньше, чем поток успел открыться
static CANCELLED: OnceLock<Mutex<HashSet<u64>>> = OnceLock::new();

fn background_streams() -> &'static Mutex<Vec<Weak<Inner>>> {
    BACKGROUND.get_or_init(|| Mutex::new(Vec::new()))
}

fn remember_background(inner: &Arc<Inner>) {
    if let Ok(mut list) = background_streams().lock() {
        list.retain(|weak| weak.strong_count() > 0);
        list.push(Arc::downgrade(inner));
    }
}

fn cancelled_tracks() -> &'static Mutex<HashSet<u64>> {
    CANCELLED.get_or_init(|| Mutex::new(HashSet::new()))
}

fn is_cancelled(track_id: u64) -> bool {
    cancelled_tracks()
        .lock()
        .map(|tracks| tracks.contains(&track_id))
        .unwrap_or(false)
}

pub fn clear_cancelled(track_id: u64) {
    if let Ok(mut tracks) = cancelled_tracks().lock() {
        tracks.remove(&track_id);
    }
}

fn registry() -> &'static Mutex<HashMap<String, Weak<Inner>>> {
    STREAMS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn registry_key(track_id: u64, quality: AudioQuality) -> String {
    format!("{track_id}:{quality:?}")
}

fn registry_get(key: &str) -> Option<Arc<Inner>> {
    let mut map = registry().lock().ok()?;
    let inner = map.get(key).and_then(Weak::upgrade)?;
    if inner.failed() || inner.cancelled.load(Ordering::Relaxed) {
        map.remove(key);
        return None;
    }
    if inner.detached.load(Ordering::Relaxed) {
        return None;
    }
    Some(inner)
}

fn registry_put(key: String, inner: &Arc<Inner>) {
    let Ok(mut map) = registry().lock() else {
        return;
    };
    map.retain(|_, weak| weak.strong_count() > 0);
    map.insert(key, Arc::downgrade(inner));
}

// фронт пролистнул трек: останавливаем его чанковую загрузку
pub fn cancel_track(track_id: u64) {
    if let Ok(mut tracks) = cancelled_tracks().lock() {
        tracks.insert(track_id);
    }
    let prefix = format!("{track_id}:");
    let Ok(map) = registry().lock() else {
        return;
    };
    for (key, weak) in map.iter() {
        if key.starts_with(&prefix) {
            if let Some(inner) = weak.upgrade() {
                inner.cancel();
            }
        }
    }
    drop(map);
    if let Ok(mut list) = background_streams().lock() {
        list.retain(|weak| {
            let Some(inner) = weak.upgrade() else {
                return false;
            };
            if inner
                .renewal
                .as_ref()
                .and_then(RenewToken::soundcloud_track)
                == Some(track_id)
            {
                inner.cancel();
            }
            true
        });
    }
}

// прогретый поток держим живым до нажатия play: в реестре лежит только слабая
// ссылка, и без сильной загрузчик останавливается на первом же куске
struct Warm {
    inner: Arc<Inner>,
    at: std::time::Instant,
}

// сколько прогретый поток живет без нажатия play
const WARM_TTL: Duration = Duration::from_secs(90);
// каждый прогретый поток тянет сеть: двух хватает на строку под курсором и следующую
const WARM_MAX: usize = 2;

static WARM: OnceLock<Mutex<HashMap<String, Warm>>> = OnceLock::new();

fn warm_streams() -> &'static Mutex<HashMap<String, Warm>> {
    WARM.get_or_init(|| Mutex::new(HashMap::new()))
}

// прогрет ли поток и его ещё можно забрать play без сети
pub fn warm_alive(track_id: u64, quality: AudioQuality) -> bool {
    let key = registry_key(track_id, quality);
    registry_get(&key).is_some_and(|inner| {
        inner.is_warm() && !inner.cancelled.load(Ordering::Relaxed)
    })
}

// планировщик отменяет прогрев: играющий поток не трогаем, его уже забрал play
pub fn cancel_warm(track_id: u64, quality: AudioQuality) {
    let key = registry_key(track_id, quality);
    let mut targets = Vec::new();
    if let Some(map) = WARM.get() {
        if let Ok(mut map) = map.lock() {
            if let Some(warm) = map.remove(&key) {
                targets.push(warm.inner);
            }
        }
    }
    if let Some(inner) = registry_get(&key) {
        if inner.is_warm() {
            targets.push(inner);
        }
    }
    for inner in targets {
        if inner.is_warm() {
            inner.cancel();
        }
    }
}

// смена сетевого поколения: все незанятые play прогревы относятся к старому прокси
pub fn cancel_all_warm() {
    let targets = WARM
        .get()
        .and_then(|map| map.lock().ok().map(|mut map| {
            map.drain().map(|(_, warm)| warm.inner).collect::<Vec<_>>()
        }))
        .unwrap_or_default();
    for inner in targets {
        if inner.is_warm() {
            inner.cancel();
        }
    }
}

fn hold_warm(stream: ChunkedStream, track_id: u64, quality: AudioQuality) {
    let key = registry_key(track_id, quality);
    let mut cancelled = Vec::new();
    let Ok(mut map) = warm_streams().lock() else {
        return;
    };
    map.retain(|_, warm| {
        let keep = warm.at.elapsed() < WARM_TTL && !warm.inner.failed();
        if !keep && warm.inner.is_warm() {
            cancelled.push(warm.inner.clone());
        }
        keep
    });
    while map.len() >= WARM_MAX {
        let oldest = map
            .iter()
            .min_by_key(|(_, warm)| warm.at)
            .map(|(key, _)| key.clone());
        let Some(oldest) = oldest else {
            break;
        };
        if let Some(warm) = map.remove(&oldest) {
            if warm.inner.is_warm() {
                cancelled.push(warm.inner);
            }
        }
    }
    let weak = Arc::downgrade(&stream.inner);
    let at = std::time::Instant::now();
    map.insert(
        key.clone(),
        Warm {
            inner: stream.inner.clone(),
            at,
        },
    );
    drop(map);
    for inner in cancelled {
        inner.cancel();
    }
    // истекший прогрев снимаем сами: иначе без следующего prefetch загрузка
    // и буфер живут до конца процесса
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(WARM_TTL).await;
        let expired = {
            let Ok(mut map) = warm_streams().lock() else {
                return;
            };
            map.get(&key)
                .is_some_and(|warm| {
                    warm.at == at && Weak::ptr_eq(&Arc::downgrade(&warm.inner), &weak)
                })
                .then(|| map.remove(&key))
                .flatten()
        };
        // играющий поток уже снял флаг warm и живёт по своим ссылкам
        if let Some(warm) = expired {
            if warm.inner.is_warm() {
                warm.inner.cancel();
            }
        }
    });
}

// исполнитель задачи планировщика: открывает тёплый поток и держит его до TTL
pub async fn run_warm(
    track_id: u64,
    source: Option<Source>,
    external_id: Option<String>,
    quality: AudioQuality,
    abort: Arc<AtomicBool>,
) -> Result<(), StreamOpenError> {
    let stream = ChunkedStream::open_with_mode(
        track_id,
        source,
        external_id,
        quality,
        true,
        Some(abort.clone()),
    )
    .await?;
    if abort.load(Ordering::Relaxed) || stream.inner.cancelled.load(Ordering::Relaxed) {
        stream.inner.cancel();
        return Err(StreamOpenError::new("cancelled", "прогрев отменён"));
    }
    // уже играющий поток не становится прогретым и не отменяется по таймеру
    if !stream.inner.is_warm() {
        return Ok(());
    }
    hold_warm(stream, track_id, quality);
    log::debug!("[chunked] {track_id}: прогрет к нажатию play");
    Ok(())
}

impl ChunkedStream {
    pub async fn open(
        track_id: u64,
        source: Option<Source>,
        external_id: Option<String>,
        quality: AudioQuality,
    ) -> Result<Self, StreamOpenError> {
        Self::open_with_mode(track_id, source, external_id, quality, false, None).await
    }

    async fn open_with_mode(
        track_id: u64,
        source: Option<Source>,
        external_id: Option<String>,
        quality: AudioQuality,
        warm: bool,
        abort: Option<Arc<AtomicBool>>,
    ) -> Result<Self, StreamOpenError> {
        let aborted = || abort.as_ref().is_some_and(|flag| flag.load(Ordering::Relaxed));
        use crate::track_cache::stream_resolver::{
            ResolvePurpose, ResolveRequest, StreamResolver,
        };
        let started = std::time::Instant::now();
        let probe_started_at = crate::stream_availability::started_at_ms();
        cleanup_stale_spool();
        let key = registry_key(track_id, quality);
        // резолв один на трек и качество: второй вызов дождётся готового потока
        let opening = open_lock(&key);
        let _opening = opening.lock().await;
        if let Some(inner) = registry_get(&key) {
            if !warm {
                if inner.is_warm() {
                    crate::track_cache::prefetch_scheduler::warm_hit(track_id);
                }
                inner.leave_warm();
            }
            log::debug!("[chunked] {track_id}: поток уже открыт, {:?} назад", started.elapsed());
            return Ok(Self { inner });
        }
        if is_cancelled(track_id) {
            return Err(StreamOpenError::from("чанковая загрузка отменена".to_string()));
        }
        let clients = crate::track_cache::http::shared().snapshot();
        let client = clients.client.clone();
        let kind = source.unwrap_or_else(|| Source::from_track_id(track_id));
        // лестница soundcloud одна на поток и полный кэш: здесь только выбор цели
        let resolver = (kind == Source::Soundcloud).then(|| {
            StreamResolver::new(ResolveRequest::new(
                track_id,
                quality,
                if warm {
                    ResolvePurpose::Prefetch
                } else {
                    ResolvePurpose::Streaming
                },
                true,
            ))
        });
        loop {
            if aborted() {
                return Err(StreamOpenError::new("cancelled", "прогрев отменён"));
            }
            if is_cancelled(track_id) {
                return Err(StreamOpenError::from("чанковая загрузка отменена".to_string()));
            }
            let (resolved, candidate) = if let Some(resolver) = &resolver {
                let resolved = resolver.next().await.map_err(StreamOpenError::from_stream)?;
                if aborted() {
                    return Err(StreamOpenError::new("cancelled", "прогрев отменён"));
                }
                let token = resolved.token.clone();
                let label = match &token {
                    RenewToken::Soundcloud { candidate, .. } => format!(
                        "{:?} {} {}",
                        candidate.origin, candidate.protocol, candidate.preset
                    ),
                    RenewToken::Ytmusic { .. } => "yt-dlp".to_string(),
                };
                match resolved_from_soundcloud_info(
                    &client,
                    quality,
                    resolved.info,
                    token.clone(),
                )
                .await
                {
                    Ok(resolved) => (resolved, Some(token)),
                    Err(message) => {
                        if aborted() {
                            return Err(StreamOpenError::new("cancelled", "прогрев отменён"));
                        }
                        log::warn!(
                            "[chunked] {track_id}: кандидат {label} не подготовился: {message}"
                        );
                        let error = classify_media_failure(&message);
                        // сетевая неудача прогрева не должна портить нормальный поток
                        // для попытки пользователя: кандидат не помечаем битым
                        if warm && error.fail == StreamFail::Unavailable {
                            return Err(StreamOpenError::from_stream(error));
                        }
                        resolver.mark_failed(&token, error).await;
                        continue;
                    }
                }
            } else {
                (
                    resolve_ytmusic(&client, track_id, external_id.clone(), quality).await?,
                    None,
                )
            };
            let resolved_at = started.elapsed();
            // пока резолвили, тот же трек мог открыть другой вызов: второй поток на
            // один трек это двойная загрузка, поэтому реестр проверяем еще раз
            if let Some(inner) = registry_get(&key) {
                if !warm {
                    if inner.is_warm() {
                        crate::track_cache::prefetch_scheduler::warm_hit(track_id);
                    }
                    inner.leave_warm();
                }
                log::debug!("[chunked] {track_id}: поток открыт параллельно, беру его");
                return Ok(Self { inner });
            }
            let want = match &resolved.plan {
                Plan::Ranged { total, .. } => PREBUFFER.min(*total),
                Plan::Hls { .. } => HLS_PREBUFFER,
            };
            let fingerprint = partial_fingerprint(&resolved.plan, &resolved.info, resolved.hint);
            let (ranged_init, hls_session) = match &resolved.plan {
                Plan::Ranged { total, .. } => (
                    partial::begin_ranged(kind, track_id, quality, fingerprint, *total),
                    None,
                ),
                Plan::Hls {
                    segments,
                    segment_durations_ms,
                    duration_ms,
                    ..
                } => {
                    let session = match partial::begin_hls(
                        kind,
                        track_id,
                        quality,
                        fingerprint,
                        segments.len(),
                        segment_durations_ms.clone(),
                        *duration_ms,
                    ) {
                        Some(init) => HlsSession::restored(segments.len(), init),
                        None => HlsSession::new(segments.len()),
                    };
                    (None, Some(Arc::new(session)))
                }
            };
            let inner = Inner::build(
                resolved.plan,
                resolved.renewal,
                resolved.hint,
                clients.clone(),
                resolved.info,
                resolved.total,
                resolved.segments_total,
                0,
                hls_session,
                ranged_init,
                probe_started_at,
            );
            if warm {
                inner.warm.store(true, Ordering::Release);
            }
            registry_put(key.clone(), &inner);
            // скип мог прийти между проверкой выше и вставкой в реестр
            if is_cancelled(track_id) || aborted() {
                inner.cancel();
                if aborted() {
                    return Err(StreamOpenError::new("cancelled", "прогрев отменён"));
                }
                return Err(StreamOpenError::from("чанковая загрузка отменена".to_string()));
            }
            let weak = Arc::downgrade(&inner);
            tauri::async_runtime::spawn(run(weak));
            let stream = Self { inner };
            if let Err(err) = stream.prime(want).await {
                stream.cancel();
                if aborted() {
                    return Err(StreamOpenError::new("cancelled", "прогрев отменён"));
                }
                if let (Some(resolver), Some(token)) = (&resolver, &candidate) {
                    let label = match token {
                        RenewToken::Soundcloud { candidate, .. } => format!(
                            "{:?} {} {}",
                            candidate.origin, candidate.protocol, candidate.preset
                        ),
                        RenewToken::Ytmusic { .. } => "ytmusic".to_string(),
                    };
                    log::warn!("[chunked] {track_id}: кандидат {label} не стартовал: {err}");
                    let error = classify_media_failure(&err);
                    // сетевая неудача прогрева не должна помечать нормальный поток
                    if warm && error.fail == StreamFail::Unavailable {
                        return Err(StreamOpenError::from_stream(error));
                    }
                    resolver.mark_failed(token, error).await;
                    continue;
                }
                return Err(StreamOpenError::from(err));
            }
            // по этой строке видно, что именно занимает время до звука
            log::info!(
                "[chunked] {track_id}: поток готов за {:?} (резолв {resolved_at:?}, преролл {:?})",
                started.elapsed(),
                started.elapsed() - resolved_at
            );
            if let Some(RenewToken::Soundcloud { candidate, .. }) = &candidate {
                // поток реально стартовал: успешный источник переживает перезапуск
                crate::stream_availability::record_ok(
                    "soundcloud",
                    track_id,
                    quality.label(),
                    candidate.origin.cache_label(),
                    &candidate.protocol,
                    &candidate.preset,
                );
                log::info!(
                    "[chunked] {track_id}: выбран кандидат {:?} {} {}",
                    candidate.origin,
                    candidate.protocol,
                    candidate.preset
                );
            }
            return Ok(stream);
        }
    }

    pub fn reader(&self) -> ChunkReader {
        ChunkReader {
            inner: self.inner.clone(),
            pos: 0,
            epoch: self.inner.seek_epoch.load(Ordering::SeqCst),
            watchdog: true,
        }
    }

    // фоновый декодер замера громкости не управляет воспроизведением: его таймаут
    // не должен валить поток, а его ожидание не должно показывать буферизацию в ui
    pub fn background_reader(&self) -> ChunkReader {
        ChunkReader {
            inner: self.inner.clone(),
            pos: 0,
            epoch: self.inner.seek_epoch.load(Ordering::SeqCst),
            watchdog: false,
        }
    }

    // источник пересобирают после seek: старые читатели должны сразу выйти из
    // ожидания, а не держать аудиопоток и не валить общий поток по таймауту
    pub fn retire_readers(&self) {
        self.inner.seek_epoch.fetch_add(1, Ordering::SeqCst);
        // лок гарантирует, что старый читатель уже лег в wait до пробуждения
        {
            let _state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            self.inner.filled.notify_all();
        }
    }

    // перемотка hls не тянет префикс: новое поколение начинается с init и целевого сегмента,
    // а декодер пропускает смещение внутри него
    pub fn fork_hls_at(&self, seconds: f64) -> Result<Option<HlsSeek>, String> {
        if !seconds.is_finite() || seconds < 0.0 {
            return Err("invalid hls seek position".into());
        }
        // готовое поколение тоже форкаем: его spool начинается с segments_base,
        // а try_seek декодера считает время от начала этого суффикса и играет не ту позицию
        let target = Duration::from_secs_f64(seconds);
        let Some((plan, skip)) = hls_fork_plan(
            &self.inner.plan.lock().unwrap_or_else(|e| e.into_inner()),
            target,
        ) else {
            return Ok(None);
        };
        let (segments_total, segments_base) = match &plan {
            Plan::Hls {
                segments,
                start_index,
                ..
            } => (segments.len(), *start_index),
            Plan::Ranged { .. } => return Ok(None),
        };
        // оригинал остаётся в фоне докачивать недостающие сегменты в эту же сессию
        self.inner.detached.store(true, Ordering::Relaxed);
        remember_background(&self.inner);
        let inner = Inner::new(
            plan,
            self.inner.renewal.clone(),
            self.inner.hint,
            self.inner.clients.clone(),
            self.inner.info.clone(),
            None,
            segments_total,
            segments_base,
            self.inner.hls_session.clone(),
            self.inner.probe_started_at,
        );
        // активный форк тоже должен отменяться track_cancel_chunked, хотя в registry
        // его нет: иначе скип не остановит его загрузку до замены источника движком
        remember_background(&inner);
        // кэш в фоне докачивает только исходное поколение: форк после замены
        // отменяется движком, его spool больше никому не нужен
        // ошибки и buffering относятся к играющему поколению; прогресс общий в hls_session
        if let Ok(slot) = self.inner.failure_cb.lock() {
            if let Ok(mut target) = inner.failure_cb.lock() {
                *target = slot.clone();
            }
        }
        if let Ok(slot) = self.inner.buffer_cb.lock() {
            if let Ok(mut target) = inner.buffer_cb.lock() {
                *target = slot.clone();
            }
        }
        // фоновый загрузчик кэша больше не играет: его ошибки и buffering не относятся к ui
        if let Ok(mut slot) = self.inner.failure_cb.lock() {
            *slot = None;
        }
        if let Ok(mut slot) = self.inner.buffer_cb.lock() {
            *slot = None;
        }
        if self.inner.buffering.swap(false, Ordering::SeqCst) && !self.inner.is_warm() {
            crate::track_cache::prefetch_scheduler::note_buffering(false);
        }
        log::info!(
            "[chunked] hls seek {seconds:.2}s: сегмент {segments_base} из {segments_total}, пропуск {} мс",
            skip.as_millis()
        );
        let weak = Arc::downgrade(&inner);
        tauri::async_runtime::spawn(run(weak));
        inner.emit_progress(true);
        Ok(Some(HlsSeek {
            stream: Self { inner },
            skip,
        }))
    }

    // у hls длина заранее неизвестна: она появляется только после всех сегментов
    pub fn total(&self) -> Option<u64> {
        self.inner.total
    }

    pub fn duration_ms(&self) -> Option<u64> {
        let plan = self.inner.plan.lock().ok()?;
        match &*plan {
            Plan::Hls { duration_ms, .. } => *duration_ms,
            Plan::Ranged { .. } => None,
        }
    }

    pub fn hint(&self) -> &'static str {
        self.inner.hint
    }

    pub fn info(&self) -> StreamInfo {
        self.inner.info.clone()
    }

    pub fn completed_len(&self) -> Option<u64> {
        let state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        (state.complete && state.failed.is_none()).then_some(state.len)
    }

    // завершенный поток пишется в файл кэша батчами, без Vec на весь трек:
    // ranged берет свой spool, hls собирает логическую карту из общей дисковой сессии
    pub async fn write_to_file(&self, path: &std::path::Path) -> Result<u64, String> {
        let len = self
            .completed_len()
            .ok_or_else(|| "поток ещё не завершён".to_string())?;
        let inner = Arc::clone(&self.inner);
        let path = path.to_path_buf();
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(session) = &inner.hls_session {
                let chunks = inner
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .hls_chunks
                    .clone();
                let copied = copy_hls_chunks_to_file(session, &chunks, &path)?;
                if copied != len {
                    return Err(format!("cache copy: неполный поток {copied} из {len}"));
                }
                Ok(copied)
            } else {
                inner
                    .spool
                    .copy_to_file(len, &path)
                    .map(|_| len)
                    .map_err(|err| format!("cache copy: {err}"))
            }
        })
        .await
        .map_err(|err| format!("cache copy: {err}"))?
    }

    // ждем конца, но бросаем, если поток больше не нужен: иначе скип
    // продолжал бы качать трек до конца ради кэша
    pub async fn finished_while(&self, keep: impl Fn() -> bool) {
        loop {
            let notified = self.inner.progress_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let Ok(state) = self.inner.state.lock() else {
                    return;
                };
                if state.complete || state.failed.is_some() {
                    return;
                }
            }
            if !keep() {
                return;
            }
            tokio::select! {
                _ = notified => {}
                _ = tokio::time::sleep(LIVENESS_TICK) => {}
            }
        }
    }

    pub fn set_progress(&self, callback: Arc<dyn Fn(StreamProgress) + Send + Sync>) {
        if let Some(session) = &self.inner.hls_session {
            if let Ok(mut slot) = session.progress_cb.lock() {
                *slot = Some(callback);
            }
        } else if let Ok(mut slot) = self.inner.progress_cb.lock() {
            *slot = Some(callback);
        }
        self.inner.emit_progress(true);
    }

    // поток умер уже во время игры: фронт может откатиться на полную загрузку
    pub fn set_failure(&self, callback: Arc<dyn Fn(String) + Send + Sync>) {
        if let Ok(mut slot) = self.inner.failure_cb.lock() {
            *slot = Some(callback);
        }
    }

    pub fn set_buffer_listener(&self, callback: Arc<dyn Fn(&'static str) + Send + Sync>) {
        if let Ok(mut slot) = self.inner.buffer_cb.lock() {
            *slot = Some(callback);
        }
    }

    pub fn cancel(&self) {
        self.inner.cancel();
    }

    pub fn cancelled(&self) -> bool {
        self.inner.cancelled.load(Ordering::Relaxed)
    }

    // если кэш не нужен, после seek не докачиваем пропущенное начало
    pub fn set_fill_holes(&self, fill: bool) {
        self.inner.fill_holes.store(fill, Ordering::Relaxed);
    }

    // первое поколение с включенным кэшем не отменяем после seek: оно докачивает
    // пропущенные сегменты в общую сессию, пока новое поколение играет с середины
    pub fn fills_cache(&self) -> bool {
        self.inner.fill_holes.load(Ordering::Relaxed)
    }

    // ждем первый кусок: без него декодеру нечего разбирать
    async fn prime(&self, want: u64) -> Result<(), String> {
        let deadline = Instant::now() + PRIME_TIMEOUT;
        loop {
            let notified = self.inner.progress_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let state = self.lock();
                if self.inner.cancelled.load(Ordering::Relaxed) {
                    return Err("чанковая загрузка отменена".into());
                }
                if let Some(failed) = &state.failed {
                    return Err(failed.clone());
                }
                if let Some((0, end)) = state.ranges.first().copied() {
                    if end >= want || state.complete {
                        return Ok(());
                    }
                }
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err("поток не успел начаться".into());
            }
            if tokio::time::timeout(left, notified).await.is_err() {
                return Err("поток не успел начаться".into());
            }
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Inner {
    #[allow(clippy::too_many_arguments)]
    fn new(
        plan: Plan,
        renewal: Option<RenewToken>,
        hint: &'static str,
        clients: Arc<ClientSet>,
        info: StreamInfo,
        total: Option<u64>,
        segments_total: usize,
        segments_base: usize,
        hls_session: Option<Arc<HlsSession>>,
        probe_started_at: i64,
    ) -> Arc<Self> {
        Self::build(
            plan,
            renewal,
            hint,
            clients,
            info,
            total,
            segments_total,
            segments_base,
            hls_session,
            None,
            probe_started_at,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn build(
        plan: Plan,
        renewal: Option<RenewToken>,
        hint: &'static str,
        clients: Arc<ClientSet>,
        info: StreamInfo,
        total: Option<u64>,
        segments_total: usize,
        segments_base: usize,
        hls_session: Option<Arc<HlsSession>>,
        ranged_init: Option<RangedInit>,
        probe_started_at: i64,
    ) -> Arc<Self> {
        let (capacity, hls_session) = match &plan {
            Plan::Ranged { total, .. } => ((*total).min(16 * 1024 * 1024) as usize, None),
            Plan::Hls { segments, .. } => (
                HLS_PREBUFFER as usize,
                Some(
                    hls_session
                        .unwrap_or_else(|| Arc::new(HlsSession::new(segments.len()))),
                ),
            ),
        };
        let (spool, partial, ranges, len, downloaded): (
            Spool,
            Option<Arc<PartialFile>>,
            Vec<(u64, u64)>,
            u64,
            u64,
        ) = match ranged_init {
            Some(init) => {
                let len = init.ranges.last().map(|(_, end)| *end).unwrap_or(0);
                let downloaded = init.ranges.iter().map(|(start, end)| end - start).sum();
                (init.spool, Some(init.file), init.ranges, len, downloaded)
            }
            None => (
                Spool::new(capacity, SPOOL_THRESHOLD),
                None,
                Vec::new(),
                0,
                0,
            ),
        };
        let complete = total.is_some_and(|total| covers(&ranges, total));
        Arc::new(Inner {
            plan: Mutex::new(plan),
            renewal,
            hint,
            clients,
            info,
            total,
            segments_total,
            segments_base,
            hls_session,
            partial,
            spool,
            state: Mutex::new(State {
                len,
                ranges,
                hls_chunks: Vec::new(),
                cursor: len,
                requested: None,
                seek_pos: None,
                downloaded,
                segments_done: 0,
                complete,
                failed: None,
            }),
            filled: Condvar::new(),
            request: Notify::new(),
            progress_notify: Notify::new(),
            progress_cb: Mutex::new(None),
            last_progress_at: Mutex::new(None),
            failure_cb: Mutex::new(None),
            buffer_cb: Mutex::new(None),
            buffering: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            warm: AtomicBool::new(false),
            detached: AtomicBool::new(false),
            renewals: std::sync::atomic::AtomicU32::new(0),
            fill_holes: AtomicBool::new(true),
            seek_epoch: AtomicU64::new(1),
            probe_started_at,
        })
    }

    // ranged: манифест публикуется после полного тела запроса или при остановке
    fn commit_ranged_partial(&self) {
        let Some(partial) = &self.partial else {
            return;
        };
        let ranges = || {
            self.state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .ranges
                .clone()
        };
        blocking_io(|| partial.commit_ranges(&self.spool, ranges));
    }

    // байты диапазона могут приходить частями: каждая часть сразу доступна
    // читателю, поэтому декодер начинает звучать, не дожидаясь конца куска
    fn put_range(&self, start: u64, bytes: Bytes) -> bool {
        if bytes.is_empty() {
            return false;
        }
        let Some(end) = start.checked_add(bytes.len() as u64) else {
            self.fail("spool write: адрес диапазона переполнен".into());
            return false;
        };
        // диск и memcpy идут до лока метаданных; читатель увидит диапазон
        // только после успешной записи всех байтов
        let write = || self.spool.write(start, &bytes);
        let written = match tokio::runtime::Handle::try_current() {
            Ok(handle)
                if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread =>
            {
                // pwrite и перенос spool не должны занимать tokio-worker сетевого цикла
                tokio::task::block_in_place(write)
            }
            _ => write(),
        };
        if let Err(err) = written {
            self.fail(format!("spool write: {err}"));
            return false;
        }
        let complete;
        {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.len = state.len.max(end);
            add_range(&mut state.ranges, start, end);
            state.cursor = state.cursor.max(end);
            state.downloaded = state.downloaded.saturating_add(bytes.len() as u64);
            if let Some(total) = self.total {
                state.complete = covers(&state.ranges, total);
            }
            if state.seek_pos.is_some_and(|target| state.len >= target) {
                state.seek_pos = None;
            }
            complete = state.complete;
        }
        self.filled.notify_all();
        self.progress_notify.notify_waiters();
        // ranged-части приходят сюда мимо put_at: прогресс должен идти и у них
        self.emit_progress(complete);
        true
    }

    // hls: байты уже лежат в общей дисковой сессии, поколение хранит только
    // логическую карту слотов и читает из сессии без копии в собственный spool
    fn append_hls_len(&self, slot: usize, len: u64, media_segment: bool) {
        {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let start = state.len;
            let Some(end) = start.checked_add(len) else {
                drop(state);
                self.fail("файл больше лимита: адрес переполнен".into());
                return;
            };
            if end > MAX_BYTES {
                drop(state);
                self.fail(format!("файл больше лимита: {end}"));
                return;
            }
            if media_segment {
                state.segments_done += 1;
            }
            if len > 0 {
                state.hls_chunks.push(HlsChunk { start, end, slot });
                add_range(&mut state.ranges, start, end);
            }
            state.len = end;
            state.cursor = state.cursor.max(end);
            state.downloaded = state.downloaded.saturating_add(len);
            if state.seek_pos.is_some_and(|target| state.len >= target) {
                state.seek_pos = None;
            }
        }
        self.filled.notify_all();
        self.progress_notify.notify_waiters();
        self.emit_progress(false);
    }

    fn read_hls_slot(&self, slot: usize, offset: u64, out: &mut [u8]) -> Result<(), String> {
        self.hls_session
            .as_ref()
            .ok_or_else(|| "hls сессия не создана".to_string())?
            .read_slot(slot, offset, out)
    }

    fn finish(&self) {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .complete = true;
        self.commit_ranged_partial();
        self.set_buffering(false);
        self.filled.notify_all();
        self.progress_notify.notify_waiters();
        self.emit_progress(true);
    }

    fn set_buffering(&self, waiting: bool) {
        let was = self.buffering.swap(waiting, Ordering::SeqCst);
        if was == waiting {
            return;
        }
        // буферизация играющего потока приоритетнее фонового прогрева
        if !self.is_warm() {
            crate::track_cache::prefetch_scheduler::note_buffering(waiting);
        }
        let callback = self
            .buffer_cb
            .lock()
            .ok()
            .and_then(|slot| slot.clone());
        if let Some(callback) = callback {
            callback(if waiting { "buffering" } else { "resumed" });
        }
    }

    // терминальный отказ медиа: кандидат уходит в короткий карантин, а фронт
    // переоткрывает поток уже со следующего формата лестницы
    fn fail_candidate(&self, message: String) {
        self.commit_ranged_partial();
        if let Some(RenewToken::Soundcloud {
            track_id,
            quality,
            candidate,
        }) = &self.renewal
        {
            mark_candidate_failed(
                *track_id,
                *quality,
                candidate,
                classify_media_failure(&message),
                self.probe_started_at,
            );
        }
        self.fail(message);
    }

    fn fail(&self, message: String) {
        {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.failed.is_some() {
                return;
            }
            state.failed = Some(message.clone());
        }
        self.set_buffering(false);
        let callback = self
            .failure_cb
            .lock()
            .ok()
            .and_then(|slot| slot.clone());
        if let Some(callback) = callback {
            callback(message);
        }
        self.filled.notify_all();
        self.progress_notify.notify_waiters();
    }

    fn failed(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .failed
            .is_some()
    }

    fn is_warm(&self) -> bool {
        self.warm.load(Ordering::Acquire)
    }

    // play или очередь забрали прогретый поток: снимаем прогрев и будим загрузчик
    fn leave_warm(self: &Arc<Self>) {
        if let Some(map) = WARM.get() {
            if let Ok(mut map) = map.lock() {
                map.retain(|_, warm| !Arc::ptr_eq(&warm.inner, self));
            }
        }
        if self.warm.swap(false, Ordering::AcqRel) {
            self.request.notify_one();
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
        self.set_buffering(false);
        {
            // будим и ждущих на filled: без этого читатель спит до конца READ_WAIT
            let _state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            self.filled.notify_all();
        }
        self.request.notify_one();
        self.progress_notify.notify_waiters();
    }

    fn allow_renewal(&self) -> bool {
        self.renewals.fetch_add(1, Ordering::Relaxed) < 2
    }

    fn replace_segments(
        &self,
        new: Vec<String>,
        new_durations: Vec<u64>,
    ) -> Result<Vec<String>, String> {
        let mut plan = self
            .plan
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match &mut *plan {
            Plan::Hls {
                segments,
                segment_durations_ms,
                start_index,
                ..
            } => {
                if segments.len() != new.len() || segment_durations_ms.len() != new_durations.len() {
                    return Err("hls: число сегментов изменилось".into());
                }
                *segments = new;
                *segment_durations_ms = new_durations;
                // локальный список загрузчика начинается с его start_index, а не с нуля
                Ok(segments[*start_index..].to_vec())
            }
            Plan::Ranged { .. } => Err("hls: поток уже не сегментный".into()),
        }
    }

    fn replace_url(&self, url: String, total: u64) -> Result<(), String> {        let mut plan = self
            .plan
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match &mut *plan {
            Plan::Ranged {
                url: current,
                total: current_total,
            } => {
                if *current_total != total {
                    return Err(format!(
                        "после перевыпуска url длина изменилась: {current_total} -> {total}"
                    ));
                }
                *current = url;
                Ok(())
            }
            Plan::Hls { .. } => Err("hls url renewal is not supported".into()),
        }
    }

    fn snapshot(&self) -> StreamProgress {
        let hls_durations = if self.segments_total > 0 {
            match &*self
                .plan
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
            {
                Plan::Hls {
                    segment_durations_ms,
                    ..
                } => Some(segment_durations_ms.clone()),
                Plan::Ranged { .. } => None,
            }
        } else {
            None
        };
        let session_ranges = self
            .hls_session
            .as_ref()
            .map(|session| session.buffered_ranges());
        let state = match self.state.lock() {
            Ok(state) => state,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(total) = self.total {
            if total > 0 {
                // считаем покрытие диапазонов, а не скачанные байты: после
                // перевыпуска url те же байты качаются дважды, и прогресс
                // перелетал за 100 процентов
                let covered: u64 = state
                    .ranges
                    .iter()
                    .map(|(start, end)| end - start)
                    .sum();
                let value = (covered as f64 / total as f64).clamp(0.0, 1.0);
                let ranges = state
                    .ranges
                    .iter()
                    .map(|(start, end)| {
                        [
                            (*start as f64 / total as f64).clamp(0.0, 1.0),
                            (*end as f64 / total as f64).clamp(0.0, 1.0),
                        ]
                    })
                    .collect();
                return StreamProgress { value, ranges };
            }
        }
        if self.segments_total > 0 {
            // прогресс всегда в долях полного плейлиста, даже если поколение началось с середины
            let base = self.segments_base.min(self.segments_total);
            let done = base.saturating_add(state.segments_done).min(self.segments_total);
            let fallback_value = done as f64 / self.segments_total as f64;
            // полоса живёт в секундах, поэтому границы сегментов переводим по EXTINF,
            // а не по их количеству: последний сегмент обычно короче остальных
            if let (Some(segments), Some(durations)) = (
                session_ranges,
                hls_durations
                    .as_deref()
                    .filter(|durations| durations.len() == self.segments_total),
            ) {
                let ranges: Vec<[f64; 2]> = segments
                    .iter()
                    .filter_map(|&(from, to)| hls_range_fraction(durations, from, to))
                    .collect();
                // одно и то же хранилище для всех поколений: seek не сбрасывает прогресс
                let value = ranges
                    .iter()
                    .map(|range| range[1] - range[0])
                    .sum::<f64>()
                    .clamp(0.0, 1.0);
                return StreamProgress { value, ranges };
            }
            let ranges = if done > base {
                vec![[base as f64 / self.segments_total as f64, fallback_value]]
            } else {
                Vec::new()
            };
            return StreamProgress {
                value: fallback_value,
                ranges,
            };
        }
        StreamProgress {
            value: 0.0,
            ranges: Vec::new(),
        }
    }

    // force нужен на старте/конце: иначе финальный кадр мог попасть под троттлинг
    fn emit_progress(&self, force: bool) {
        let callback = match &self.hls_session {
            Some(session) => session.progress_cb.lock().ok().and_then(|slot| slot.clone()),
            None => self.progress_cb.lock().ok().and_then(|slot| slot.clone()),
        };
        let Some(callback) = callback else {
            return;
        };
        let last_progress_at = self
            .hls_session
            .as_ref()
            .map(|session| &session.last_progress_at)
            .unwrap_or(&self.last_progress_at);
        match last_progress_at.lock() {
            Ok(mut last) => {
                if !force && last.is_some_and(|at| at.elapsed() < PROGRESS_INTERVAL) {
                    return;
                }
                *last = Some(Instant::now());
            }
            Err(_) => return,
        }
        callback(self.snapshot());
    }
}

// полный hls собирается из общей дисковой сессии в порядке логической карты
// поколения: init первым, затем медиасегменты суффикса
fn copy_hls_chunks_to_file(
    session: &HlsSession,
    chunks: &[HlsChunk],
    path: &std::path::Path,
) -> Result<u64, String> {
    let mut file =
        std::fs::File::create(path).map_err(|err| format!("cache copy: {err}"))?;
    let mut buf = vec![0u8; 256 * 1024];
    let mut copied = 0u64;
    for chunk in chunks {
        let total = chunk.end - chunk.start;
        let mut at = 0u64;
        while at < total {
            let take = (total - at).min(buf.len() as u64) as usize;
            session.read_slot(chunk.slot, at, &mut buf[..take])?;
            file.write_all(&buf[..take])
                .map_err(|err| format!("cache copy: {err}"))?;
            at += take as u64;
            copied += take as u64;
        }
    }
    file.flush().map_err(|err| format!("cache copy: {err}"))?;
    Ok(copied)
}

// читатель для rodio: ждет нужный участок, а не конец файла
pub struct ChunkReader {
    inner: Arc<Inner>,
    pos: u64,
    // при смене номера старый читатель выходит из ожидания с ошибкой только себе
    epoch: u64,
    watchdog: bool,
}

impl ChunkReader {
    fn note_buffering(&self, waiting: bool) {
        if self.watchdog {
            self.inner.set_buffering(waiting);
        }
    }
}

// сколько байтов уже подошло именно к позиции читателя: чужие диапазоны
// впереди или позади не должны продлевать ожидание дыры
fn useful_progress(state: &State, pos: u64) -> u64 {
    if let Some((_, end)) = range_at(&state.ranges, pos) {
        return end;
    }
    state
        .ranges
        .iter()
        .filter(|(start, _)| *start <= pos)
        .map(|(_, end)| *end)
        .max()
        .unwrap_or(0)
}

impl Read for ChunkReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        let mut state = self
            .inner
            .state
            .lock()
            .map_err(|_| io::Error::other("буфер потока отравлен"))?;
        let mut progress = useful_progress(&state, self.pos);
        let mut deadline = Instant::now() + READ_WAIT;
        loop {
            if self.inner.cancelled.load(Ordering::Relaxed) {
                return Err(io::Error::other("чанковая загрузка отменена"));
            }
            if self.epoch != self.inner.seek_epoch.load(Ordering::SeqCst) {
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "читатель потока заменен после перемотки",
                ));
            }
            if let Some((_, end)) = range_at(&state.ranges, self.pos) {
                let chunk = if state.hls_chunks.is_empty() {
                    None
                } else {
                    match hls_chunk_at(&state, self.pos) {
                        Some(chunk) => Some(chunk),
                        None => {
                            drop(state);
                            return Err(io::Error::other("hls: нет чанка для позиции"));
                        }
                    }
                };
                let count = out.len().min(
                    chunk
                        .map(|chunk| (chunk.end - self.pos) as usize)
                        .unwrap_or((end - self.pos) as usize),
                );
                let start = self.pos;
                // лок нужен только чтобы узнать доступный диапазон и слот; читаем без него
                drop(state);
                let read = match chunk {
                    Some(chunk) => self.inner.read_hls_slot(
                        chunk.slot,
                        start - chunk.start,
                        &mut out[..count],
                    ),
                    None => self
                        .inner
                        .spool
                        .read(start, &mut out[..count])
                        .map_err(|err| err.to_string()),
                };
                if let Err(err) = read {
                    self.inner.fail(format!("spool read: {err}"));
                    return Err(io::Error::other(format!("spool read: {err}")));
                }
                self.pos += count as u64;
                self.note_buffering(false);
                return Ok(count);
            }
            if self
                .inner
                .total
                .is_some_and(|total| self.pos >= total)
            {
                self.note_buffering(false);
                return Ok(0);
            }
            if let Some(failed) = &state.failed {
                return Err(io::Error::other(failed.clone()));
            }
            if state.complete {
                self.note_buffering(false);
                if self.pos >= state.len {
                    return Ok(0);
                }
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "в потоке не хватает участка",
                ));
            }
            let now_progress = useful_progress(&state, self.pos);
            if now_progress != progress {
                progress = now_progress;
                deadline = Instant::now() + READ_WAIT;
            }
            // просим загрузчик прыгнуть к недостающему участку; если он уже
            // качается, загрузчик сам проигнорирует запрос
            if self.inner.total.is_some() && state.requested.is_none() {
                state.requested = Some(self.pos);
                self.inner.request.notify_one();
            }
            self.note_buffering(true);
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                let current = self.epoch == self.inner.seek_epoch.load(Ordering::SeqCst);
                drop(state);
                if !current {
                    return Err(io::Error::new(
                        io::ErrorKind::Interrupted,
                        "читатель потока заменен после перемотки",
                    ));
                }
                if self.watchdog {
                    self.inner.fail_candidate(format!(
                        "поток не отдал нужный участок за {} с",
                        READ_WAIT.as_secs()
                    ));
                }
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "поток не отдал нужный участок",
                ));
            }
            let (guard, timeout) = self
                .inner
                .filled
                .wait_timeout(state, left)
                .map_err(|_| io::Error::other("буфер потока отравлен"))?;
            state = guard;
            if timeout.timed_out() {
                let after = useful_progress(&state, self.pos);
                if after != progress {
                    progress = after;
                    deadline = Instant::now() + READ_WAIT;
                    continue;
                }
                let current = self.epoch == self.inner.seek_epoch.load(Ordering::SeqCst);
                drop(state);
                if !current {
                    // старый читатель после перемотки не должен валить общий поток
                    return Err(io::Error::new(
                        io::ErrorKind::Interrupted,
                        "читатель потока заменен после перемотки",
                    ));
                }
                if self.watchdog {
                    self.inner.fail_candidate(format!(
                        "поток не отдал нужный участок за {} с",
                        READ_WAIT.as_secs()
                    ));
                }
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "поток перестал приходить",
                ));
            }
        }
    }
}

impl Seek for ChunkReader {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let target = match pos {
            SeekFrom::Start(offset) => i128::from(offset),
            SeekFrom::Current(delta) => i128::from(self.pos) + i128::from(delta),
            SeekFrom::End(delta) => {
                let end = self.inner.total.unwrap_or_else(|| {
                    self.inner
                        .state
                        .lock()
                        .map(|state| state.len)
                        .unwrap_or(0)
                });
                i128::from(end) + i128::from(delta)
            }
        };
        if target < 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "нельзя перемотать до начала",
            ));
        }
        self.pos = target as u64;
        // этот читатель становится текущим, прежние выходят из ожидания с ошибкой
        let epoch = self.inner.seek_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        self.epoch = epoch;
        // hls не умеет прыгать по файлу: читатель ждет, пока
        // последовательная загрузка дойдет до этой позиции
        if let Some(total) = self.inner.total {
            if self.pos < total {
                let mut state = self
                    .inner
                    .state
                    .lock()
                    .map_err(|_| io::Error::other("буфер потока отравлен"))?;
                if range_at(&state.ranges, self.pos).is_none() {
                    state.requested = Some(self.pos);
                    drop(state);
                    self.inner.request.notify_one();
                }
            }
        } else {
            // hls: просим загрузчик догнать позицию большим prefetch; возврат
            // назад в уже скачанное снимает прежнюю цель
            let mut state = self
                .inner
                .state
                .lock()
                .map_err(|_| io::Error::other("буфер потока отравлен"))?;
            if self.pos > state.len {
                state.seek_pos = Some(self.pos);
                drop(state);
                self.inner.request.notify_one();
            } else {
                state.seek_pos = None;
            }
        }
        {
            let _state = self
                .inner
                .state
                .lock()
                .map_err(|_| io::Error::other("буфер потока отравлен"))?;
            self.inner.filled.notify_all();
        }
        Ok(self.pos)
    }
}

async fn run(weak: Weak<Inner>) {
    let hls = {
        let Some(inner) = weak.upgrade() else {
            return;
        };
        let plan = inner
            .plan
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        matches!(&*plan, Plan::Hls { .. })
    };
    if hls {
        run_hls(weak).await;
    } else {
        run_ranged(weak).await;
    }
}

async fn run_ranged(weak: Weak<Inner>) {
    loop {
        let Some(inner) = weak.upgrade() else {
            return;
        };
        let (mut url, total) = {
            let plan = inner
                .plan
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match &*plan {
                Plan::Ranged { url, total } => (url.clone(), *total),
                _ => return,
            }
        };
        // адаптивный кусок для media-хоста в режиме обхода, иначе обычные крупные
        let bypass_chunk = if crate::track_cache::range_limit::applies(&url) {
            match crate::track_cache::range_limit::plan(&inner.clients.client, &url).await {
                crate::track_cache::range_limit::RangeMode::Chunks(size) => Some(size),
                crate::track_cache::range_limit::RangeMode::Normal => None,
            }
        } else {
            None
        };
        let mut tasks: JoinSet<(u64, Result<Bytes, String>)> = JoinSet::new();
        // отдельное окно докачки цели перемотки: основной поток для кэша не бросаем
        let mut ahead_tasks: JoinSet<(u64, Result<Bytes, String>)> = JoinSet::new();
        let mut next = 0u64;
        // начало окна уже выданных [window_start, next): просьба внутри окна
        // означает, что кусок уже качается, и отменять остальные нельзя
        let mut window_start = 0u64;
        // первый кусок после прыжка маленький, дальше обычный
        let mut small_first = false;
        let mut ahead_active = false;
        let mut ahead_start = 0u64;
        let mut ahead_next = 0u64;
        let mut ahead_limit = 0u64;
        let mut ahead_small_first = false;
        let mut failures = 0u32;
        loop {
            if inner.cancelled.load(Ordering::Relaxed) || Arc::strong_count(&inner) == 1 {
                tasks.abort_all();
                ahead_tasks.abort_all();
                inner.commit_ranged_partial();
                return;
            }
            let requested = {
                let mut state = inner
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                state.requested.take()
            };
            if let Some(target) = requested {
                let target = target.min(total.saturating_sub(1));
                let in_main = target >= window_start && target < next;
                let ahead_end = ahead_next.max(ahead_limit);
                let in_ahead = ahead_active && target >= ahead_start && target < ahead_end;
                if !in_main && !in_ahead {
                    if inner.fill_holes.load(Ordering::Relaxed) {
                        if ahead_active && target == ahead_next {
                            // читатель дошел до края упреждения: продлеваем окно,
                            // не бросая уже идущие ahead-задачи
                            ahead_limit = ahead_limit.max(target.saturating_add(AHEAD_WINDOW));
                        } else {
                            // кэш докачиваем последовательно: основной поток продолжает
                            // идти, а цель перемотки качает отдельная пара соединений
                            ahead_tasks.abort_all();
                            ahead_tasks = JoinSet::new();
                            ahead_active = true;
                            ahead_start = target;
                            ahead_next = target;
                            ahead_limit = target.saturating_add(AHEAD_WINDOW);
                            ahead_small_first = true;
                        }
                    } else {
                        tasks.abort_all();
                        tasks = JoinSet::new();
                        next = target;
                        window_start = target;
                        small_first = true;
                    }
                }
            }
            while tasks.len() < RANGE_CONNECTIONS && next < total {
                // прогрев к нажатию play забирает только первый буфер, остальное после играть
                if inner.is_warm() && next >= FIRST_CHUNK.min(total) {
                    break;
                }
                // после прыжка или перевыпуска url уже скачанные диапазоны
                // не качаем заново
                let covered_to = {
                    let state = inner
                        .state
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    range_at(&state.ranges, next).map(|(_, end)| end)
                };
                if let Some(end) = covered_to {
                    next = end.max(next);
                    continue;
                }
                let size = bypass_chunk.unwrap_or(if small_first {
                    SEEK_CHUNK
                } else if next == 0 {
                    FIRST_CHUNK
                } else {
                    CHUNK
                });
                small_first = false;
                let end = (next + size - 1).min(total - 1);
                spawn_range_task(&mut tasks, &inner, &url, next, end, total);
                next = end + 1;
            }
            if ahead_active {
                let ahead_ceiling = ahead_limit.min(total);
                while ahead_tasks.len() < AHEAD_CONNECTIONS && ahead_next < ahead_ceiling {
                    let covered_to = {
                        let state = inner
                            .state
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        range_at(&state.ranges, ahead_next).map(|(_, end)| end)
                    };
                    if let Some(end) = covered_to {
                        ahead_next = end.max(ahead_next);
                        continue;
                    }
                    let size = bypass_chunk.unwrap_or(if ahead_small_first {
                        SEEK_CHUNK
                    } else {
                        CHUNK
                    });
                    ahead_small_first = false;
                    let end = (ahead_next + size - 1).min(total - 1);
                    spawn_range_task(&mut ahead_tasks, &inner, &url, ahead_next, end, total);
                    ahead_next = end + 1;
                }
                if ahead_next >= total && ahead_tasks.is_empty() {
                    ahead_active = false;
                }
            }
            if tasks.is_empty() {
                // припаркованный прогрев не ищет дыры: он ждёт play, а не добирает файл
                let parked = inner.is_warm() && next >= FIRST_CHUNK.min(total);
                let missing = if !parked && inner.fill_holes.load(Ordering::Relaxed) {
                    let state = inner
                        .state
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if state.complete {
                        None
                    } else {
                        next_missing(&state.ranges, total)
                    }
                } else {
                    None
                };
                if let Some(missing) = missing {
                    next = missing;
                    window_start = missing;
                    small_first = true;
                    continue;
                }
                let covered = {
                    let state = inner
                        .state
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    covers(&state.ranges, total)
                };
                if covered {
                    inner.finish();
                    tasks.abort_all();
                    ahead_tasks.abort_all();
                    return;
                }
                if ahead_tasks.is_empty() {
                    // ждем, пока читатель попросит пропущенный участок
                    tokio::select! {
                        _ = inner.request.notified() => {}
                        _ = tokio::time::sleep(LIVENESS_TICK) => {
                            if inner.cancelled.load(Ordering::Relaxed)
                                || Arc::strong_count(&inner) == 1
                            {
                                inner.commit_ranged_partial();
                                return;
                            }
                        }
                    }
                    continue;
                }
            }
            tokio::select! {
                joined = tasks.join_next(), if !tasks.is_empty() => {
                    match joined {
                        Some(Ok((_, Ok(_)))) => {
                            failures = 0;
                            if inner.state.lock().map(|state| state.complete).unwrap_or(false) {
                                tasks.abort_all();
                                ahead_tasks.abort_all();
                                inner.finish();
                                return;
                            }
                            inner.commit_ranged_partial();
                        }
                        Some(Ok((start, Err(message)))) => {
                            let renewed = if is_expired(&message) {
                                renew_ranged_url(&inner).await
                            } else {
                                None
                            };
                            if let Some(fresh) = renewed {
                                // локальный url тоже обновляем: иначе повтор
                                // продолжает ходить по протухшей ссылке
                                url = fresh;
                                tasks.abort_all();
                                tasks = JoinSet::new();
                                ahead_tasks.abort_all();
                                ahead_tasks = JoinSet::new();
                                ahead_active = false;
                                next = start;
                                window_start = start;
                                small_first = false;
                                inner.filled.notify_all();
                                continue;
                            }
                            failures += 1;
                            if failures > CHUNK_FAILURE_ROUNDS || !failure_retryable(&message) {
                                tasks.abort_all();
                                ahead_tasks.abort_all();
                                inner.fail_candidate(message);
                                return;
                            }
                            tokio::time::sleep(crate::api::core::retry::delay_for(failures, None)).await;
                            tasks.abort_all();
                            tasks = JoinSet::new();
                            next = start;
                            window_start = start;
                            small_first = false;
                            inner.filled.notify_all();
                        }
                        Some(Err(err)) => {
                            log::warn!("[chunked] задача чанка завершилась: {err}");
                            tasks.abort_all();
                            ahead_tasks.abort_all();
                            inner.fail_candidate(format!("чанк: {err}"));
                            return;
                        }
                        None => {}
                    }
                }
                joined = ahead_tasks.join_next(), if !ahead_tasks.is_empty() => {
                    match joined {
                        Some(Ok((_, Ok(_)))) => {
                            failures = 0;
                            if inner.state.lock().map(|state| state.complete).unwrap_or(false) {
                                tasks.abort_all();
                                ahead_tasks.abort_all();
                                inner.finish();
                                return;
                            }
                            inner.commit_ranged_partial();
                        }
                        Some(Ok((_, Err(message)))) => {
                            let renewed = if is_expired(&message) {
                                renew_ranged_url(&inner).await
                            } else {
                                None
                            };
                            if let Some(fresh) = renewed {
                                url = fresh;
                                tasks.abort_all();
                                tasks = JoinSet::new();
                                ahead_tasks.abort_all();
                                ahead_tasks = JoinSet::new();
                                ahead_active = false;
                                next = window_start;
                                small_first = false;
                                inner.filled.notify_all();
                                continue;
                            }
                            failures += 1;
                            if failures > CHUNK_FAILURE_ROUNDS || !failure_retryable(&message) {
                                tasks.abort_all();
                                ahead_tasks.abort_all();
                                inner.fail_candidate(message);
                                return;
                            }
                            tokio::time::sleep(crate::api::core::retry::delay_for(failures, None)).await;
                            ahead_tasks.abort_all();
                            ahead_tasks = JoinSet::new();
                            ahead_next = ahead_start;
                            ahead_limit = ahead_start.saturating_add(AHEAD_WINDOW);
                            ahead_small_first = false;
                            ahead_active = true;
                            inner.filled.notify_all();
                        }
                        Some(Err(err)) => {
                            log::warn!("[chunked] задача докачки завершилась: {err}");
                            tasks.abort_all();
                            ahead_tasks.abort_all();
                            inner.fail_candidate(format!("чанк: {err}"));
                            return;
                        }
                        None => {}
                    }
                }
                _ = inner.request.notified() => {}
                _ = tokio::time::sleep(LIVENESS_TICK) => {
                    if inner.cancelled.load(Ordering::Relaxed) || Arc::strong_count(&inner) == 1 {
                        tasks.abort_all();
                        ahead_tasks.abort_all();
                        inner.commit_ranged_partial();
                        return;
                    }
                }
            }
        }
    }
}

// один range-запрос в буфер: тело пишется по мере прихода через put_range
fn spawn_range_task(
    tasks: &mut JoinSet<(u64, Result<Bytes, String>)>,
    inner: &Arc<Inner>,
    url: &str,
    start: u64,
    end: u64,
    total: u64,
) {
    let client = inner.clients.client.clone();
    let url = url.to_string();
    let sink_inner = inner.clone();
    let sink: RangeSink = Arc::new(move |offset: u64, bytes: Bytes| {
        sink_inner.put_range(offset, bytes);
    });
    tasks.spawn(async move {
        let result = fetch(&client, &url, start, end, total, Some(sink)).await;
        (start, result)
    });
}

// перевыпуск подписанного url: возвращаем свежий адрес, если он получен и принят
async fn renew_ranged_url(inner: &Arc<Inner>) -> Option<String> {
    let renewal = inner.renewal.as_ref()?;
    if !inner.allow_renewal() {
        return None;
    }
    match renew_plan(renewal, &inner.clients.client).await {
        Ok(Plan::Ranged { url, total }) => {
            if inner.replace_url(url.clone(), total).is_ok() {
                Some(url)
            } else {
                None
            }
        }
        Ok(_) => None,
        Err(err) => {
            log::warn!("[chunked] url не перевыпустился: {err}");
            None
        }
    }
}

async fn run_hls(weak: Weak<Inner>) {
    let (init, mut segments, start_index) = {
        let Some(inner) = weak.upgrade() else {
            return;
        };
        let plan = inner
            .plan
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match &*plan {
            Plan::Hls {
                init,
                segments,
                start_index,
                ..
            } => (init.clone(), segments[*start_index..].to_vec(), *start_index),
            _ => return,
        }
    };
    let Some(inner) = weak.upgrade() else {
        return;
    };
    let Some(session) = inner.hls_session.clone() else {
        inner.fail("hls сессия не создана".into());
        return;
    };
    if let Some(url) = init {
        match session
            .init_bytes(&inner.clients.client, &inner.clients.alt, &url)
            .await
        {
            Ok(bytes) => {
                if bytes.windows(4).any(|window| window == b"enca") {
                    inner.fail_candidate("encrypted hls is not supported".into());
                    return;
                }
                let init_len = bytes.len() as u64;
                inner.append_hls_len(0, init_len, false);
                if inner.failed() {
                    return;
                }
                session.commit_partial();
            }
            Err(message) => {
                inner.fail_candidate(message);
                return;
            }
        }
    }
    let mut tasks: JoinSet<(usize, Result<u64, String>)> = JoinSet::new();
    let mut next = 0usize;
    let mut append = 0usize;
    let mut pending: BTreeMap<usize, u64> = BTreeMap::new();
    let mut failures = 0u32;
    loop {
        if inner.cancelled.load(Ordering::Relaxed) || Arc::strong_count(&inner) == 1 {
            tasks.abort_all();
            return;
        }
        let warm = inner.is_warm();
        let (limit, warm_ready) = {
            let state = inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let limit = if warm {
                1
            } else if state.seek_pos.is_some() {
                HLS_SEEK_PREFETCH
            } else {
                HLS_PREFETCH
            };
            let ready = warm
                && state.segments_done > 0
                && state.downloaded >= HLS_PREBUFFER as u64;
            (limit, ready)
        };
        // готовые, но ещё не склеенные сегменты тоже занимают окно памяти
        while !warm_ready && tasks.len() + pending.len() < limit && next < segments.len() {
            let index = next;
            let absolute = start_index + index;
            let clients = inner.clients.clone();
            let url = segments[index].clone();
            let session = session.clone();
            tasks.spawn(async move {
                let result = session
                    .segment_len(absolute, &clients.client, &clients.alt, &url)
                    .await;
                (index, result)
            });
            next += 1;
        }
        if let Some(len) = pending.remove(&append) {
            let slot = start_index
                .saturating_add(append)
                .saturating_add(1);
            inner.append_hls_len(slot, len, true);
            if inner.failed() {
                tasks.abort_all();
                return;
            }
            append += 1;
            continue;
        }
        if append >= segments.len() && tasks.is_empty() {
            inner.finish();
            return;
        }
        if warm_ready && tasks.is_empty() && pending.is_empty() {
            // прогрев уже набрал первый буфер: ждём play, а не крутим пустой select
            tokio::select! {
                _ = inner.request.notified() => {}
                _ = tokio::time::sleep(LIVENESS_TICK) => {}
            }
            continue;
        }
        tokio::select! {
            joined = tasks.join_next() => {
                match joined {
                    Some(Ok((index, Ok(len)))) => {
                        failures = 0;
                        pending.insert(index, len);
                        session.commit_partial();
                    }
                    Some(Ok((index, Err(message)))) => {
                        if is_expired(&message) {
                            if let Some(renewal) = &inner.renewal {
                                if inner.allow_renewal() {
                                    match renew_plan(renewal, &inner.clients.client).await {
                                    Ok(Plan::Hls {
                                        segments: renewed,
                                        segment_durations_ms: renewed_durations,
                                        ..
                                    }) => {
                                        match inner.replace_segments(renewed, renewed_durations) {
                                            Ok(active) => {
                                                segments = active;
                                            }
                                            Err(err) => {
                                                log::warn!(
                                                    "[chunked] hls url не перевыпустился: {err}"
                                                );
                                                // без новых url повтор бессмысленен
                                                tasks.abort_all();
                                                inner.fail_candidate(message);
                                                return;
                                            }
                                        }
                                        pending.clear();
                                        tasks.abort_all();
                                        tasks = JoinSet::new();
                                        next = index;
                                        failures = 0;
                                        continue;
                                    }
                                    Ok(_) => {}
                                    Err(err) => {
                                        log::warn!(
                                            "[chunked] hls url не перевыпустился: {err}"
                                        );
                                    }
                                }
                            }
                        }
                        }
                        // упавший сегмент повторяем ограниченное число раз:
                        // уже собранные сегменты и прочитанный префикс не теряем
                        failures += 1;
                        if failures > CHUNK_FAILURE_ROUNDS || !failure_retryable(&message) {
                            tasks.abort_all();
                            inner.fail_candidate(message);
                            return;
                        }
                        tokio::time::sleep(crate::api::core::retry::delay_for(failures, None)).await;
                        pending.clear();
                        tasks.abort_all();
                        tasks = JoinSet::new();
                        next = index;
                        inner.filled.notify_all();
                        continue;
                    }
                    Some(Err(err)) => {
                        tasks.abort_all();
                        inner.fail_candidate(format!("сегмент: {err}"));
                        return;
                    }
                    None => {}
                }
            }
            _ = inner.request.notified() => {}
            _ = tokio::time::sleep(LIVENESS_TICK) => {
                if Arc::strong_count(&inner) == 1 {
                    tasks.abort_all();
                    return;
                }
            }
        }
    }
}

// получатель байтов по мере прихода: смещение в файле и очередная часть тела
type RangeSink = Arc<dyn Fn(u64, Bytes) + Send + Sync>;

async fn fetch(
    client: &Client,
    url: &str,
    start: u64,
    end: u64,
    total: u64,
    sink: Option<RangeSink>,
) -> Result<Bytes, String> {
    fetch_inner(client, url, start, end, total, sink.as_deref())
        .await
        .map_err(|err| format!("чанк {start}: {err}"))
}

// читаем тело диапазона потоком и отдаем каждую часть сразу: декодер получает
// звук с первых байт, не дожидаясь конца всего куска. при обрыве возвращаем
// сколько байт уже принято, чтобы следующая попытка просила только остаток
async fn read_range_stream(
    response: crate::api::core::net::Response,
    start: u64,
    expect_len: u64,
    overall: Duration,
    idle: Duration,
    sink: &(dyn Fn(u64, Bytes) + Send + Sync),
) -> Result<(), (String, u64)> {
    let mut body = response.bytes_stream();
    let deadline = tokio::time::Instant::now() + overall;
    let mut received = 0u64;
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        if left.is_zero() {
            return Err(("таймаут тела чанка".into(), received));
        }
        match tokio::time::timeout(idle.min(left), body.next()).await {
            Err(_) => return Err(("таймаут тела чанка".into(), received)),
            Ok(None) => break,
            Ok(Some(Err(err))) => return Err((err.to_string(), received)),
            Ok(Some(Ok(chunk))) => {
                let next = received + chunk.len() as u64;
                if next > expect_len {
                    return Err((format!("чанк длиннее: {next}"), 0));
                }
                if !chunk.is_empty() {
                    // sink уже записал байты в spool, второй копии для возврата не нужно
                    sink(start + received, chunk);
                    received = next;
                }
            }
        }
    }
    if received != expect_len {
        return Err((format!("чанк короче: {received}"), received));
    }
    Ok(())
}

async fn fetch_inner(
    client: &Client,
    url: &str,
    start: u64,
    end: u64,
    total: u64,
    sink: Option<&(dyn Fn(u64, Bytes) + Send + Sync)>,
) -> Result<Bytes, String> {
    crate::api::core::guard::validate_media_url(url).map_err(|e| format!("url: {e}"))?;
    let mut last = String::from("чанк не скачался");
    // в обходе короткие куски: зависший не должен ждать 8 с
    let step_timeout = if crate::bypass::is_bypass_active() { Duration::from_millis(2500) } else { REQUEST_TIMEOUT };
    // после обрыва продолжаем с первого недостающего байта, принятое не качаем заново
    let mut cursor = start;
    for attempt in 0..ATTEMPTS {
        if cursor > end {
            break;
        }
        let expect_len = end - cursor + 1;
        // тело большого куска на медленном канале читается дольше заголовков
        let body_timeout = step_timeout.max(Duration::from_secs_f64(
            expect_len as f64 / BODY_MIN_RATE as f64,
        ));
        let sent = tokio::time::timeout(
            step_timeout,
            client
                .get(url)
                .header("Range", format!("bytes={cursor}-{end}"))
                .send(),
        )
        .await;
        match sent {
            Ok(Ok(response)) if response.status().as_u16() == 206 => {
                // 206 обязан назвать точный диапазон и полный размер: без этого
                // нельзя доказать, что байты из того же файла и с того же места
                let header = response
                    .headers()
                    .get("content-range")
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_string);
                let reported_total = header.as_deref().and_then(range_total);
                // другой размер значит другой файл: байты не склеиваем, поток
                // падает, а фронт уходит на полную загрузку с новым resolve.
                // код 409 чтобы классификатор повторов не считал это сетевым сбоем
                if let Some(actual) = reported_total {
                    if actual != total {
                        return Err(format!(
                            "http 409 размер файла изменился: {total} -> {actual}"
                        ));
                    }
                }
                if header.is_none() {
                    last = "206 без content-range".into();
                } else if reported_total != Some(total) {
                    last = "206 без длины файла".into();
                } else if !header
                    .as_deref()
                    .is_some_and(|value| {
                        crate::api::core::stream::range_matches(value, cursor, end)
                    })
                {
                    last = "сервер вернул чужой диапазон".into();
                } else if let Some(sink) = sink {
                    match read_range_stream(
                        response,
                        cursor,
                        expect_len,
                        body_timeout.saturating_mul(2),
                        step_timeout,
                        sink,
                    )
                    .await
                    {
                        Ok(()) => return Ok(Bytes::new()),
                        Err((err, received)) => {
                            cursor += received;
                            last = err;
                        }
                    }
                } else {
                    match tokio::time::timeout(body_timeout, response.bytes()).await {
                        Ok(Ok(bytes)) if bytes.len() as u64 == expect_len => return Ok(bytes),
                        Ok(Ok(bytes)) => last = format!("чанк короче: {}", bytes.len()),
                        Ok(Err(err)) => last = err.to_string(),
                        Err(_) => last = "таймаут тела чанка".into(),
                    }
                }
            }
            Ok(Ok(response)) if response.status().as_u16() == 200 => {
                return Err("хост не поддержал range".into());
            }
            Ok(Ok(response)) => last = format!("http {}", response.status()),
            Ok(Err(err)) => last = err.to_string(),
            Err(_) => last = "таймаут чанка".into(),
        }
        // 403 про конкретный url: повтор тем же url не поможет
        if !crate::api::core::retry::retryable_message(&last) {
            break;
        }
        tokio::time::sleep(crate::api::core::retry::delay_for(attempt, None)).await;
    }
    Err(last)
}

async fn probe_total(client: &Client, url: &str) -> Result<u64, String> {
    crate::api::core::guard::validate_media_url(url).map_err(|e| format!("url: {e}"))?;
    let response = tokio::time::timeout(
        Duration::from_secs(8),
        client.get(url).header("Range", "bytes=0-0").send(),
    )
    .await
    .map_err(|_| "range probe: timeout".to_string())?
    .map_err(|err| format!("range probe: {err}"))?;
    let status = response.status().as_u16();
    if status == 206 {
        if let Some(total) = response
            .headers()
            .get("content-range")
            .and_then(|value| value.to_str().ok())
            .and_then(range_total)
        {
            return Ok(total);
        }
    }
    if status == 200 {
        if let Some(total) = response.content_length().filter(|total| *total > 0) {
            return Ok(total);
        }
    }
    Err("хост не сказал длину файла".into())
}

async fn resolved_from_soundcloud_info(
    client: &Client,
    quality: AudioQuality,
    info: StreamInfo,
    renewal: RenewToken,
) -> Result<Resolved, String> {
    let hint = if info.preset.starts_with("aac") {
        "aac"
    } else {
        "mp3"
    };
    if info.protocol == "progressive" {
        let total = probe_total(client, &info.url).await?;
        if total > MAX_BYTES {
            return Err(format!("файл больше лимита: {total}"));
        }
        let url = info.url.clone();
        return Ok(Resolved {
            plan: Plan::Ranged { url, total },
            info,
            hint,
            total: Some(total),
            segments_total: 0,
            renewal: Some(renewal),
        });
    }
    // hls: init и сегменты качаем по порядку, длина заранее неизвестна
    let playlist = tokio::time::timeout(
        crate::track_cache::hls::PREPARE_TIMEOUT + Duration::from_secs(1),
        crate::track_cache::hls::prepare_hls_for_quality(client, &info.url, Some(quality)),
    )
    .await
    .map_err(|_| "hls playlist: timeout".to_string())??;
    if playlist.segments.is_empty() {
        return Err("в hls плейлисте нет сегментов".into());
    }
    let segments_total = playlist.segments.len();
    let plan = Plan::Hls {
        init: playlist.init,
        segments: playlist.segments,
        segment_durations_ms: playlist.segment_durations_ms,
        duration_ms: playlist.duration_ms,
        start_index: 0,
    };
    Ok(Resolved {
        plan,
        info,
        hint,
        total: None,
        segments_total,
        renewal: Some(renewal),
    })
}

async fn resolve_ytmusic(
    client: &Client,
    track_id: u64,
    external_id: Option<String>,
    quality: AudioQuality,
) -> Result<Resolved, String> {
    let video_id = external_id
        .filter(|id| !id.is_empty())
        .ok_or_else(|| format!("нет youtube id для трека {track_id}"))?;
    let info = match crate::api::ytmusic::player::resolve_stream(&video_id, quality).await {
        Ok(info) => info,
        Err(err) => {
            log::info!("[chunked] {track_id}: innertube не дал поток ({err}), пробую yt-dlp");
            crate::api::ytmusic::ytdlp::resolve(&video_id, quality)
                .await
                .map_err(|err| err.message)?
        }
    };
    let total = match info.content_length.filter(|total| *total > 0) {
        Some(total) => total,
        None => probe_total(client, &info.url).await?,
    };
    if total > MAX_BYTES {
        return Err(format!("файл больше лимита: {total}"));
    }
    let url = info.url.clone();
    let itag = info.itag;
    Ok(Resolved {
        plan: Plan::Ranged { url, total },
        info,
        hint: "aac",
        total: Some(total),
        segments_total: 0,
        renewal: Some(RenewToken::Ytmusic {
            video_id,
            quality,
            itag,
        }),
    })
}

fn is_expired(message: &str) -> bool {
    crate::api::core::retry::expired_message(message)
}

// ошибка чанка приходит с префиксом "чанк N: ": классифицируем исходную причину.
// окончательные отказы (чужой диапазон, 404, нет range) не повторяем
fn failure_retryable(message: &str) -> bool {
    let raw = message
        .split_once(": ")
        .map(|(_, rest)| rest)
        .unwrap_or(message);
    if raw.contains("чужой диапазон")
        || raw.contains("не поддержал range")
        || raw.contains("без content-range")
        || raw.contains("длиннее")
    {
        return false;
    }
    crate::api::core::retry::retryable_message(raw)
}

fn range_total(value: &str) -> Option<u64> {    value
        .rsplit_once('/')
        .and_then(|(_, total)| total.trim().parse::<u64>().ok())
        .filter(|total| *total > 0)
}

fn range_at(ranges: &[(u64, u64)], pos: u64) -> Option<(u64, u64)> {
    ranges
        .iter()
        .copied()
        .find(|(start, end)| *start <= pos && pos < *end)
}

fn hls_chunk_at(state: &State, pos: u64) -> Option<HlsChunk> {
    let index = state.hls_chunks.partition_point(|chunk| chunk.end <= pos);
    state
        .hls_chunks
        .get(index)
        .copied()
        .filter(|chunk| chunk.start <= pos)
}

fn add_range(ranges: &mut Vec<(u64, u64)>, start: u64, end: u64) {
    let mut merged = Vec::with_capacity(ranges.len() + 1);
    let (mut start, mut end) = (start, end);
    for (left, right) in ranges.drain(..) {
        if right < start {
            merged.push((left, right));
        } else if left > end {
            merged.push((left, right));
        } else {
            start = start.min(left);
            end = end.max(right);
        }
    }
    merged.push((start, end));
    merged.sort_unstable();
    *ranges = merged;
}

// соседние готовые сегменты считаем одним непрерывным участком
fn ready_segment_ranges(ready: impl IntoIterator<Item = bool>) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut start = None;
    let mut len = 0;
    for (index, is_ready) in ready.into_iter().enumerate() {
        len = index + 1;
        match (start, is_ready) {
            (None, true) => start = Some(index),
            (Some(from), false) => {
                ranges.push((from, index));
                start = None;
            }
            _ => {}
        }
    }
    if let Some(from) = start {
        ranges.push((from, len));
    }
    ranges
}

// доля таймлайна, занятая скачанными медиасегментами [base, done)
fn hls_range_fraction(durations_ms: &[u64], base: usize, done: usize) -> Option<[f64; 2]> {
    if durations_ms.is_empty() || done <= base {
        return None;
    }
    let total: u64 = durations_ms
        .iter()
        .fold(0u64, |total, duration| total.saturating_add(*duration));
    if total == 0 {
        return None;
    }
    let end = done.min(durations_ms.len());
    let start = base.min(end);
    let start_ms = durations_ms[..start]
        .iter()
        .fold(0u64, |total, duration| total.saturating_add(*duration));
    let end_ms = durations_ms[start..end]
        .iter()
        .fold(start_ms, |total, duration| total.saturating_add(*duration));
    Some([
        (start_ms.min(total) as f64 / total as f64).clamp(0.0, 1.0),
        (end_ms.min(total) as f64 / total as f64).clamp(0.0, 1.0),
    ])
}

fn covers(ranges: &[(u64, u64)], total: u64) -> bool {
    ranges
        .iter()
        .any(|(start, end)| *start == 0 && *end >= total)
}

fn next_missing(ranges: &[(u64, u64)], total: u64) -> Option<u64> {
    let mut at = 0;
    for (start, end) in ranges {
        if *start > at {
            return Some(at);
        }
        at = at.max(*end);
    }
    (at < total).then_some(at)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::core::stream::StreamFail;

    #[test]
    fn ranges_merge_and_find() {
        let mut ranges = Vec::new();
        add_range(&mut ranges, 0, 10);
        add_range(&mut ranges, 20, 30);
        add_range(&mut ranges, 10, 20);
        assert_eq!(ranges, vec![(0, 30)]);
        assert_eq!(range_at(&ranges, 5), Some((0, 30)));
        assert_eq!(range_at(&ranges, 30), None);
    }

    #[test]
    fn missing_starts_at_the_first_hole() {
        let mut ranges = Vec::new();
        add_range(&mut ranges, 0, 10);
        add_range(&mut ranges, 20, 30);
        assert_eq!(next_missing(&ranges, 40), Some(10));
        add_range(&mut ranges, 10, 40);
        assert_eq!(next_missing(&ranges, 40), None);
        assert!(covers(&ranges, 40));
    }

    #[test]
    fn reads_total_from_content_range() {
        assert_eq!(range_total("bytes 0-0/12345"), Some(12345));
        assert_eq!(range_total("bytes 0-0/*"), None);
    }

    #[test]
    fn stream_open_error_keeps_machine_code() {
        let cases = [
            (StreamError::geo("регион"), "geo"),
            (StreamError::encrypted("drm"), "drm"),
            (StreamError::no_formats("пусто"), "no_formats"),
            (StreamError::other("сеть"), "unavailable"),
            (StreamError::new(StreamFail::Blocked, "капча"), "blocked"),
        ];
        for (err, code) in cases {
            assert_eq!(StreamOpenError::from_stream(err).code, code);
        }
        assert_eq!(
            classify_media_failure("encrypted hls is not supported").fail,
            StreamFail::Encrypted
        );
        assert_eq!(
            classify_media_failure("трек недоступен в регионе (policy BLOCK)").fail,
            StreamFail::Geo
        );
    }

    #[tokio::test]
    async fn session_keeps_segments_on_disk_and_reuses_them_without_network() {
        let session = HlsSession::new(2);
        let clients = crate::track_cache::http::shared().snapshot();
        let blocked = "http://127.0.0.1:9/never";
        let init = Bytes::from_static(b"init-bytes");
        let first = Bytes::from_static(b"segment-zero-bytes");
        session.store_bytes(0, &init).await.unwrap();
        session.store_bytes(1, &first).await.unwrap();

        // слот уже готов: segment_len обязан взять длину из сессии, а не идти в сеть
        let len = session
            .segment_len(0, &clients.client, &clients.alt, blocked)
            .await
            .unwrap();
        assert_eq!(len, first.len() as u64);
        assert!(session.ready[0].load(Ordering::Acquire));
        assert_eq!(session.buffered_ranges(), vec![(0, 1)]);
        let got_init = session
            .init_bytes(&clients.client, &clients.alt, blocked)
            .await
            .unwrap();
        assert_eq!(&got_init[..], b"init-bytes");
        assert!(session
            .segment_len(99, &clients.client, &clients.alt, blocked)
            .await
            .is_err());

        let path = session.spool.file_path().expect("сессия должна уйти на диск");
        assert!(path.exists());
        let mut out = [0u8; 5];
        session.read_slot(1, 7, &mut out).unwrap();
        assert_eq!(&out, b"-zero");
        assert!(session.read_slot(1, 16, &mut out).is_err());

        drop(session);
        assert!(!path.exists(), "temp сессии должен удалиться на последнем Arc");
    }

    fn test_stream_info() -> StreamInfo {
        StreamInfo {
            url: String::new(),
            genre: None,
            playback_count: None,
            preset: "aac_160k".into(),
            protocol: "hls".into(),
            bitrate: None,
            content_length: None,
            quality: AudioQuality::Best,
            preview: false,
            expires_at_ms: None,
            itag: None,
            loudness_lufs: None,
        }
    }

    fn test_hls_plan(start_index: usize) -> Plan {
        Plan::Hls {
            init: Some("init".into()),
            segments: vec!["a".into(), "b".into(), "c".into()],
            segment_durations_ms: vec![1000, 1000, 1000],
            duration_ms: Some(3000),
            start_index,
        }
    }

    #[tokio::test]
    async fn generations_read_shared_hls_session_and_save_full_file() {
        let spool_path;
        {
            let session = Arc::new(HlsSession::new(3));
            let init = Bytes::from_static(b"IIII");
            let media = [
                Bytes::from_static(b"AAAA"),
                Bytes::from_static(b"BBBBBB"),
                Bytes::from_static(b"CC"),
            ];
            session.store_bytes(0, &init).await.unwrap();
            for (index, bytes) in media.iter().enumerate() {
                session.store_bytes(index + 1, bytes).await.unwrap();
                session.ready[index].store(true, Ordering::Release);
            }
            spool_path = session.spool.file_path().expect("общий spool на диске");
            let clients = crate::track_cache::http::shared().snapshot();

            let full = Inner::new(
                test_hls_plan(0),
                None,
                "mp4a.40.2",
                clients.clone(),
                test_stream_info(),
                None,
                3,
                0,
                Some(session.clone()),
                0,
            );
            full.append_hls_len(0, init.len() as u64, false);
            for (index, bytes) in media.iter().enumerate() {
                full.append_hls_len(index + 1, bytes.len() as u64, true);
            }
            full.finish();
            assert!(full.spool.file_path().is_none(), "hls не пишет свой spool");

            let fork = Inner::new(
                test_hls_plan(1),
                None,
                "mp4a.40.2",
                clients,
                test_stream_info(),
                None,
                3,
                1,
                Some(session.clone()),
                0,
            );
            fork.append_hls_len(0, init.len() as u64, false);
            fork.append_hls_len(2, media[1].len() as u64, true);
            fork.append_hls_len(3, media[2].len() as u64, true);
            fork.finish();
            assert!(fork.spool.file_path().is_none(), "форк читает ту же сессию");

            let full_stream = ChunkedStream {
                inner: full.clone(),
            };
            let mut full_bytes = Vec::new();
            full_stream.reader().read_to_end(&mut full_bytes).unwrap();
            assert_eq!(full_bytes, b"IIIIAAAABBBBBBCC");

            let fork_stream = ChunkedStream {
                inner: fork.clone(),
            };
            let mut fork_bytes = Vec::new();
            fork_stream
                .reader()
                .read_to_end(&mut fork_bytes)
                .unwrap();
            assert_eq!(fork_bytes, b"IIIIBBBBBBCC");
            assert_eq!(full_stream.completed_len(), Some(16));
            assert_eq!(fork_stream.completed_len(), Some(12));

            let chunks = full.state.lock().unwrap().hls_chunks.clone();
            let path = std::env::temp_dir().join(format!(
                "aether-hls-shared-save-{}.audio",
                std::process::id()
            ));
            let copied = copy_hls_chunks_to_file(&session, &chunks, &path).unwrap();
            assert_eq!(copied, 16);
            assert_eq!(std::fs::read(&path).unwrap(), b"IIIIAAAABBBBBBCC");
            let _ = std::fs::remove_file(path);
        }
        assert!(!spool_path.exists(), "последний Arc сессии удаляет temp");
    }

    #[test]
    fn useful_progress_ignores_unrelated_ranges() {
        let mut state = State {
            len: 300,
            ranges: vec![(0, 100), (200, 300)],
            hls_chunks: Vec::new(),
            cursor: 300,
            requested: None,
            seek_pos: None,
            downloaded: 200,
            segments_done: 0,
            complete: false,
            failed: None,
        };
        assert_eq!(useful_progress(&state, 50), 100);
        assert_eq!(useful_progress(&state, 150), 100);
        assert_eq!(useful_progress(&state, 250), 300);
        // докачанный чужой диапазон после дыры не двигает ожидание позиции 150
        state.ranges.push((300, 400));
        state.downloaded = 300;
        assert_eq!(useful_progress(&state, 150), 100);
        // а рост диапазона перед дырой приближает нужный байт
        add_range(&mut state.ranges, 100, 130);
        assert_eq!(useful_progress(&state, 150), 130);
    }

    #[test]
    fn hls_fork_keeps_full_timeline_and_skips_prefix() {
        let plan = Plan::Hls {
            init: Some("init".into()),
            segments: vec!["a".into(), "b".into(), "c".into()],
            segment_durations_ms: vec![1000, 2000, 3000],
            duration_ms: Some(6000),
            start_index: 0,
        };
        let (forked, skip) = hls_fork_plan(&plan, Duration::from_millis(3500)).unwrap();
        assert_eq!(skip, Duration::from_millis(500));
        match &forked {
            Plan::Hls {
                segments,
                segment_durations_ms,
                start_index,
                ..
            } => {
                assert_eq!(segments.len(), 3);
                assert_eq!(segment_durations_ms, &vec![1000, 2000, 3000]);
                assert_eq!(*start_index, 1);
            }
            _ => panic!("ожидался hls"),
        }
        // из уже сдвинутого поколения можно вернуться назад и прыгнуть дальше
        let (back, back_skip) = hls_fork_plan(&forked, Duration::from_millis(500)).unwrap();
        assert_eq!(back_skip, Duration::from_millis(500));
        assert!(matches!(back, Plan::Hls { start_index: 0, .. }));
        let (later, later_skip) = hls_fork_plan(&forked, Duration::from_millis(5000)).unwrap();
        assert_eq!(later_skip, Duration::from_millis(2000));
        assert!(matches!(later, Plan::Hls { start_index: 2, .. }));
        assert!(hls_fork_plan(&Plan::Ranged { url: "u".into(), total: 10 }, Duration::ZERO).is_none());
    }

    #[test]
    fn ready_segments_merge_into_contiguous_islands() {
        assert_eq!(ready_segment_ranges([true, true, false, true]), vec![(0, 2), (3, 4)]);
        assert_eq!(ready_segment_ranges([true, true, true]), vec![(0, 3)]);
        assert_eq!(ready_segment_ranges([false, false]), Vec::<(usize, usize)>::new());

        let durations = [10_000, 10_000, 2_500];
        let ranges: Vec<[f64; 2]> = ready_segment_ranges([true, false, true])
            .into_iter()
            .filter_map(|(from, to)| hls_range_fraction(&durations, from, to))
            .collect();
        assert_eq!(ranges.len(), 2);
        assert!((ranges[0][1] - 10_000.0 / 22_500.0).abs() < 1e-9);
        assert!((ranges[1][0] - 20_000.0 / 22_500.0).abs() < 1e-9);
        assert!((ranges[1][1] - 1.0).abs() < 1e-9);
    }

    #[test]
    fn hls_buffer_ranges_follow_media_timeline_not_segment_count() {
        let durations = [10_000, 10_000, 2_500];
        let range = hls_range_fraction(&durations, 0, 1).unwrap();
        assert!((range[0] - 0.0).abs() < 1e-9);
        assert!((range[1] - 10_000.0 / 22_500.0).abs() < 1e-9);
        let tail = hls_range_fraction(&durations, 2, 3).unwrap();
        assert!((tail[0] - 20_000.0 / 22_500.0).abs() < 1e-9);
        assert!((tail[1] - 1.0).abs() < 1e-9);
        assert!(hls_range_fraction(&durations, 1, 1).is_none());
        assert!(hls_range_fraction(&[0, 0], 0, 1).is_none());
    }

    // живая проверка: первый кусок должен заиграть, а seek уехать в середину.
    // запускать вручную: cargo test chunked_live -- --ignored
    #[tokio::test]
    #[ignore]
    async fn chunked_live_decodes_and_seeks() {
        use rodio::Source as _;

        let video_id = "fdpjNzyyVJU";
        let stream = ChunkedStream::open(
            crate::api::core::source::yt_track_id(video_id),
            Some(Source::Ytmusic),
            Some(video_id.to_string()),
            AudioQuality::Best,
        )
        .await
        .expect("чанковый поток не открылся");
        let mut decoder = rodio::Decoder::builder()
            .with_data(stream.reader())
            .with_hint(stream.hint())
            .with_gapless(true)
            .build()
            .expect("декодер не открылся");
        let head = decoder.by_ref().take(44_100 * 2).count();
        assert!(head > 10_000, "первые секунды не декодировались: {head}");
        decoder
            .try_seek(Duration::from_secs(30))
            .expect("seek не поддержан");
        let tail = decoder.by_ref().take(44_100).count();
        assert!(tail > 5_000, "после seek нет звука: {tail}");
    }

    // живая проверка soundcloud hls: сегменты должны склеиться в поток
    #[tokio::test]
    #[ignore]
    async fn chunked_live_soundcloud_hls_decodes() {
        use rodio::Source as _;

        let track_id = 2426780262;
        let stream = ChunkedStream::open(
            track_id,
            Some(Source::Soundcloud),
            None,
            AudioQuality::Best,
        )
        .await
        .expect("hls поток не открылся");
        assert_eq!(stream.info().protocol, "hls");
        let mut decoder = rodio::Decoder::builder()
            .with_data(stream.reader())
            .with_hint(stream.hint())
            .with_gapless(true)
            .build()
            .expect("декодер не открылся");
        let head = decoder.by_ref().take(44_100 * 2).count();
        assert!(head > 10_000, "hls не декодировался: {head}");
        // hls seek ждет, пока последовательная загрузка дойдет до места
        decoder
            .try_seek(Duration::from_secs(30))
            .expect("hls seek не поддержан");
        let tail = decoder.by_ref().take(44_100).count();
        assert!(tail > 5_000, "после hls seek нет звука: {tail}");
    }

    // живая проверка нового hls seek: поток начинается с целевого сегмента без префикса
    #[tokio::test]
    #[ignore]
    async fn chunked_live_soundcloud_hls_forks_at_time() {
        use rodio::Source as _;

        let track_id = 2426780262;
        let stream = ChunkedStream::open(
            track_id,
            Some(Source::Soundcloud),
            None,
            AudioQuality::Best,
        )
        .await
        .expect("hls поток не открылся");
        assert_eq!(stream.info().protocol, "hls");
        let seek = stream
            .fork_hls_at(30.0)
            .expect("hls не форкнут")
            .expect("плейлист без таймлайна");
        let mut decoder = rodio::Decoder::builder()
            .with_data(seek.stream.reader())
            .with_hint(seek.stream.hint())
            .with_gapless(true)
            .build()
            .expect("декодер не открылся");
        let mut tail = 0usize;
        for sample in decoder.by_ref().skip_duration(seek.skip).take(44_100) {
            let _ = sample;
            tail += 1;
        }
        assert!(tail > 5_000, "после hls seek нет звука: {tail}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn hls_session_restores_slots_from_partial() {
        let root = std::env::temp_dir().join(format!(
            "aether-partial-hls-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let fingerprint = "fp";
        let init_bytes = Bytes::from_static(b"IIII");
        let segment = Bytes::from_static(b"AAAA");
        let first = partial::begin_hls_at(
            &root,
            Source::Soundcloud,
            99001,
            AudioQuality::Best,
            fingerprint.into(),
            2,
            vec![1000, 1000],
            None,
        )
        .expect("partial start");
        let session = Arc::new(HlsSession::restored(2, first));
        session.store_bytes(0, &init_bytes).await.unwrap();
        session.store_bytes(1, &segment).await.unwrap();
        session.ready[0].store(true, Ordering::Release);
        session.commit_partial();
        drop(session);

        // второй запуск: сессия поднимается с готовыми init и сегментом 0
        let again = partial::begin_hls_at(
            &root,
            Source::Soundcloud,
            99001,
            AudioQuality::Best,
            fingerprint.into(),
            2,
            vec![1000, 1000],
            None,
        )
        .expect("partial restore");
        let restored = Arc::new(HlsSession::restored(2, again));
        assert!(restored.ready[0].load(Ordering::Acquire));
        assert!(!restored.ready[1].load(Ordering::Acquire));
        assert_eq!(restored.buffered_ranges(), vec![(0, 1)]);
        assert_eq!(restored.read_slot_bytes(0).unwrap(), init_bytes);
        assert_eq!(restored.read_slot_bytes(1).unwrap(), segment);
        // новый сегмент дописывается после старых данных
        let second = Bytes::from_static(b"BB");
        restored.store_bytes(2, &second).await.unwrap();
        restored.ready[1].store(true, Ordering::Release);
        restored.commit_partial();
        drop(restored);

        // третий запуск видит все сегменты
        let final_init = partial::begin_hls_at(
            &root,
            Source::Soundcloud,
            99001,
            AudioQuality::Best,
            fingerprint.into(),
            2,
            vec![1000, 1000],
            None,
        )
        .expect("partial restore all");
        let all = HlsSession::restored(2, final_init);
        assert_eq!(all.buffered_ranges(), vec![(0, 2)]);
        assert_eq!(all.read_slot_bytes(2).unwrap(), second);
        drop(all);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ranged_stream_restores_partial_ranges_without_network() {
        let root = std::env::temp_dir().join(format!(
            "aether-partial-ranged-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let first = partial::begin_ranged_at(
            &root,
            Source::Ytmusic,
            99002,
            AudioQuality::Best,
            "fp".into(),
            8,
        )
        .expect("start");
        first.spool.write(0, b"ABCD").expect("write");
        first.file.commit_ranges(&first.spool, || vec![(0, 4)]);
        drop(first);

        let init = partial::begin_ranged_at(
            &root,
            Source::Ytmusic,
            99002,
            AudioQuality::Best,
            "fp".into(),
            8,
        )
        .expect("restore");
        let clients = crate::track_cache::http::shared().snapshot();
        let inner = Inner::build(
            Plan::Ranged {
                url: "https://example.invalid/track".into(),
                total: 8,
            },
            None,
            "mp3",
            clients,
            test_stream_info(),
            Some(8),
            0,
            0,
            None,
            Some(init),
            0,
        );
        let stream = ChunkedStream {
            inner: inner.clone(),
        };
        let mut reader = stream.reader();
        let mut head = [0u8; 4];
        reader.read_exact(&mut head).unwrap();
        assert_eq!(&head, b"ABCD");
        {
            let state = inner.state.lock().unwrap();
            assert_eq!(state.ranges, vec![(0, 4)]);
            assert_eq!(state.len, 4);
            assert!(!state.complete);
        }
        inner.cancel();
        drop(reader);
        drop(stream);
        drop(inner);
        let _ = std::fs::remove_dir_all(&root);
    }
}
