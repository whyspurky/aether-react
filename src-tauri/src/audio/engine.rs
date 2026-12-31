use std::fs::File;
use std::io::{BufReader, Read, Seek};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use rodio::{ChannelCount, SampleRate, Source};
use tauri::{Emitter, Manager, State};

use crate::audio::analyser::{AnalyserBuffer, AnalyserSource};
use crate::audio::dsp::{EqSettings, EqSource, GainSource, ResampleSource, TempoSource};
use crate::audio::loudness::{self, Loudness, LoudnessMode, TRUE_PEAK_CEILING_DBTP};
use crate::audio::loudness_store::LoudnessStore;
use crate::audio::state::{
    AppState, AudioSettings, GaplessNext, GainSlot, LoudnessWaiters, PlaybackSource, QueuedTrack,
    TransitionMode, TransitionRun, Transport,
};
use crate::audio::trim::{self, EdgeTrim, TrimSource};

pub(crate) trait ReadSeek: Read + Seek + Send + Sync {}
impl<T: Read + Seek + Send + Sync> ReadSeek for T {}
type BoxedSource = Box<dyn ReadSeek>;
type PlaybackSourceBox = Box<dyn Source<Item = f32> + Send>;

const TRANSITION_TICK_MS: u64 = 20;
const IDLE_TICK_MS: u64 = 50;
const STOPPED_TICK_MS: u64 = 200;
// ближе к концу трека начинаем следить за очередью
const QUEUE_LOOKAHEAD_SECS: f64 = 30.0;
// пауза перед фоновым замером, чтобы не мешать первым секундам воспроизведения
const LOUDNESS_DELAY_MS: u64 = 1200;
// старый запрос play не должен перебивать новый
const STALE_PLAY: &str = "stale playback request";

// если фоновая задача умерла (паника или выход), слот освобождается и её можно поднять заново
struct TaskSlotGuard(Arc<Mutex<Option<tauri::async_runtime::JoinHandle<()>>>>);

impl Drop for TaskSlotGuard {
    fn drop(&mut self) {
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        *slot = None;
    }
}

// живой замер chunked-трека: один на проигрывание, поэтому hls seek и форк
// продолжают копить блоки в тот же измеритель, а не начинают второй проход
pub struct LiveLoudness {
    key: String,
    slot: Arc<AtomicU32>,
    store: Arc<LoudnessStore>,
    settings: Arc<Mutex<AudioSettings>>,
    enabled: Arc<AtomicBool>,
    // часть сэмплов прошла мимо выключенного измерителя: такой замер не финальный
    missed: AtomicBool,
    meter: Mutex<Option<loudness::Incremental>>,
    // промежуточный gating идёт в blocking-задаче; применять замеры строго по номеру
    publish_seq: AtomicU64,
    applied_seq: AtomicU64,
    apply_lock: Mutex<()>,
}

impl LiveLoudness {
    fn new(
        key: String,
        slot: Arc<AtomicU32>,
        store: Arc<LoudnessStore>,
        settings: Arc<Mutex<AudioSettings>>,
        enabled: Arc<AtomicBool>,
    ) -> Self {
        Self {
            key,
            slot,
            store,
            settings,
            enabled,
            missed: AtomicBool::new(false),
            meter: Mutex::new(None),
            publish_seq: AtomicU64::new(0),
            applied_seq: AtomicU64::new(0),
            apply_lock: Mutex::new(()),
        }
    }

    // лок на порцию сэмплов вместо лока на каждый сэмпл из аудиоцепочки
    fn push_batch(&self, samples: &[f32], channels: usize, sample_rate: u32) -> usize {
        let mut guard = self.meter.lock().unwrap_or_else(|e| e.into_inner());
        let usable = guard
            .as_ref()
            .map(|meter| meter.channels() == channels && meter.sample_rate() == sample_rate)
            .unwrap_or(false);
        if !usable {
            *guard = loudness::Incremental::new(channels, sample_rate);
        }
        let Some(meter) = guard.as_mut() else {
            return 0;
        };
        let mut closed = 0usize;
        for sample in samples {
            if meter.push(*sample) {
                closed += 1;
            }
        }
        closed
    }

    fn publish(self: &Arc<Self>, complete: bool) {
        let seq = self.publish_seq.fetch_add(1, Ordering::AcqRel) + 1;
        if complete {
            // финальный замер один на трек и должен быть виден сразу после конца источника
            let snapshot = {
                let guard = self.meter.lock().unwrap_or_else(|e| e.into_inner());
                guard.as_ref().and_then(|meter| meter.snapshot())
            };
            self.apply_publish(seq, true, snapshot);
            return;
        }
        // промежуточный: под локом только копия энергий, gating и запись уходят из аудиоцепочки
        let parts = {
            let guard = self.meter.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().and_then(|meter| meter.snapshot_parts())
        };
        let Some((energies, peak)) = parts else {
            return;
        };
        let live = Arc::clone(self);
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let measured = loudness::loudness_from_parts(&energies, peak);
            live.apply_publish(seq, false, measured);
        });
    }

    fn apply_publish(&self, seq: u64, complete: bool, snapshot: Option<Loudness>) {
        let _apply = self.apply_lock.lock().unwrap_or_else(|e| e.into_inner());
        if seq <= self.applied_seq.load(Ordering::Acquire) {
            return;
        }
        let Some(measured) = snapshot else {
            self.applied_seq.store(seq, Ordering::Release);
            return;
        };
        let measured = if self.store.put_live(&self.key, measured, complete) {
            measured
        } else {
            // более полный замер уже готов (например, тот же трек доиграл в
            // соседнем поколении): берем его, чтобы усиление не осталось старым
            match self.store.get(&self.key) {
                Some(existing) => existing,
                None => {
                    self.applied_seq.store(seq, Ordering::Release);
                    return;
                }
            }
        };
        let settings = self.settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if settings.normalization {
            let gain_db = measured.gain_db(
                settings.normalization_target_lufs,
                TRUE_PEAK_CEILING_DBTP,
            );
            self.slot.store(loudness::db_to_milli(gain_db), Ordering::Relaxed);
            log::debug!(
                "[loudness] {} {:.1} lufs {:.1} dbtp, gain {:.1} dB{}",
                self.key,
                measured.lufs,
                measured.true_peak_dbtp,
                gain_db,
                if complete { " final" } else { "" }
            );
        }
        self.applied_seq.store(seq, Ordering::Release);
    }
}

// ~10 мс stereo на 48 кгц: одна блокировка мьютекса на порцию вместо каждого сэмпла
const LIVE_BATCH_SAMPLES: usize = 1024;

// замер сырых сэмплов до GainSource: громкость и пик считаются по сигналу
// декодера, а trim/skip уже учтены. сэмпл всегда пробрасывается дальше как есть
struct LoudnessTap<S> {
    inner: S,
    live: Arc<LiveLoudness>,
    channels: usize,
    sample_rate: u32,
    closed_blocks: usize,
    since_publish: usize,
    finished: bool,
    missed_marked: bool,
    pending: [f32; LIVE_BATCH_SAMPLES],
    pending_len: usize,
}

impl<S: Source> LoudnessTap<S> {
    fn new(inner: S, live: Arc<LiveLoudness>) -> Self {
        Self {
            channels: inner.channels().get() as usize,
            sample_rate: inner.sample_rate().get(),
            inner,
            live,
            closed_blocks: 0,
            since_publish: 0,
            finished: false,
            missed_marked: false,
            pending: [0.0; LIVE_BATCH_SAMPLES],
            pending_len: 0,
        }
    }

    fn publish(&mut self, complete: bool) {
        self.live.publish(complete);
        self.since_publish = 0;
    }

    fn flush_pending(&mut self) {
        if self.pending_len == 0 {
            return;
        }
        let closed = self.live.push_batch(
            &self.pending[..self.pending_len],
            self.channels,
            self.sample_rate,
        );
        self.pending_len = 0;
        if closed == 0 {
            return;
        }
        let before = self.closed_blocks;
        self.closed_blocks += closed;
        self.since_publish += closed;
        let crossed_window =
            before < loudness::WINDOW_BLOCKS && self.closed_blocks >= loudness::WINDOW_BLOCKS;
        // первые 10 секунд обновляем раз в 2 секунды, дальше раз в 5: sidecar не пишется каждый блок
        let interval = if self.closed_blocks <= 100 { 20 } else { 50 };
        if crossed_window || self.since_publish >= interval {
            self.publish(false);
        }
    }
}

impl<S: Source> Iterator for LoudnessTap<S> {
    type Item = f32;

    fn next(&mut self) -> Option<Self::Item> {
        let sample = match self.inner.next() {
            Some(sample) => sample,
            None => {
                if !self.finished {
                    self.finished = true;
                    if self.live.enabled.load(Ordering::Relaxed) {
                        self.flush_pending();
                        let complete = !self.live.missed.load(Ordering::Relaxed);
                        self.publish(complete);
                    } else {
                        self.pending_len = 0;
                    }
                }
                return None;
            }
        };
        if !self.live.enabled.load(Ordering::Relaxed) {
            if self.pending_len > 0 {
                self.flush_pending();
            }
            if !self.missed_marked {
                self.missed_marked = true;
                self.live.missed.store(true, Ordering::Relaxed);
            }
            return Some(sample);
        }
        self.pending[self.pending_len] = sample;
        self.pending_len += 1;
        if self.pending_len == LIVE_BATCH_SAMPLES {
            self.flush_pending();
        }
        Some(sample)
    }
}

impl<S: Source> Source for LoudnessTap<S> {
    fn current_span_len(&self) -> Option<usize> {
        self.inner.current_span_len()
    }

    fn channels(&self) -> ChannelCount {
        self.inner.channels()
    }

    fn sample_rate(&self) -> SampleRate {
        self.inner.sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }

    fn try_seek(&mut self, pos: Duration) -> Result<(), rodio::source::SeekError> {
        self.inner.try_seek(pos)
    }
}

fn detect_hint_prefix(head: &[u8]) -> &'static str {
    if head.len() >= 3 && &head[..3] == b"ID3" {
        return "mp3";
    }
    if head.len() >= 8 && &head[4..8] == b"ftyp" {
        return "aac";
    }
    if head.len() >= 4 && &head[..4] == b"OggS" {
        return "ogg";
    }
    if head.len() >= 4 && &head[..4] == b"fLaC" {
        return "flac";
    }
    if head.len() >= 4 && &head[..4] == b"RIFF" {
        return "wav";
    }
    if head.len() >= 2 && head[0] == 0xff && (head[1] & 0xe0) == 0xe0 {
        // adts aac не имеет layer bits, mp3 имеет
        return if head[1] & 0x06 == 0 { "aac" } else { "mp3" };
    }
    "mp3"
}

fn detect_hint(path: &Path) -> &'static str {
    let mut buf = [0u8; 16];
    let Ok(mut file) = File::open(path) else {
        return "mp3";
    };
    let Ok(n) = file.read(&mut buf) else {
        return "mp3";
    };
    detect_hint_prefix(&buf[..n])
}

pub(crate) fn build_decoder(source: PlaybackSource) -> Result<rodio::Decoder<BoxedSource>, String> {
    build_decoder_mode(source, true)
}

// фоновый замер громкости читает тот же поток вторым декодером: его таймауты
// и ожидания не должны считать себя буферизацией или убивать воспроизведение
fn build_decoder_background(source: PlaybackSource) -> Result<rodio::Decoder<BoxedSource>, String> {
    build_decoder_mode(source, false)
}

fn build_decoder_mode(
    source: PlaybackSource,
    watchdog: bool,
) -> Result<rodio::Decoder<BoxedSource>, String> {
    let (data, hint, byte_len): (BoxedSource, &'static str, Option<u64>) = match source {
        PlaybackSource::File(path) => {
            let file = File::open(&path).map_err(|e| format!("open audio file: {e}"))?;
            (Box::new(BufReader::new(file)), detect_hint(&path), None)
        }
        PlaybackSource::Chunked(stream) => {
            // точная длина делает ranged-декодер seekable: иначе mp3/aac могут
            // сканировать вперед или не уметь обратный seek
            let byte_len = stream.total().filter(|total| *total > 0);
            let data: BoxedSource = if watchdog {
                Box::new(stream.reader())
            } else {
                Box::new(stream.background_reader())
            };
            (data, stream.hint(), byte_len)
        }
    };

    let mut builder = rodio::Decoder::builder()
        .with_data(data)
        .with_hint(hint)
        .with_gapless(true);
    if let Some(total) = byte_len {
        builder = builder.with_byte_len(total);
    }
    builder
        .build()
        .map_err(|e| format!("decoding error: {e}"))
}

fn build_playback_source(
    source: PlaybackSource,
    gain_milli: Arc<AtomicU32>,
    eq: Arc<Mutex<EqSettings>>,
    pitch_milli: Arc<std::sync::atomic::AtomicU32>,
    tempo_milli: Arc<std::sync::atomic::AtomicU32>,
    analyser: Arc<AnalyserBuffer>,
    trim: Option<EdgeTrim>,
    live: Option<Arc<LiveLoudness>>,
) -> Result<(PlaybackSourceBox, Option<Duration>), String> {
    build_playback_source_with_skip(
        source,
        gain_milli,
        eq,
        pitch_milli,
        tempo_milli,
        analyser,
        trim,
        None,
        live,
    )
}

// skip нужен только перемотке hls: декодер стартует с целевого сегмента и пропускает
// смещение до точной секунды до DSP и транспорта, поэтому оно считается в секундах файла
#[allow(clippy::too_many_arguments)]
fn build_playback_source_with_skip(
    source: PlaybackSource,
    gain_milli: Arc<AtomicU32>,
    eq: Arc<Mutex<EqSettings>>,
    pitch_milli: Arc<std::sync::atomic::AtomicU32>,
    tempo_milli: Arc<std::sync::atomic::AtomicU32>,
    analyser: Arc<AnalyserBuffer>,
    trim: Option<EdgeTrim>,
    skip: Option<Duration>,
    live: Option<Arc<LiveLoudness>>,
) -> Result<(PlaybackSourceBox, Option<Duration>), String> {
    let chunked = matches!(source, PlaybackSource::Chunked(_));
    let decoder = build_decoder(source)?;
    // у чанкового потока длительность еще не гарантирована: total_duration может
    // пойти читать файл до конца и снова превратить стрим в полную загрузку
    let detected = if chunked {
        None
    } else {
        decoder.total_duration()
    };
    let decoder: PlaybackSourceBox = match skip {
        Some(skip) if !skip.is_zero() => Box::new(decoder.skip_duration(skip)),
        _ => Box::new(decoder),
    };
    // тишина по краям: без нее стык двух треков звучит как пауза
    let decoder: PlaybackSourceBox = match trim {
        Some(trim) if !trim.is_noop() => Box::new(TrimSource::new(decoder, trim)),
        _ => decoder,
    };
    let measured: PlaybackSourceBox = match live {
        Some(live) => Box::new(LoudnessTap::new(decoder, live)),
        None => decoder,
    };
    let gain = GainSource::new(measured, gain_milli);
    let pitch = ResampleSource::new(gain, pitch_milli);
    let tempo = TempoSource::new(pitch, tempo_milli);
    let eq = EqSource::new(tempo, eq);
    // 0 от декодера значит неизвестно, а не нулевая длина
    let detected = detected.filter(|d| !d.is_zero());
    // 2 мс в начале гасят щелчок; fade_out у rodio 0.23 глушит источник после
    // первых N мс, а не в конце, поэтому конец режет TrimSource
    let source: PlaybackSourceBox =
        Box::new(AnalyserSource::new(eq, analyser).fade_in(Duration::from_millis(2)));
    Ok((source, detected))
}

// тишина по краям нужна только при включенном переходе: в обычном режиме звук не меняем
fn edge_trim(state: &AppState, source: &PlaybackSource) -> Option<EdgeTrim> {
    // чанковый поток нельзя сканировать целиком: это снова ждало бы весь трек
    if matches!(source, PlaybackSource::Chunked(_)) {
        return None;
    }
    let settings = settings_snapshot(state);
    if settings.transition == TransitionMode::Off {
        return None;
    }
    trim::scan_cached(source, 0, trim::silence_threshold(settings.gapless_strength))
}

// ключ замера: трек плюс размер файла, чтобы смена качества не подхватила чужой замер
fn loudness_key(source: &PlaybackSource, track_id: u64) -> String {
    let size = match source {
        PlaybackSource::File(path) => std::fs::metadata(path).map(|m| m.len()).unwrap_or(0),
        PlaybackSource::Chunked(stream) => stream.total().unwrap_or(0),
    };
    format!("{track_id}:{size}")
}

// живой замер нужен только chunked и только пока в store нет полного замера.
// громкость сервиса с неизвестным пиком уже полная и второй проход не требует
fn live_loudness(state: &AppState, key: &str, slot: Arc<AtomicU32>) -> Option<Arc<LiveLoudness>> {
    if !state.loudness.needs_measurement(key) {
        return None;
    }
    let settings = settings_snapshot(state);
    state.loudness_enabled.store(settings.normalization, Ordering::Relaxed);
    Some(Arc::new(LiveLoudness::new(
        key.to_string(),
        slot,
        state.loudness.clone(),
        state.settings.clone(),
        state.loudness_enabled.clone(),
    )))
}

// громкость назвал сам сервис: кладем ее под тем же ключом, что и замер, тогда
// усиление стоит с первого сэмпла и декодировать файл ради него не нужно
pub fn seed_loudness(state: &AppState, track_id: u64, total: Option<u64>, lufs: f32) {
    if !lufs.is_finite() {
        return;
    }
    let key = format!("{track_id}:{}", total.unwrap_or(0));
    if state.loudness.get(&key).is_some() {
        return;
    }
    state.loudness.put(
        &key,
        loudness::Loudness {
            lufs,
            // пик неизвестен: ограничение только по громкости
            true_peak_dbtp: loudness::PEAK_UNKNOWN,
            version: loudness::LOUDNESS_VERSION,
        },
    );
    log::debug!("[loudness] {track_id}: уровень {lufs:.1} lufs от сервиса");
}

fn settings_snapshot(state: &AppState) -> AudioSettings {
    state.settings.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

// усиление в тысячных по готовому замеру, 1000 значит без усиления
fn gain_milli_for(state: &AppState, key: &str, settings: &AudioSettings) -> u32 {
    if !settings.normalization {
        return 1000;
    }
    match state.loudness.get(key) {
        Some(measured) => loudness::db_to_milli(measured.gain_db(
            settings.normalization_target_lufs,
            TRUE_PEAK_CEILING_DBTP,
        )),
        None => 1000,
    }
}

// замер в фоне: старт трека не ждет декода, усиление подъезжает плавно
// один декод на ключ: повторные запросы (переход, seek, переключение настройки)
// встают в очередь ожидания, а не декодируют файл заново
fn spawn_loudness_analysis(
    state: &AppState,
    source: PlaybackSource,
    key: String,
    slot: Arc<AtomicU32>,
    gen: u64,
    duration_ms: u32,
) {
    // chunked меряется инкрементально из уже декодируемых сэмплов: второй
    // декодер читал бы сеть заново и мешал играющему потоку
    if matches!(&source, PlaybackSource::Chunked(_)) {
        return;
    }
    let inflight = state.loudness_inflight.clone();
    {
        let Ok(mut map) = inflight.lock() else {
            return;
        };
        match map.get_mut(&key) {
            Some(waiters) => {
                waiters.push((slot, gen));
                return;
            }
            None => {
                map.insert(key.clone(), vec![(slot, gen)]);
            }
        }
    }
    let mode = settings_snapshot(state).normalization_mode;
    let store = state.loudness.clone();
    let settings = state.settings.clone();
    let generation = state.loudness_gen.clone();
    let slots = loudness_slots();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(LOUDNESS_DELAY_MS)).await;
        if !loudness_analysis_relevant(&inflight, &generation, &key) {
            return;
        }
        // одновременно идёт один фоновый замер; быстрый режим сам поднимает три окна
        let Ok(permit) = slots.acquire_owned().await else {
            return;
        };
        if !loudness_analysis_relevant(&inflight, &generation, &key) {
            return;
        }
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            let keep_inflight = inflight.clone();
            let keep_generation = generation.clone();
            let keep_key = key.clone();
            let measured = measure(&source, mode, duration_ms, &|| {
                loudness_analysis_relevant(&keep_inflight, &keep_generation, &keep_key)
            });
            // запись снимаем всегда: иначе ключ навсегда останется в полете
            let waiters = inflight
                .lock()
                .ok()
                .and_then(|mut map| map.remove(&key))
                .unwrap_or_default();
            let Some(measured) = measured else {
                return;
            };
            store.put(&key, measured);
            let settings = settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if !settings.normalization {
                return;
            }
            let value = loudness::db_to_milli(measured.gain_db(
                settings.normalization_target_lufs,
                TRUE_PEAK_CEILING_DBTP,
            ));
            for (slot, gen) in waiters {
                // запоздавший замер не должен перебить усиление другого запуска
                if generation.load(Ordering::Relaxed) == gen {
                    slot.store(value, Ordering::Relaxed);
                }
            }
        })
        .await;
    });
}

fn loudness_slots() -> Arc<tokio::sync::Semaphore> {
    static SLOTS: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();
    Arc::clone(SLOTS.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(1))))
}

// замер нужен, пока у ключа есть waiter актуального поколения; устаревший ключ снимаем
fn loudness_analysis_relevant(
    inflight: &LoudnessWaiters,
    generation: &AtomicU64,
    key: &str,
) -> bool {
    let Ok(mut map) = inflight.lock() else {
        return false;
    };
    let keep = map.get(key).is_some_and(|waiters| {
        waiters
            .iter()
            .any(|(_, waiter_gen)| generation.load(Ordering::Relaxed) == *waiter_gen)
    });
    if !keep {
        map.remove(key);
    }
    keep
}

// замер по режиму: точный идет по всему треку, быстрый по трем окнам
fn measure<F: Fn() -> bool + Sync>(
    source: &PlaybackSource,
    mode: LoudnessMode,
    duration_ms: u32,
    keep: &F,
) -> Option<Loudness> {
    if !keep() {
        return None;
    }
    // у чанкового потока seek дергает загрузчик: быстрый замер окнами
    // сбил бы воспроизведение, поэтому читаем его целиком
    let mode = if matches!(source, PlaybackSource::Chunked(_)) {
        LoudnessMode::Accurate
    } else {
        mode
    };
    if mode == LoudnessMode::Fast {
        // окна не удались (нет seek или трек короткий): честнее целиком
        if let Some(measured) = measure_windows(source, duration_ms, keep) {
            return Some(measured);
        }
        if !keep() {
            return None;
        }
    }
    let decoder = build_decoder_background(source.clone()).ok()?;
    let channels = decoder.channels().get() as usize;
    let sample_rate = decoder.sample_rate().get();
    let pass = loudness::analyze_stream_while(decoder, channels, sample_rate, || keep())?;
    if !keep() {
        return None;
    }
    loudness::combine(&[pass])
}

// быстрый режим: три окна параллельно, по потоку на окно
fn measure_windows<F: Fn() -> bool + Sync>(
    source: &PlaybackSource,
    duration_ms: u32,
    keep: &F,
) -> Option<Loudness> {
    if !keep() {
        return None;
    }
    let total = source_duration_secs(source, duration_ms)?;
    if total < loudness::FAST_MIN_SECS || !keep() {
        return None;
    }
    let passes: Vec<loudness::Pass> = std::thread::scope(|scope| {
        let handles: Vec<_> = loudness::FAST_WINDOW_START
            .iter()
            .map(|start| {
                let source = source.clone();
                let at = total * start;
                scope.spawn(move || measure_window(&source, at, keep))
            })
            .collect();
        handles
            .into_iter()
            .filter_map(|handle| handle.join().ok().flatten())
            .collect()
    });
    if !keep() {
        return None;
    }
    // одного окна для гейтинга мало
    if passes.len() < 2 {
        return None;
    }
    let mut measured = loudness::combine(&passes)?;
    // окна не видят пик между ними: запас, чтобы буст не перелетел потолок
    measured.true_peak_dbtp += loudness::FAST_PEAK_MARGIN_DB;
    Some(measured)
}

fn measure_window<F: Fn() -> bool + Sync>(
    source: &PlaybackSource,
    at_secs: f64,
    keep: &F,
) -> Option<loudness::Pass> {
    if !keep() {
        return None;
    }
    let mut decoder = build_decoder_background(source.clone()).ok()?;
    decoder.try_seek(Duration::from_secs_f64(at_secs)).ok()?;
    let channels = decoder.channels().get() as usize;
    let sample_rate = decoder.sample_rate().get();
    // первые 100 мс после seek: разгон фильтров и мусор на стыке
    let skip = (sample_rate as f64 * 0.1) as usize * channels;
    let take = (sample_rate as f64 * loudness::FAST_WINDOW_SECS) as usize * channels;
    loudness::analyze_stream_while(decoder.skip(skip).take(take), channels, sample_rate, || keep())
}

fn source_duration_secs(source: &PlaybackSource, duration_ms: u32) -> Option<f64> {
    if duration_ms > 0 {
        return Some(duration_ms as f64 / 1000.0);
    }
    let decoder = build_decoder_background(source.clone()).ok()?;
    let total = decoder.total_duration()?;
    (!total.is_zero()).then(|| total.as_secs_f64())
}

// пересчитать усиление текущего трека после смены настроек нормализации
fn refresh_gain(state: &AppState, settings: &AudioSettings) {
    let current = match state.gain_slot.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        Some(slot) => slot,
        None => return,
    };
    let value = match (settings.normalization, state.loudness.get(&current.key)) {
        (false, _) => 1000,
        (true, Some(measured)) => loudness::db_to_milli(measured.gain_db(
            settings.normalization_target_lufs,
            TRUE_PEAK_CEILING_DBTP,
        )),
        (true, None) => {
            // включали без готового замера: у файла считаем в фоне, а chunked
            // уже идет через живой измеритель и второго читателя не запускает
            let (source, duration_ms) = {
                let pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
                (pb.source.clone(), pb.duration_ms)
            };
            if let Some(source) = source {
                if !matches!(source, PlaybackSource::Chunked(_)) {
                    spawn_loudness_analysis(
                        state,
                        source,
                        current.key.clone(),
                        current.slot.clone(),
                        current.gen,
                        duration_ms,
                    );
                }
            }
            1000
        }
    };
    current.slot.store(value, Ordering::Relaxed);
}
fn emit_state(state: &AppState, name: &str, real_offset_ms: u64) {
    let pos = output_position(state);
    if let Some(app) = state.app_handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        let _ = app.emit(
            "playback:state",
            serde_json::json!({
                "state": name,
                "position": pos,
                "real_offset_ms": real_offset_ms,
            }),
        );
    }
}

#[derive(serde::Serialize)]
pub struct PlaybackSync {
    pub position_sec: f64,
    pub real_offset_ms: u64,
    // длительность, известная движку: фронт берет ее, если метаданные sc пустые
    pub duration_ms: u64,
    // длительность распознана по файлу: она точнее метаданных sc, а копия
    // может быть короче оригинала
    pub duration_from_file: bool,
}

fn current_duration_ms(state: &AppState) -> u64 {
    state.playback.lock().unwrap_or_else(|e| e.into_inner()).duration_ms as u64
}

fn duration_from_file(state: &AppState) -> bool {
    state.playback.lock().unwrap_or_else(|e| e.into_inner()).duration_from_file
}

pub(crate) fn output_position(state: &AppState) -> f64 {
    let output = state.player.lock().unwrap_or_else(|e| e.into_inner()).get_pos().as_secs_f64();
    state.playback.lock().unwrap_or_else(|e| e.into_inner()).position_at(output).as_secs_f64()
}

fn main_volume(state: &AppState) -> f32 {
    let pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
    if pb.is_muted { 0.0 } else { pb.volume }
}

// очередь изменилась: уже подготовленный следующий трек больше не актуален
pub fn clear_queued_next(state: &AppState) {
    finish_transition(state, true);
}

fn finish_transition(state: &AppState, clear_queue: bool) {
    // очередь забираем только по флагу: seek должен оставить следующий трек
    let had_appended = state.appended_next.lock().unwrap_or_else(|e| e.into_inner()).take().is_some();
    let had_transition = state.transition.lock().unwrap_or_else(|e| e.into_inner()).take().is_some();
    let outgoing = state.outgoing.lock().unwrap_or_else(|e| e.into_inner()).take();
    let had_outgoing = outgoing.is_some();
    if let Some(old) = outgoing {
        old.stop();
    }

    let cancelled = had_appended || had_transition || had_outgoing;
    // переход уже собирают, но еще не опубликовали: seek обязан его отменить
    let starting = state.transition_starting.load(Ordering::SeqCst);
    if clear_queue || cancelled || starting {
        state.transition_gen.fetch_add(1, Ordering::Relaxed);
    }
    state.transition_starting.store(false, Ordering::Relaxed);
    // queued_next сам по себе не повод: в crossfade он лежит всю песню, и seek
    // слал бы отмену перехода, которого не было
    if cancelled {
        let app = state.app_handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref().cloned();
        if let Some(app) = app {
            let _ = app.emit("track:auto-advance-cancelled", serde_json::json!({}));
        }
    }

    if clear_queue {
        state.queued_next.lock().unwrap_or_else(|e| e.into_inner()).take();
    }
    // громкость читаем до лока player: порядок локов playback -> player
    let volume = main_volume(state);
    state.player.lock().unwrap_or_else(|e| e.into_inner()).set_volume(volume);
}

// новый источник в свежий плеер: clear() на старом может ждать аудиопоток
fn install_source(
    state: &AppState,
    source: PlaybackSourceBox,
    volume: f32,
    playing: bool,
) -> Result<(), String> {
    let next = {
        let sink = state._sink_handle.lock().unwrap_or_else(|e| e.into_inner());
        let Some(sink) = sink.as_ref() else {
            return Err("аудиовыход ещё не открыт".into());
        };
        ensure_analyser_running(state);
        let player = rodio::Player::connect_new(sink.mixer());
        player.append(source);
        player.set_volume(volume);
        player.set_speed(1.0);
        if playing {
            player.play();
        } else {
            player.pause();
        }
        player
    };
    let old = std::mem::replace(&mut *state.player.lock().unwrap_or_else(|e| e.into_inner()), next);
    old.stop();
    Ok(())
}

fn stop_tick(state: &AppState) {
    let handle = state.tick_task.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(handle) = handle {
        handle.abort();
    }
}

fn stop_all(state: &AppState) {
    stop_tick(state);
    state.player.lock().unwrap_or_else(|e| e.into_inner()).stop();
    state.playback.lock().unwrap_or_else(|e| e.into_inner()).stop();
}

fn apply_volumes(state: &AppState, volume: f32) {
    let gains = {
        let guard = state.transition.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(|run| (run.in_gain, run.out_gain))
    };
    let (in_gain, out_gain) = gains.unwrap_or((1.0, 0.0));
    state.player.lock().unwrap_or_else(|e| e.into_inner()).set_volume(volume * in_gain);
    if let Some(old) = state.outgoing.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        old.set_volume(volume * out_gain);
    }
}

fn transition_gains(progress: f32) -> (f32, f32) {
    let angle = progress.clamp(0.0, 1.0) * std::f32::consts::FRAC_PI_2;
    (angle.cos(), angle.sin())
}

// длительность приходит в мс, позиция в секундах: не смешивать
fn near_end(duration_ms: u32, pos_secs: f64) -> bool {
    duration_ms > 0
        && (duration_ms as f64 / 1000.0 - pos_secs) <= QUEUE_LOOKAHEAD_SECS
}

fn start_transition(
    state: &AppState,
    mut next: QueuedTrack,
    length: f32,
) -> Result<(), String> {
    state.ensure_default_sink()?;
    // seek или смена трека во время сборки входящего меняют поколение:
    // тогда результат сборки уже устарел и подменять плеер нельзя
    let transition_gen_at_start = state.transition_gen.load(Ordering::SeqCst);
    let settings = settings_snapshot(state);
    let key = loudness_key(&next.source, next.track_id);
    let measured = state.loudness.get(&key);
    // замер мог досчитаться, пока играл предыдущий трек: берем самое свежее значение
    let gain_db = match (settings.normalization, measured) {
        (true, Some(measured)) => measured.gain_db(
            settings.normalization_target_lufs,
            TRUE_PEAK_CEILING_DBTP,
        ),
        _ => next.gain_db,
    };
    let gen = state.loudness_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let chunked = matches!(&next.source, PlaybackSource::Chunked(_));
    // chunked копит замер только в живом измерителе; его слот уже мог получать
    // промежуточные значения, пока трек стоял в очереди
    let slot = if chunked {
        next.gain_slot.clone()
    } else {
        Arc::new(AtomicU32::new(loudness::db_to_milli(gain_db)))
    };
    let needs_measurement = state.loudness.needs_measurement(&key);
    let live = match (chunked, next.live.clone()) {
        (true, Some(live)) => Some(live),
        (true, None) => live_loudness(state, &key, slot.clone()),
        (false, _) => None,
    };
    next.gain_slot = slot.clone();
    next.live = live.clone();
    if chunked {
        let gain = if settings.normalization { gain_db } else { 0.0 };
        slot.store(loudness::db_to_milli(gain), Ordering::Relaxed);
    }
    // слот уходящего трека сохраняем: откат seek-ом должен вернуть и усиление
    let from_gain = {
        let mut current = state.gain_slot.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::replace(
            &mut *current,
            Some(GainSlot {
                slot: slot.clone(),
                key: key.clone(),
                gen,
            }),
        )
    };
    // что уходит: источник, длина и срез нужны, чтобы вернуть трек на место
    let (from_source, from_track_id, from_duration_ms, from_file, from_trim, from_speed, from_live) = {
        let pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        (
            pb.source.clone(),
            pb.current_track_id,
            pb.duration_ms,
            pb.duration_from_file,
            pb.trim,
            pb.speed,
            pb.live.clone(),
        )
    };
    // уходящий останется на своих атомиках: входящему ставим отдельный транспорт
    let from_transport = state.transport();

    // тишина по краям: кроссфейд должен начинаться на реальном конце трека
    let trim = trim::scan_cached(
        &next.source,
        next.duration_ms,
        trim::silence_threshold(settings.gapless_strength),
    );
    // у копии-варианта своя скорость: входящий не должен ехать в темпе уходящего
    let next_speed = (settings.speed * next.speed_ratio).clamp(0.5, 2.0);
    let transport = Transport::new(next_speed, settings.pitch_semitones, settings.linked);
    let (source, detected) = match build_playback_source(
        next.source.clone(),
        slot.clone(),
        state.eq.clone(),
        transport.pitch_milli.clone(),
        transport.tempo_milli.clone(),
        state.analyser.clone(),
        trim,
        live.clone(),
    ) {
        Ok(built) => built,
        Err(err) => {
            // переход не состоялся: слот усиления возвращаем уходящему треку
            *state.gain_slot.lock().unwrap_or_else(|e| e.into_inner()) = from_gain.clone();
            return Err(err);
        }
    };

    let next_player = {
        let sink = state._sink_handle.lock().unwrap_or_else(|e| e.into_inner());
        let Some(sink) = sink.as_ref() else {
            return Err("аудиовыход ещё не открыт".into());
        };
        ensure_analyser_running(state);
        let player = rodio::Player::connect_new(sink.mixer());
        player.append(source);
        player.set_volume(0.0);
        player.set_speed(1.0);
        player.play();
        player
    };

    // пока собирали входящий, seek уже пересобрал плеер или сменил трек:
    // возвращаем входящий в очередь и усиление уходящему, плеер не трогаем
    if state.transition_gen.load(Ordering::SeqCst) != transition_gen_at_start
        || state
            .playback
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .current_track_id
            != from_track_id
    {
        drop(next_player);
        *state.gain_slot.lock().unwrap_or_else(|e| e.into_inner()) = from_gain;
        let mut queued = state.queued_next.lock().unwrap_or_else(|e| e.into_inner());
        if queued.is_none() {
            *queued = Some(next);
        }
        return Ok(());
    }

    let volume = main_volume(state);
    let old = {
        let mut current = state.player.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::replace(&mut *current, next_player)
    };
    old.set_volume(volume);
    *state.outgoing.lock().unwrap_or_else(|e| e.into_inner()) = Some(old);

    // активным транспортом становится входящий: set_audio_settings дальше
    // меняет только его, уходящий остается на своих атомиках
    state.install_transport(transport);
    // длина из файла точнее метаданных sc, иначе кроссфейд стартует не там
    let actual_duration = detected
        .map(|d| d.as_millis().min(u32::MAX as u128) as u32)
        .unwrap_or(next.duration_ms);
    {
        let mut pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        pb.start(next.source.clone(), next.track_id, Some(slot.clone()), next_speed);
        pb.trim = trim;
        pb.live = live.clone();
        pb.duration_ms = actual_duration;
        pb.duration_from_file = detected.is_some();
    }

    let next_track_id = next.track_id;
    let next_source = next.source.clone();
    *state.transition.lock().unwrap_or_else(|e| e.into_inner()) = Some(TransitionRun {
        length: length.max(0.001),
        elapsed: 0.0,
        in_gain: 0.0,
        out_gain: 1.0,
        from_source,
        from_track_id,
        from_duration_ms,
        from_file,
        from_trim,
        from_gain,
        from_live,
        from_transport,
        from_speed,
        next,
    });
    state.transition_gen.fetch_add(1, Ordering::Relaxed);
    // маркер перехода уже стоит, резерв больше не нужен
    state.transition_starting.store(false, Ordering::Relaxed);
    // номер перехода: фронт по нему отбрасывает устаревшие события
    let transition_gen = state.transition_gen.load(Ordering::Relaxed);

    // если замер не успел, файл досчитаем в фоне; chunked уже идет через живой измеритель
    if settings.normalization
        && needs_measurement
        && matches!(&next_source, PlaybackSource::File(_))
    {
        spawn_loudness_analysis(state, next_source, key, slot, gen, actual_duration);
    }

    if let Some(app) = state.app_handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        let _ = app.emit(
            "track:auto-advanced",
            serde_json::json!({
                "track_id": next_track_id,
                "duration_ms": actual_duration,
                "position": 0.0,
                "fade_secs": length,
                "gen": transition_gen,
            }),
        );
    }
    Ok(())
}

fn ensure_tick_running(state: &AppState) {
    let mut tick = state.tick_task.lock().unwrap_or_else(|e| e.into_inner());
    if tick.is_some() {
        return;
    }

    let playback = state.playback.clone();
    let app_handle = state.app_handle.clone();
    let player = state.player.clone();
    let outgoing = state.outgoing.clone();
    let settings = state.settings.clone();
    let queued_next = state.queued_next.clone();
    let transition = state.transition.clone();
    let transition_starting = state.transition_starting.clone();
    let position_tick = state.position_tick_ms.clone();
    let appended_next = state.appended_next.clone();
    let transition_gen = state.transition_gen.clone();
    let eq = state.eq.clone();
    // транспорт активного плеера: стык ставит входящему свой
    let transport_slot = state.transport.clone();
    let analyser = state.analyser.clone();
    let auto_end = state.auto_end.clone();

    let tick_slot = state.tick_task.clone();
    let handle = tauri::async_runtime::spawn(async move {
        let _slot_guard = TaskSlotGuard(tick_slot);
        let mut interval = tokio::time::interval(Duration::from_millis(TRANSITION_TICK_MS));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut was_playing = false;
        let mut last_emit = Instant::now();

        loop {
            interval.tick().await;
            // без перехода точность 20 мс не нужна, хватает 50
            let idle = settings
                .lock()
                .map(|s| s.transition == TransitionMode::Off)
                .unwrap_or(true);
            let step = if idle {
                IDLE_TICK_MS
            } else {
                TRANSITION_TICK_MS
            };
            // на паузе тик не нужен, но если цикл жив - спим долго
            interval.reset_after(Duration::from_millis(if was_playing {
                step
            } else {
                STOPPED_TICK_MS
            }));

            let output = {
                let p = player.lock().unwrap_or_else(|e| e.into_inner());
                p.get_pos().as_secs_f64()
            };

            // стык gapless: следующий источник уже стоит в очереди плеера, rodio
            // уменьшает счетчик источников, когда текущий доиграл, а позиция нового
            // начинается с нуля, значит вести надо новый трек
            let seam = appended_next
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_some()
                && player.lock().unwrap_or_else(|e| e.into_inner()).len() <= 1;
            if seam {
                let next = appended_next.lock().unwrap_or_else(|e| e.into_inner()).take();
                if let Some(next) = next {
                    // входящий стыка живет на своем транспорте и своей скорости
                    *transport_slot.lock().unwrap_or_else(|e| e.into_inner()) =
                        next.transport.clone();
                    {
                        let mut pb = playback.lock().unwrap_or_else(|e| e.into_inner());
                        pb.source = Some(next.source);
                        pb.current_track_id = next.track_id;
                        pb.duration_ms = next.duration_ms;
                        pb.duration_from_file = next.from_file;
                        pb.gain_slot = Some(next.gain_slot.clone());
                        pb.live = next.live.clone();
                        pb.trim = next.trim;
                        pb.speed = next.speed;
                        pb.src_anchor = 0.0;
                        pb.out_anchor = 0.0;
                        pb.ended_reported = false;
                        pb.is_playing = true;
                        pb.seek_skip_tick = 0;
                    }
                    let app = app_handle
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .as_ref()
                        .cloned();
                    if let Some(app) = app {
                        // слот усиления переезжает вместе с треком: иначе смена
                        // нормализации после стыка бьет по прошлому треку
                        let st = app.state::<AppState>();
                        *st.gain_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(GainSlot {
                            slot: next.gain_slot.clone(),
                            key: next.key.clone(),
                            gen: st.loudness_gen.load(Ordering::Relaxed),
                        });
                        // gapless не откатывается seek-ом, поэтому номер поколения
                        // здесь не нужен: фронт фильтрует только события кроссфейда
                        let _ = app.emit(
                            "track:auto-advanced",
                            serde_json::json!({
                                "track_id": next.track_id,
                                "duration_ms": next.duration_ms,
                                "position": 0.0,
                            }),
                        );
                    }
                    log::warn!("[gapless] switched to {} at {:.2}", next.track_id, output);
                    log::info!("[auto] {}: first_sound_ms=0.0 (gapless)", next.track_id);
                    continue;
                }
            }

            let mode = settings
                .lock()
                .map(|s| s.transition)
                .unwrap_or(TransitionMode::Off);

            // gapless: готовый следующий трек добавляем в тот же плеер,
            // rodio доигрывает его сразу после текущего, без паузы
            if mode == TransitionMode::Gapless {
                let has_transition = transition.lock().unwrap_or_else(|e| e.into_inner()).is_some();
                let has_appended = appended_next.lock().unwrap_or_else(|e| e.into_inner()).is_some();
                if !has_transition && !has_appended {
                    let queued = queued_next
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .as_ref()
                        .cloned();
                    if let Some(queued) = queued {
                        let gen = transition_gen.load(Ordering::Relaxed);
                        let current_id = playback
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .current_track_id;
                        let source = queued.source.clone();
                        let slot = queued.gain_slot.clone();
                        let expected_ms = queued.duration_ms;
                        // настройки читаем до лока playback, порядок локов тот же
                        let settings_now = settings
                            .lock()
                            .map(|s| s.clone())
                            .unwrap_or_default();
                        let silence = trim::silence_threshold(settings_now.gapless_strength);
                        // у следующего трека своя скорость: копия может быть быстрее или медленнее
                        let next_speed = (settings_now.speed * queued.speed_ratio).clamp(0.5, 2.0);
                        let transport = Transport::new(
                            next_speed,
                            settings_now.pitch_semitones,
                            settings_now.linked,
                        );
                        let eq2 = eq.clone();
                        let pitch2 = transport.pitch_milli.clone();
                        let tempo2 = transport.tempo_milli.clone();
                        let analyser2 = analyser.clone();
                        // chunked греет свой живой замер, как только реально начнет играть;
                        // файл по-прежнему может мерить фоновый быстрый проход
                        let live = if matches!(&source, PlaybackSource::Chunked(_)) {
                            queued.live.clone().or_else(|| {
                                app_handle
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .as_ref()
                                    .and_then(|app| {
                                        live_loudness(&app.state::<AppState>(), &queued.key, slot.clone())
                                    })
                            })
                        } else {
                            None
                        };
                        let live2 = live.clone();
                        let built = tauri::async_runtime::spawn_blocking(move || {
                            // тишина по краям: без отреза стык слышен как пауза
                            let trim = trim::scan_cached(&source, expected_ms, silence);
                            build_playback_source(source, slot, eq2, pitch2, tempo2, analyser2, trim, live2)
                                .map(|built| (trim, built))
                        })
                        .await;
                        match built {
                            Ok(Ok((trim, (prepared, detected)))) => {
                                // забираем только тот трек, который собирали
                                {
                                    let mut stored =
                                        queued_next.lock().unwrap_or_else(|e| e.into_inner());
                                    if stored.as_ref().map(|q| q.track_id) == Some(queued.track_id) {
                                        *stored = None;
                                    }
                                }
                                // пока декодер собирался, могли сменить трек или режим
                                let same_track = transition_gen.load(Ordering::Relaxed) == gen
                                    && playback
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .current_track_id
                                        == current_id;
                                if !same_track {
                                    // seek или пауза не должны терять готовый трек
                                    if playback
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .current_track_id
                                        == current_id
                                    {
                                        *queued_next.lock().unwrap_or_else(|e| e.into_inner()) =
                                            Some(queued);
                                    }
                                    continue;
                                }
                                let still_gapless = settings
                                    .lock()
                                    .map(|s| s.transition == TransitionMode::Gapless)
                                    .unwrap_or(false);
                                if !still_gapless {
                                    // режим сменили на crossfade: трек еще пригодится
                                    *queued_next.lock().unwrap_or_else(|e| e.into_inner()) =
                                        Some(queued);
                                    continue;
                                }
                                player.lock().unwrap_or_else(|e| e.into_inner()).append(prepared);
                                let duration_ms = detected
                                    .map(|d| d.as_millis().min(u32::MAX as u128) as u32)
                                    .unwrap_or(queued.duration_ms);
                                *appended_next.lock().unwrap_or_else(|e| e.into_inner()) =
                                    Some(GaplessNext {
                                        track_id: queued.track_id,
                                        duration_ms,
                                        from_file: detected.is_some(),
                                        source: queued.source,
                                        gain_slot: queued.gain_slot,
                                        key: queued.key,
                                        live,
                                        trim,
                                        transport,
                                        speed: next_speed,
                                    });
                                log::warn!(
                                    "[gapless] appended {} dur={duration_ms} trim={}",
                                    queued.track_id,
                                    match trim {
                                        Some(t) => format!("{}..{}", t.head, t.tail),
                                        None => "none".to_string(),
                                    }
                                );
                            }
                            Ok(Err(err)) => {
                                log::warn!("[gapless] {err}");
                                {
                                    let mut stored =
                                        queued_next.lock().unwrap_or_else(|e| e.into_inner());
                                    if stored.as_ref().map(|q| q.track_id) == Some(queued.track_id) {
                                        *stored = None;
                                    }
                                }
                                if let Some(app) =
                                    app_handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
                                {
                                    let _ = app.emit(
                                        "track:auto-advance-cancelled",
                                        serde_json::json!({}),
                                    );
                                }
                            }
                            Err(err) => {
                                log::warn!("[gapless] build: {err}");
                                {
                                    let mut stored =
                                        queued_next.lock().unwrap_or_else(|e| e.into_inner());
                                    if stored.as_ref().map(|q| q.track_id) == Some(queued.track_id) {
                                        *stored = None;
                                    }
                                }
                                if let Some(app) =
                                    app_handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
                                {
                                    let _ = app.emit(
                                        "track:auto-advance-cancelled",
                                        serde_json::json!({}),
                                    );
                                }
                            }
                        }
                    }
                }
            }

            let is_empty = player.lock().unwrap_or_else(|e| e.into_inner()).empty();
            let (is_playing, pos, skip, duration_ms, has_source, seeking, ended_track_id) = {
                let mut pb = playback.lock().unwrap_or_else(|e| e.into_inner());
                let skip = pb.seek_skip_tick;
                if skip > 0 {
                    pb.seek_skip_tick = skip - 1;
                }
                (
                    pb.is_playing,
                    pb.position_at(output).as_secs_f64(),
                    skip > 0,
                    pb.duration_ms,
                    pb.source.is_some(),
                    pb.seeking,
                    pb.current_track_id,
                )
            };

            was_playing = is_playing;
            if !is_playing || skip {
                continue;
            }
            // перемотка еще собирает новый источник: старый плеер мог опустеть,
            // но это не конец трека и не повод запускать переход или слать тики
            if seeking {
                continue;
            }

            // плеер опустел: файл кончился раньше метаданных sc, шлем конец один раз
            if is_empty && has_source {
                was_playing = false;
                let already = {
                    let mut pb = playback.lock().unwrap_or_else(|e| e.into_inner());
                    let already = pb.ended_reported;
                    pb.ended_reported = true;
                    already
                };
                if !already {
                    if let Ok(mut slot) = auto_end.lock() {
                        *slot = Some((Instant::now(), ended_track_id));
                    }
                    if let Some(app) = app_handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                        // отдаем фактическую позицию: по ней фронт отличает конец трека от обрыва потока
                        let _ = app.emit(
                            "playback:state",
                            serde_json::json!({
                                "state": "ended",
                                "position": pos,
                                "real_offset_ms": 0,
                            }),
                        );
                    }
                }
                continue;
            }

            if mode == TransitionMode::Crossfade {
                let has_transition = transition.lock().unwrap_or_else(|e| e.into_inner()).is_some();

                if has_transition {
                    let volume = main_volume_value(&playback);
                    // прогресс перехода считаем по аудио-клоку входящего трека,
                    // иначе при задержке тика исходящий обрывается на полной громкости
                    let incoming_pos = player.lock().unwrap_or_else(|e| e.into_inner()).get_pos().as_secs_f32();
                    let done = {
                        let mut guard = transition.lock().unwrap_or_else(|e| e.into_inner());
                        let Some(run) = guard.as_mut() else {
                            continue;
                        };
                        let media_len = run.length.max(0.001);
                        let progress = (incoming_pos / media_len).clamp(0.0, 1.0);
                        run.elapsed = progress * run.length;
                        let (out, incoming) = transition_gains(progress);
                        run.in_gain = incoming;
                        run.out_gain = out;
                        // громкость ставим под тем же локом: откат seek-ом не должен
                        // получить устаревший гейн фейда уже после возврата трека
                        player.lock().unwrap_or_else(|e| e.into_inner()).set_volume(volume * incoming);
                        if let Some(old) = outgoing.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                            old.set_volume(volume * out);
                        }
                        progress >= 1.0
                    };

                    if done {
                        transition.lock().unwrap_or_else(|e| e.into_inner()).take();
                        if let Some(old) = outgoing.lock().unwrap_or_else(|e| e.into_inner()).take() {
                            old.stop();
                        }
                        player.lock().unwrap_or_else(|e| e.into_inner()).set_volume(volume);
                        let track_id = playback
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .current_track_id;
                        if let Some(app) =
                            app_handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
                        {
                            let _ = app.emit(
                                "track:transition-complete",
                                serde_json::json!({
                                    "track_id": track_id,
                                    "duration_ms": duration_ms,
                                    "position": pos,
                                }),
                            );
                        }
                    }
                } else {
                    // настройки и очередь клонируем только у конца трека, а не каждый тик
                    let duration_secs = duration_ms as f64 / 1000.0;
                    let close_to_end = near_end(duration_ms, pos);
                    let has_next = if close_to_end {
                        queued_next.lock().unwrap_or_else(|e| e.into_inner()).is_some()
                    } else {
                        false
                    };
                    if has_next && duration_ms > 0 {
                        let settings_now = settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
                        let speed = playback.lock().unwrap_or_else(|e| e.into_inner()).speed.max(0.1) as f64;
                        let duration = duration_secs;
                        let wanted_fade_media = settings_now.crossfade_secs as f64 * speed;
                        let remaining = (duration - pos).max(0.0);
                        let fade_media = wanted_fade_media.min(remaining);
                        let at_end = pos >= duration - 0.002;

                        if at_end || pos >= duration - wanted_fade_media {
                            // очередь забираем и помечаем переход одной секцией,
                            // иначе queue_next_track успевает влезть в окно
                            let claimed = {
                                let mut queue = queued_next.lock().unwrap_or_else(|e| e.into_inner());
                                if queue.is_some() && !transition_starting.swap(true, Ordering::SeqCst)
                                {
                                    queue.take()
                                } else {
                                    None
                                }
                            };
                            if let Some(next) = claimed {
                                let next_track_id = next.track_id;
                                let fade = (fade_media / speed).max(0.02) as f32;
                                log::warn!(
                                    "[transition] crossfade at {:.2}/{:.2} fade {:.2}",
                                    pos, duration, fade
                                );
                                let app = app_handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref().cloned();
                                if let Some(app) = app {
                                    let state = app.state::<AppState>();
                                    if let Err(err) = start_transition(&state, next, fade) {
                                        log::warn!("[transition] {err}");
                                        state.transition_starting.store(false, Ordering::Relaxed);
                                        let _ = app.emit(
                                            "track:auto-advance-cancelled",
                                            serde_json::json!({}),
                                        );
                                    } else {
                                        // входящий звучит с начала фейда, то есть раньше конца текущего
                                        let early_ms = -(remaining / speed).max(0.0) * 1000.0;
                                        log::info!(
                                            "[auto] {next_track_id}: first_sound_ms={early_ms:.1} (crossfade)"
                                        );
                                    }
                                } else {
                                    transition_starting.store(false, Ordering::Relaxed);
                                }
                                continue;
                            }
                        }
                    }
                }
            }

            let emit_every =
                Duration::from_millis(position_tick.load(Ordering::Relaxed).clamp(50, 1000));
            if last_emit.elapsed() >= emit_every {
                last_emit = Instant::now();
                let (track_id, is_still_playing) = {
                    let pb = playback.lock().unwrap_or_else(|e| e.into_inner());
                    (pb.current_track_id, pb.is_playing)
                };
                if !is_still_playing {
                    continue;
                }
                if let Some(app) = app_handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                    let _ = app.emit(
                        "position-tick",
                        serde_json::json!({
                            "position": pos,
                            "track_id": track_id,
                        }),
                    );
                }
            }
        }
    });

    *tick = Some(handle);
}

fn main_volume_value(playback: &Arc<Mutex<crate::audio::state::Playback>>) -> f32 {
    let pb = playback.lock().unwrap_or_else(|e| e.into_inner());
    if pb.is_muted { 0.0 } else { pb.volume }
}

fn ensure_analyser_running(state: &AppState) {
    let mut task = state.analyser_task.lock().unwrap_or_else(|e| e.into_inner());
    if task.is_some() {
        return;
    }
    let app = state.app_handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref().cloned();
    let Some(app) = app else {
        return;
    };
    let buffer = state.analyser.clone();
    let playback = state.playback.clone();
    let task_slot = state.analyser_task.clone();
    let handle = tauri::async_runtime::spawn(async move {
        let _slot_guard = TaskSlotGuard(task_slot);
        crate::audio::analyser::run(app, buffer, playback).await;
    });
    *task = Some(handle);
}

fn start_source(
    source: PlaybackSource,
    track_id: u64,
    play_seq: Option<u64>,
    state: &AppState,
) -> Result<PlaybackSync, String> {
    // фронт мог уйти вперед, пока этот запрос ждал кэш: старый трек не стартуем
    let stale = match play_seq {
        Some(seq) => {
            let latest = state
                .play_seq
                .fetch_max(seq, std::sync::atomic::Ordering::SeqCst);
            seq < latest
        }
        None => false,
    };
    if stale {
        return Err(STALE_PLAY.into());
    }
    state.ensure_default_sink()?;
    // без перехода фронт может запустить следующий трек чуть раньше конца:
    // считаем отрицательное время до конца старого трека, если он почти доиграл
    let early_auto_ms = {
        let pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        if pb.source.is_some() && pb.current_track_id != track_id && pb.duration_ms > 0 {
            let output = state
                .player
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get_pos()
                .as_secs_f64();
            let pos = pb.position_at(output).as_secs_f64();
            let remaining = pb.duration_ms as f64 / 1000.0 - pos;
            if (-0.5..=2.0).contains(&remaining) {
                Some(-remaining / pb.speed.max(0.1) as f64 * 1000.0)
            } else {
                None
            }
        } else {
            None
        }
    };

    finish_transition(&state, true);
    // повторный старт того же чанкового трека: прежний читатель мог застрять в read
    if let PlaybackSource::Chunked(stream) = &source {
        stream.retire_readers();
    }
    let settings = settings_snapshot(&state);
    let key = loudness_key(&source, track_id);
    let gen = state.loudness_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let slot = Arc::new(AtomicU32::new(gain_milli_for(&state, &key, &settings)));
    *state.gain_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(GainSlot {
        slot: slot.clone(),
        key: key.clone(),
        gen,
    });
    let needs_measurement = state.loudness.needs_measurement(&key);
    let known = !settings.normalization || !needs_measurement;
    // chunked меряется из собственных сэмплов; при выключенной нормализации
    // измеритель только пропускает сигнал и оживает, если ее включат на ходу
    let live = if matches!(&source, PlaybackSource::Chunked(_)) {
        live_loudness(&state, &key, slot.clone())
    } else {
        None
    };
    // транспорт нового трека: у копии своя эффективная скорость
    let effective_speed = settings.effective_speed();
    let transport = Transport::new(
        effective_speed,
        settings.pitch_semitones,
        settings.linked,
    );
    state.install_transport(transport.clone());
    // тишина по краям: трек должен начинаться и кончаться на звуке
    let trim = edge_trim(&state, &source);
    if let Some(t) = trim {
        log::debug!("[trim] {track_id} head={} tail={}", t.head, t.tail);
    }
    let (playback_source, detected) = match build_playback_source(
        source.clone(),
        slot.clone(),
        state.eq.clone(),
        transport.pitch_milli.clone(),
        transport.tempo_milli.clone(),
        state.analyser.clone(),
        trim,
        live.clone(),
    ) {
        Ok(built) => built,
        Err(err) => {
            // иначе в колонках продолжает играть предыдущий трек
            stop_all(&state);
            emit_state(&state, "stopped", 0);
            return Err(err);
        }
    };

    let vol = {
        let pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        if pb.is_muted { 0.0 } else { pb.volume }
    };

    let started = Instant::now();
    install_source(&state, playback_source, vol, true)?;
    // автопереход без кроссфейда: от первого тика с пустым плеером до установленного источника
    let ended_ms = state
        .auto_end
        .lock()
        .ok()
        .and_then(|mut slot| slot.take())
        .filter(|(at, from)| *from != track_id && at.elapsed() < Duration::from_secs(30))
        .map(|(at, _)| at.elapsed().as_secs_f64() * 1000.0);
    if let Some(ms) = ended_ms.or(early_auto_ms) {
        log::info!("[auto] {track_id}: first_sound_ms={ms:.1}");
    }

    {
        let mut pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        pb.start(source.clone(), track_id, Some(slot.clone()), effective_speed);
        pb.trim = trim;
        pb.live = live.clone();
        // метаданные sc бывают пустыми: берем длительность из самого файла
        if let Some(total) = detected {
            pb.duration_ms = total.as_millis().min(u32::MAX as u128) as u32;
            pb.duration_from_file = true;
        }
    }

    // громкость не знаем: файл считаем в фоне, chunked уже меряется на ходу
    if !known && matches!(&source, PlaybackSource::File(_)) {
        let duration_ms = state.playback.lock().unwrap_or_else(|e| e.into_inner()).duration_ms;
        spawn_loudness_analysis(&state, source, key, slot, gen, duration_ms);
    }

    let real_offset_ms = started.elapsed().as_millis() as u64;
    let position_sec = 0.0;

    ensure_analyser_running(&state);
    ensure_tick_running(&state);
    emit_state(&state, "playing", real_offset_ms);

    Ok(PlaybackSync {
        position_sec,
        real_offset_ms,
        duration_ms: current_duration_ms(&state),
        duration_from_file: duration_from_file(&state),
    })
}

pub fn play_file(
    path: PathBuf,
    track_id: u64,
    play_seq: Option<u64>,
    state: &AppState,
) -> Result<PlaybackSync, String> {
    start_source(PlaybackSource::File(path), track_id, play_seq, state)
}

pub fn play_chunked(
    stream: Arc<crate::track_cache::chunked::ChunkedStream>,
    track_id: u64,
    play_seq: Option<u64>,
    state: &AppState,
) -> Result<PlaybackSync, String> {
    start_source(PlaybackSource::Chunked(stream), track_id, play_seq, state)
}

pub fn pause(state: State<AppState>) -> Result<(), String> {
    state.player.lock().unwrap_or_else(|e| e.into_inner()).pause();
    if let Some(old) = state.outgoing.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        old.pause();
    }
    state.playback.lock().unwrap_or_else(|e| e.into_inner()).pause();
    // на паузе тик не нужен: он просыпается зря и дергает локи
    stop_tick(&state);
    emit_state(&state, "paused", 0);
    Ok(())
}

pub fn resume(state: State<AppState>) -> Result<PlaybackSync, String> {
    let vol = {
        let pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        if pb.is_muted { 0.0 } else { pb.volume }
    };

    let started = Instant::now();
    {
        state.player.lock().unwrap_or_else(|e| e.into_inner()).play();
        if let Some(old) = state.outgoing.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            old.play();
        }
    }
    apply_volumes(&state, vol);

    state.playback.lock().unwrap_or_else(|e| e.into_inner()).resume();
    let real_offset_ms = started.elapsed().as_millis() as u64;
    let position_sec = output_position(&state);

    ensure_tick_running(&state);
    emit_state(&state, "playing", real_offset_ms);
    Ok(PlaybackSync {
        position_sec,
        real_offset_ms,
        duration_ms: current_duration_ms(&state),
        duration_from_file: duration_from_file(&state),
    })
}

pub fn stop(state: State<AppState>) -> Result<(), String> {
    finish_transition(&state, true);
    stop_all(&state);
    emit_state(&state, "stopped", 0);
    Ok(())
}

pub fn get_position(state: State<AppState>) -> Result<f64, String> {
    Ok(output_position(&state))
}

pub fn set_volume(volume: u32, state: State<AppState>) -> Result<(), String> {
    let effective = state.playback.lock().unwrap_or_else(|e| e.into_inner()).set_volume(volume);
    apply_volumes(&state, effective);

    if let Some(ch) = state.volume_channel.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        let _ = ch.send(volume);
    }

    Ok(())
}

pub fn mute_audio(state: State<AppState>) -> Result<(), String> {
    state.playback.lock().unwrap_or_else(|e| e.into_inner()).mute();
    apply_volumes(&state, 0.0);
    Ok(())
}

pub fn unmute_audio(state: State<AppState>) -> Result<(), String> {
    let vol = {
        let mut pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        pb.unmute();
        pb.volume
    };
    apply_volumes(&state, vol);
    Ok(())
}

pub fn set_track_duration(
    duration_ms: u32,
    track_id: Option<u64>,
    state: State<AppState>,
) -> Result<(), String> {
    let mut pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
    // опоздавший вызов от прошлого трека не должен переписать длительность нового
    if let Some(id) = track_id {
        if pb.current_track_id != id {
            return Ok(());
        }
    }
    // 0 значит неизвестно: не затираем длительность, взятую из самого файла
    if duration_ms > 0 && !pb.duration_from_file {
        pb.duration_ms = duration_ms;
    }
    Ok(())
}

// seek во время кроссфейда: уходящий трек еще играет, поэтому возвращаем его
// на место. иначе seek пересобирал бы входящий и клик в конце уходящего прыгал
// бы в конец входящего, а оттуда сразу второй переход
fn revert_transition(state: &AppState, seconds: f64) -> Option<PlaybackSync> {
    let (source, track_id, duration_ms, from_file, trim, gain, from_live, next, from_transport, from_speed) = {
        let run = state.transition.lock().unwrap_or_else(|e| e.into_inner());
        let run = run.as_ref()?;
        (
            run.from_source.clone()?,
            run.from_track_id,
            run.from_duration_ms,
            run.from_file,
            run.from_trim,
            run.from_gain.clone(),
            run.from_live.clone(),
            run.next.clone(),
            run.from_transport.clone(),
            run.from_speed,
        )
    };
    let max_sec = duration_ms as f64 / 1000.0;
    if max_sec <= 0.0 {
        return None;
    }
    let actual = Duration::from_secs_f64(seconds.clamp(0.0, max_sec));
    // громкость читаем до лока player: порядок локов playback -> player
    let (vol, was_playing) = {
        let pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        (if pb.is_muted { 0.0 } else { pb.volume }, pb.is_playing)
    };

    // уходящий забираем под локом и сразу отпускаем: дальше он уже не в слоте,
    // а порядок локов playback -> player остается соблюденным
    let old = {
        let mut outgoing = state.outgoing.lock().unwrap_or_else(|e| e.into_inner());
        let Some(old) = outgoing.take() else {
            return None;
        };
        // уходящий уже доиграл или не перематывается: пусть переход идет обычным путем
        if old.empty() || old.try_seek(actual).is_err() {
            *outgoing = Some(old);
            return None;
        }
        old
    };
    {
        let mut player = state.player.lock().unwrap_or_else(|e| e.into_inner());
        let incoming = std::mem::replace(&mut *player, old);
        player.set_volume(vol);
        if was_playing {
            player.play();
        } else {
            player.pause();
        }
        incoming.stop();
    }

    // уходящий жил на своих атомиках: откат возвращает и их, и его скорость
    state.install_transport(from_transport);
    {
        let mut pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        pb.start(
            source,
            track_id,
            gain.as_ref().map(|slot| slot.slot.clone()),
            from_speed,
        );
        pb.is_playing = was_playing;
        pb.trim = trim;
        pb.live = from_live;
        pb.duration_ms = duration_ms;
        pb.duration_from_file = from_file;
        // плеер уже стоит на цели: якоря совпадают, иначе первый тик добавит
        // к позиции еще раз target при скорости не 1
        pb.src_anchor = actual.as_secs_f64();
        pb.out_anchor = actual.as_secs_f64();
        pb.seek_skip_tick = 3;
        pb.ended_reported = false;
    }
    // слот уходящего возвращаем с прежним номером поколения: его замер,
    // начатый до перехода, должен снова применяться. замеры входящего писали
    // в другой слот и с другим поколением, их отбросит проверка
    if let Some(slot) = &gain {
        state.loudness_gen.store(slot.gen, Ordering::SeqCst);
    }
    *state.gain_slot.lock().unwrap_or_else(|e| e.into_inner()) = gain;
    state.transition.lock().unwrap_or_else(|e| e.into_inner()).take();
    state.transition_gen.fetch_add(1, Ordering::Relaxed);
    state.transition_starting.store(false, Ordering::Relaxed);
    let transition_gen = state.transition_gen.load(Ordering::Relaxed);
    // входящий снова в очереди: конец уходящего должен остаться бесшовным.
    // но если пока шел фейд, уже поставили другой следующий трек, его не затираем
    {
        let mut queued = state.queued_next.lock().unwrap_or_else(|e| e.into_inner());
        if queued.is_none() {
            *queued = Some(next);
        }
    }

    if let Some(app) = state.app_handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        let _ = app.emit(
            "track:transition-reverted",
            serde_json::json!({
                "track_id": track_id,
                "position": actual.as_secs_f64(),
                "duration_ms": duration_ms,
                "gen": transition_gen,
            }),
        );
    }

    Some(PlaybackSync {
        position_sec: actual.as_secs_f64(),
        real_offset_ms: 0,
        duration_ms: duration_ms as u64,
        duration_from_file: from_file,
    })
}

pub fn seek(seconds: f64, state: &AppState) -> Result<PlaybackSync, String> {
    if !seconds.is_finite() {
        return Err("invalid seek position".into());
    }
    // вторая перемотка ждет окончания первой: иначе два потока пересобирают
    // один источник и один из них ошибочно снимает флаг seeking у второго
    let _seek_guard = state.seek_lock.lock().unwrap_or_else(|e| e.into_inner());
    let seq_at_start = state.play_seq.load(Ordering::SeqCst);
    // переход уже начался: полоса показывает уходящий трек, его и перематываем
    if let Some(sync) = revert_transition(state, seconds) {
        return Ok(sync);
    }
    state.ensure_default_sink()?;

    // следующий трек уже стоит в очереди плеера: забираем до finish_transition,
    // чтобы после пересборки вернуть его и не оставить конец текущего без стыка
    let appended = state.appended_next.lock().unwrap_or_else(|e| e.into_inner()).take();

    // очередь следующего трека не трогаем: после seek переход должен остаться
    finish_transition(&state, false);

    // снимок только после finish_transition: переход мог успеть поставить входящий,
    // и тогда пересобирать надо его, а не уходящий источник
    let snapshot = {
        let pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        pb.source.clone().map(|source| {
            (
                source,
                pb.duration_ms as f64 / 1000.0,
                pb.gain_slot.clone(),
                pb.trim,
                pb.live.clone(),
            )
        })
    };
    let Some((mut source, max_sec, gain_slot, trim, live)) = snapshot else {
        *state.appended_next.lock().unwrap_or_else(|e| e.into_inner()) = appended;
        return Err("no track loaded cannot seek".into());
    };

    if max_sec <= 0.0 {
        *state.appended_next.lock().unwrap_or_else(|e| e.into_inner()) = appended;
        return Err("duration unknown".into());
    }

    let target = seconds.clamp(0.0, max_sec);
    // hls перематывается не по байтам: новое поколение стартует с init и целевого сегмента;
    // это нужно и для нуля, иначе из уже сдвинутого поколения нельзя вернуться в начало
    let mut hls_skip: Option<Duration> = None;
    let mut replaced_stream = None;
    if let PlaybackSource::Chunked(stream) = &source {
        match stream.fork_hls_at(target) {
            Ok(Some(seek)) => {
                replaced_stream = Some(stream.clone());
                hls_skip = Some(seek.skip);
                source = PlaybackSource::Chunked(Arc::new(seek.stream));
            }
            Ok(None) => {}
            Err(err) => {
                *state.appended_next.lock().unwrap_or_else(|e| e.into_inner()) = appended;
                return Err(format!("hls seek: {err}"));
            }
        }
    }
    // пока пересобираем источник, старый плеер может опустеть: для tick это не конец
    state.playback.lock().unwrap_or_else(|e| e.into_inner()).seeking = true;
    // при перемотке в начало новый декодер не зовет seek, поэтому прежних читателей
    // снимаем здесь; при target > 0.05 это сделает ChunkReader::seek нового читателя,
    // и если формат не поддерживает seek, старый звук останется нетронутым
    if target <= 0.05 && hls_skip.is_none() {
        if let PlaybackSource::Chunked(stream) = &source {
            stream.retire_readers();
        }
    }
    // слот усиления переиспользуем: иначе после seek нормализация слетит
    let gain_slot = gain_slot.unwrap_or_else(|| Arc::new(AtomicU32::new(1000)));
    // транспорт текущего трека: свой у копии, свой у оригинала
    let transport = state.transport();
    let (mut playback_source, _) = match build_playback_source_with_skip(
        source.clone(),
        gain_slot,
        state.eq.clone(),
        transport.pitch_milli.clone(),
        transport.tempo_milli.clone(),
        state.analyser.clone(),
        trim,
        hls_skip,
        live.clone(),
    ) {
        Ok(built) => built,
        Err(err) => {
            // плеер не пересобран: следующий трек остался в нем, возвращаем учетку
            *state.appended_next.lock().unwrap_or_else(|e| e.into_inner()) = appended;
            state.playback.lock().unwrap_or_else(|e| e.into_inner()).seeking = false;
            return Err(err);
        }
    };

    let mut actual = Duration::ZERO;
    if target > 0.05 {
        let d = Duration::from_secs_f64(target);
        if hls_skip.is_some() {
            // декодер уже пропустил смещение до target при сборке
            actual = d;
        } else {
            // тихий откат в начало хуже ошибки: фронт покажет реальную позицию
            match playback_source.try_seek(d) {
                Ok(()) => actual = d,
                Err(err) => {
                    *state.appended_next.lock().unwrap_or_else(|e| e.into_inner()) = appended;
                    state.playback.lock().unwrap_or_else(|e| e.into_inner()).seeking = false;
                    return Err(format!("seek not supported: {err}"));
                }
            }
        }
    }

    // пока ждали сеть и декодер, мог стартовать другой трек: его плеер не трогаем
    if state.play_seq.load(Ordering::SeqCst) != seq_at_start {
        return Err("seek cancelled: track changed".into());
    }

    let (vol, was_playing) = {
        let pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        (if pb.is_muted { 0.0 } else { pb.volume }, pb.is_playing)
    };

    let started = Instant::now();
    // hls-оригинал с включенным кэшем не отменяем: он остаётся фоновым загрузчиком
    // префикса в общую сессию, а новое поколение играет с целевого сегмента;
    // без кэша или для старого форка просто будим читателей и останавливаем докачку
    if let Some(old) = replaced_stream {
        if !old.fills_cache() {
            old.cancel();
        }
    }
    if let Err(err) = install_source(state, playback_source, vol, was_playing) {
        state.playback.lock().unwrap_or_else(|e| e.into_inner()).seeking = false;
        // следующий трек снят вместе со старым плеером: фронту нужно снять
        // флаг перехода, иначе он будет ждать авто-переход вечно
        if appended.is_some() {
            if let Some(app) = state.app_handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                let _ = app.emit("track:auto-advance-cancelled", serde_json::json!({}));
            }
        }
        return Err(err);
    }

    // пауза могла прийти, пока собирали источник: play/pause и громкость
    // выставляем по свежему состоянию под локом playback, потом player
    let (actual, was_playing) = {
        let mut pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        let actual = pb.seek(actual);
        // после hls-перемотки источник это уже новое поколение с целевого сегмента
        pb.source = Some(source.clone());
        pb.live = live.clone();
        let playing = pb.is_playing;
        let vol = if pb.is_muted { 0.0 } else { pb.volume };
        let player = state.player.lock().unwrap_or_else(|e| e.into_inner());
        player.set_volume(vol);
        if playing {
            player.play();
        } else {
            player.pause();
        }
        (actual, playing)
    };
    let real_offset_ms = started.elapsed().as_millis() as u64;

    // вернуть заранее добавленный следующий трек в новый плеер: иначе на конце
    // текущего будет пауза, а фронт уже считает, что стык готов
    if let Some(next) = appended {
        match build_playback_source(
            next.source.clone(),
            next.gain_slot.clone(),
            state.eq.clone(),
            next.transport.pitch_milli.clone(),
            next.transport.tempo_milli.clone(),
            state.analyser.clone(),
            next.trim,
            next.live.clone(),
        ) {
            Ok((prepared, detected)) => {
                state.player.lock().unwrap_or_else(|e| e.into_inner()).append(prepared);
                let duration_ms = detected
                    .map(|d| d.as_millis().min(u32::MAX as u128) as u32)
                    .unwrap_or(next.duration_ms);
                *state.appended_next.lock().unwrap_or_else(|e| e.into_inner()) = Some(GaplessNext {
                    track_id: next.track_id,
                    duration_ms,
                    from_file: detected.is_some(),
                    source: next.source,
                    gain_slot: next.gain_slot,
                    key: next.key,
                    live: next.live,
                    trim: next.trim,
                    transport: next.transport,
                    speed: next.speed,
                });
            }
            Err(err) => {
                log::warn!("[gapless] seek rebuild: {err}");
                if let Some(app) = state.app_handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                    let _ = app.emit("track:auto-advance-cancelled", serde_json::json!({}));
                }
            }
        }
    }

    ensure_tick_running(&state);
    if was_playing {
        emit_state(&state, "playing", real_offset_ms);
    } else {
        emit_state(&state, "paused", 0);
    }

    Ok(PlaybackSync {
        position_sec: actual.as_secs_f64(),
        real_offset_ms,
        duration_ms: current_duration_ms(&state),
        duration_from_file: duration_from_file(&state),
    })
}

pub fn set_audio_settings(settings: AudioSettings, state: State<AppState>) -> Result<(), String> {
    let settings = settings.normalized();
    let previous_transition = state.settings.lock().unwrap_or_else(|e| e.into_inner()).transition;
    let had_appended = state.appended_next.lock().unwrap_or_else(|e| e.into_inner()).is_some();
    let normalization_changed = {
        let mut current = state.settings.lock().unwrap_or_else(|e| e.into_inner());
        let changed = current.normalization != settings.normalization
            || (current.normalization_target_lufs - settings.normalization_target_lufs).abs() > 0.001;
        *current = settings.clone();
        changed
    };
    state
        .loudness_enabled
        .store(settings.normalization, Ordering::Relaxed);
    // база пользователя и компенсация копии: играет их произведение.
    // в переходе активен входящий, и его компенсация своя, а не от уходящего
    let active_ratio = {
        let run = state.transition.lock().unwrap_or_else(|e| e.into_inner());
        run.as_ref().map(|run| run.next.speed_ratio)
    };
    let effective = match active_ratio {
        Some(ratio) => (settings.speed * ratio).clamp(0.5, 2.0),
        None => settings.effective_speed(),
    };
    state.set_transport(effective, settings.pitch_semitones, settings.linked);
    let speed_changed = {
        let pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        (pb.speed - effective).abs() > 0.001
    };
    if speed_changed {
        let output = state.player.lock().unwrap_or_else(|e| e.into_inner()).get_pos().as_secs_f64();
        state.playback.lock().unwrap_or_else(|e| e.into_inner()).set_speed_at(effective, output);
    }
    if normalization_changed {
        // включали или меняли цель: подтягиваем усиление текущего трека
        refresh_gain(&state, &settings);
    }
    if settings.transition == TransitionMode::Off {
        finish_transition(&state, true);
    }
    // ушли в выкл: в плеере уже стоит следующий источник, его надо выкинуть
    if settings.transition == TransitionMode::Off
        && previous_transition == TransitionMode::Gapless
        && had_appended
    {
        let pos = output_position(&state);
        let _ = seek(pos, &state);
        return Ok(());
    }
    Ok(())
}

pub fn set_eq(settings: EqSettings, state: State<AppState>) -> Result<(), String> {
    let settings = settings.normalized();
    *state.eq.lock().unwrap_or_else(|e| e.into_inner()) = settings;
    Ok(())
}

// общий хвост постановки следующего трека: источник уже открыт потоком
fn queue_source(
    source: PlaybackSource,
    track_id: u64,
    duration_ms: u32,
    speed_ratio: Option<f32>,
    gen: u64,
    current_id: u64,
    state: &AppState,
) -> Result<bool, String> {
    let settings = state.settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if state.transition_gen.load(Ordering::Relaxed) != gen {
        return Ok(false);
    }
    {
        let pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        if pb.current_track_id != current_id {
            return Ok(false);
        }
    }
    if state.queued_next.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
        return Ok(false);
    }
    if state.appended_next.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
        return Ok(false);
    }
    if state.transition_starting.load(Ordering::SeqCst) {
        return Ok(false);
    }

    let key = loudness_key(&source, track_id);
    let measured = state.loudness.get(&key);
    let gain_db = match (settings.normalization, measured) {
        (true, Some(measured)) => measured.gain_db(
            settings.normalization_target_lufs,
            TRUE_PEAK_CEILING_DBTP,
        ),
        _ => 0.0,
    };
    let gain_slot = Arc::new(AtomicU32::new(loudness::db_to_milli(gain_db)));
    // файл можно мерить заранее в фоне; chunked начнет копить замер только
    // когда его источник реально декодируется, без второго чтения сети
    if settings.normalization
        && state.loudness.needs_measurement(&key)
        && matches!(&source, PlaybackSource::File(_))
    {
        let gen = state.loudness_gen.load(Ordering::Relaxed);
        spawn_loudness_analysis(
            state,
            source.clone(),
            key.clone(),
            gain_slot.clone(),
            gen,
            duration_ms,
        );
    }
    let queued = QueuedTrack {
        track_id,
        duration_ms,
        source,
        gain_db,
        gain_slot,
        key,
        live: None,
        // компенсация скорости копии: у следующего трека она своя
        speed_ratio: speed_ratio.unwrap_or(1.0).clamp(0.5, 2.0),
    };

    // пока качали, переход откатили seek-ом и очередь занял прежний следующий:
    // чужой трек поверх него ставить нельзя
    if state.transition_gen.load(Ordering::Relaxed) != gen {
        return Ok(false);
    }
    *state.queued_next.lock().unwrap_or_else(|e| e.into_inner()) = Some(queued);
    Ok(true)
}

// следующий трек уже лежит в кэше: ставим файл, не открывая сетевой поток
pub fn queue_next_file(
    path: PathBuf,
    track_id: u64,
    duration_ms: u32,
    speed_ratio: Option<f32>,
    gen: u64,
    current_id: u64,
    state: &AppState,
) -> Result<bool, String> {
    queue_source(
        PlaybackSource::File(path),
        track_id,
        duration_ms,
        speed_ratio,
        gen,
        current_id,
        state,
    )
}

// следующий трек тоже может быть чанковым: не качаем его целиком заранее
pub fn queue_next_chunked(
    stream: Arc<crate::track_cache::chunked::ChunkedStream>,
    track_id: u64,
    duration_ms: u32,
    speed_ratio: Option<f32>,
    gen: u64,
    current_id: u64,
    state: &AppState,
) -> Result<bool, String> {
    queue_source(
        PlaybackSource::Chunked(stream),
        track_id,
        duration_ms,
        speed_ratio,
        gen,
        current_id,
        state,
    )
}


#[cfg(test)]
mod transition_tests {
    use super::*;

    #[test]
    fn near_end_compares_seconds() {
        assert!(near_end(70_610, 66.0));
        assert!(!near_end(70_610, 0.0));
        assert!(!near_end(0, 0.0));
    }

    #[test]
    fn crossfade_is_equal_power() {
        for step in 0..=20 {
            let (out, incoming) = transition_gains(step as f32 / 20.0);
            assert!((out * out + incoming * incoming - 1.0).abs() < 1e-5);
        }
    }

    #[test]
    fn crossfade_starts_on_outgoing_and_ends_on_incoming() {
        let (out, incoming) = transition_gains(0.0);
        assert!((out - 1.0).abs() < 1e-6);
        assert!(incoming.abs() < 1e-6);
        let (out, incoming) = transition_gains(1.0);
        assert!(out.abs() < 1e-6);
        assert!((incoming - 1.0).abs() < 1e-6);
    }

    // весь путь сборки источника на реальных файлах: в стыке не должно быть тишины
    // запуск вручную: AETHER_SEAM_A=путь AETHER_SEAM_B=путь
    #[test]
    fn seam_has_no_silence() {
        use crate::audio::analyser::AnalyserBuffer;
        use crate::audio::dsp::EqSettings;
        use crate::audio::trim;
        use std::sync::atomic::AtomicU32;
        use std::sync::{Arc, Mutex};

        let (Ok(a), Ok(b)) = (
            std::env::var("AETHER_SEAM_A"),
            std::env::var("AETHER_SEAM_B"),
        ) else {
            return;
        };
        let source_a = PlaybackSource::File(a.into());
        let source_b = PlaybackSource::File(b.into());
        let trim_a = trim::scan(&source_a, 0, trim::silence_threshold(3));
        let trim_b = trim::scan(&source_b, 0, trim::silence_threshold(3));
        assert!(trim_a.is_some(), "скан головы и хвоста A");
        assert!(trim_b.is_some(), "скан головы и хвоста B");

        let build = |source: PlaybackSource, trim| {
            build_playback_source(
                source,
                Arc::new(AtomicU32::new(1000)),
                Arc::new(Mutex::new(EqSettings::default())),
                Arc::new(AtomicU32::new(1000)),
                Arc::new(AtomicU32::new(1000)),
                AnalyserBuffer::new(),
                trim,
                None,
            )
            .expect("build source")
        };

        // стык ровно на границе первого источника
        let mut probe = build(source_a.clone(), trim_a).0;
        let mut len_a = 0u64;
        while probe.next().is_some() {
            len_a += 1;
        }
        assert!(len_a > 0);

        let (first, _) = build(source_a, trim_a);
        let (second, _) = build(source_b, trim_b);
        let (player, mut out) = rodio::Player::new();
        player.append(first);
        player.append(second);

        let want = (len_a + 88_200) as usize;
        let mut samples: Vec<f32> = Vec::with_capacity(want);
        while samples.len() < want {
            match out.next() {
                Some(sample) => samples.push(sample),
                None => break,
            }
        }
        assert!(samples.len() as u64 > len_a, "очередь оборвалась до стыка");

        let from = (len_a as usize).saturating_sub(88_200);
        let to = (len_a as usize + 88_200).min(samples.len());
        let mut run = 0usize;
        let mut best = 0usize;
        for sample in &samples[from..to] {
            if sample.abs() < 1e-4 {
                run += 1;
                best = best.max(run);
            } else {
                run = 0;
            }
        }
        // 88 200 сэмплов это секунда
        let ms = best as f64 / 88.2;
        log::info!("[seam] тишина в стыке {ms:.1} мс");
        assert!(ms < 15.0, "в стыке {ms:.1} мс тишины");
    }

    // промежуточный gating теперь в blocking-задаче: тест ждёт результат, а не гонку с ним
    fn wait_partial_loudness(store: &LoudnessStore, key: &str) -> Loudness {
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if let Some(measured) = store.get(key) {
                return measured;
            }
            assert!(Instant::now() < deadline, "промежуточный замер не пришел");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn tap_fixture(enabled: bool) -> (Vec<f32>, Arc<LoudnessStore>, Arc<AtomicU32>) {
        let sample_rate = 48_000u32;
        let frames = sample_rate as usize / 2;
        let amplitude = 10f32.powf(-23.0 / 20.0);
        let mut samples = Vec::with_capacity(frames * 2);
        for frame in 0..frames {
            let phase = 2.0 * std::f32::consts::PI * 997.0 * frame as f32 / sample_rate as f32;
            let value = amplitude * phase.sin();
            samples.push(value);
            samples.push(value);
        }
        let store = Arc::new(LoudnessStore::new());
        let mut settings = AudioSettings::default();
        settings.normalization = true;
        let slot = Arc::new(AtomicU32::new(1000));
        let live = Arc::new(LiveLoudness::new(
            "tap:1".into(),
            slot.clone(),
            store.clone(),
            Arc::new(Mutex::new(settings)),
            Arc::new(AtomicBool::new(enabled)),
        ));
        let inner = rodio::buffer::SamplesBuffer::new(
            std::num::NonZero::new(2).expect("channels"),
            std::num::NonZero::new(sample_rate).expect("rate"),
            samples.clone(),
        );
        let forwarded: Vec<f32> = LoudnessTap::new(inner, live).collect();
        (forwarded, store, slot)
    }

    #[test]
    fn loudness_tap_forwards_raw_samples_and_publishes_on_end() {
        let (forwarded, store, slot) = tap_fixture(true);
        assert_eq!(forwarded.len(), 48_000);
        let measured = store.get("tap:1").expect("final measurement");
        assert!((measured.lufs + 23.0).abs() < 0.2, "lufs={}", measured.lufs);
        assert!(measured.true_peak_dbtp < -22.0, "peak={}", measured.true_peak_dbtp);
        assert!(!store.needs_measurement("tap:1"));
        let expected = loudness::db_to_milli(measured.gain_db(
            loudness::DEFAULT_TARGET_LUFS,
            TRUE_PEAK_CEILING_DBTP,
        ));
        assert_eq!(slot.load(Ordering::Relaxed), expected);
    }

    #[test]
    fn loudness_tap_does_no_measurement_when_disabled() {
        let (forwarded, store, slot) = tap_fixture(false);
        assert_eq!(forwarded.len(), 48_000);
        assert!(store.get("tap:1").is_none());
        assert!(store.needs_measurement("tap:1"));
        assert_eq!(slot.load(Ordering::Relaxed), 1000);
    }

    // пересборка источника после hls seek: новый tap продолжает тот же измеритель
    #[test]
    fn live_loudness_keeps_progress_across_source_rebuild() {
        let sample_rate = 48_000u32;
        let frames = sample_rate as usize;
        let amplitude = 10f32.powf(-20.0 / 20.0);
        let mut samples = Vec::with_capacity(frames * 2);
        for frame in 0..frames {
            let phase = 2.0 * std::f32::consts::PI * 997.0 * frame as f32 / sample_rate as f32;
            let value = amplitude * phase.sin();
            samples.push(value);
            samples.push(value);
        }
        let store = Arc::new(LoudnessStore::new());
        let settings = Arc::new(Mutex::new(AudioSettings::default()));
        let enabled = Arc::new(AtomicBool::new(true));
        let slot = Arc::new(AtomicU32::new(1000));
        let live = Arc::new(LiveLoudness::new(
            "hls:7:0".into(),
            slot.clone(),
            store.clone(),
            settings,
            enabled,
        ));
        let make = |data: Vec<f32>| {
            rodio::buffer::SamplesBuffer::new(
                std::num::NonZero::new(2).expect("channels"),
                std::num::NonZero::new(sample_rate).expect("rate"),
                data,
            )
        };
        let half = samples.len() / 2;
        let mut first = LoudnessTap::new(make(samples[..half].to_vec()), live.clone());
        let first_out: Vec<f32> = first.by_ref().take(half).collect();
        assert_eq!(first_out.len(), half);
        drop(first);
        let partial = wait_partial_loudness(&store, "hls:7:0");
        assert!(partial.lufs.is_finite());
        assert!(store.needs_measurement("hls:7:0"));
        let second = LoudnessTap::new(make(samples[half..].to_vec()), live);
        let second_out: Vec<f32> = second.collect();
        assert_eq!(first_out.len() + second_out.len(), samples.len());
        let measured = store.get("hls:7:0").expect("final");
        let reference =
            loudness::analyze(samples.into_iter(), 2, sample_rate).expect("reference");
        assert!((measured.lufs - reference.lufs).abs() < 1e-4);
        assert!((measured.true_peak_dbtp - reference.true_peak_dbtp).abs() < 1e-4);
        assert!(!store.needs_measurement("hls:7:0"));
    }
}
