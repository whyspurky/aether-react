use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cpal::traits::{DeviceTrait, HostTrait};
use tauri::async_runtime::JoinHandle;

use crate::audio::analyser::AnalyserBuffer;
use crate::audio::dsp::EqSettings;
use crate::audio::loudness::LoudnessMode;
use crate::audio::loudness_store::LoudnessStore;

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputDeviceInfo {
    pub id: String,
    pub name: String,
    pub detail: String,
    pub is_default: bool,
}

#[derive(Clone)]
pub enum PlaybackSource {
    File(PathBuf),
    // файл еще качается: декодер читает его по мере поступления
    Chunked(Arc<crate::track_cache::chunked::ChunkedStream>),
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransitionMode {
    Off,
    Gapless,
    Crossfade,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioSettings {
    pub normalization: bool,
    // цель нормализации по интегрированной громкости, LUFS
    #[serde(default = "default_target_lufs")]
    pub normalization_target_lufs: f32,
    // точный замер по всему треку или быстрый по окнам
    #[serde(default)]
    pub normalization_mode: LoudnessMode,
    pub speed: f32,
    // множитель копии-варианта: speed это база пользователя, играет speed * speed_ratio
    #[serde(default = "default_speed_ratio")]
    pub speed_ratio: f32,
    #[serde(default)]
    pub pitch_semitones: f32,
    #[serde(default = "default_linked")]
    pub linked: bool,
    pub transition: TransitionMode,
    pub crossfade_secs: f32,
    // сила бесшовности 1..5: насколько смело режется тишина по краям трека
    #[serde(default = "default_gapless_strength")]
    pub gapless_strength: u8,
}

fn default_gapless_strength() -> u8 {
    3
}

fn default_speed_ratio() -> f32 {
    1.0
}

fn default_linked() -> bool {
    true
}

fn default_target_lufs() -> f32 {
    crate::audio::loudness::DEFAULT_TARGET_LUFS
}

impl Default for AudioSettings {
    fn default() -> Self {
        Self {
            normalization: false,
            normalization_target_lufs: crate::audio::loudness::DEFAULT_TARGET_LUFS,
            normalization_mode: LoudnessMode::default(),
            speed: 1.0,
            speed_ratio: default_speed_ratio(),
            pitch_semitones: 0.0,
            linked: true,
            transition: TransitionMode::Off,
            crossfade_secs: 4.0,
            gapless_strength: default_gapless_strength(),
        }
    }
}

impl AudioSettings {
    pub fn normalized(mut self) -> Self {
        self.speed = self.speed.clamp(0.5, 2.0);
        self.speed_ratio = self.speed_ratio.clamp(0.5, 2.0);
        self.pitch_semitones = self.pitch_semitones.clamp(-12.0, 12.0);
        self.crossfade_secs = self.crossfade_secs.clamp(0.0, 12.0);
        self.gapless_strength = self.gapless_strength.clamp(1, 5);
        self.normalization_target_lufs = self.normalization_target_lufs.clamp(
            crate::audio::loudness::MIN_TARGET_LUFS,
            crate::audio::loudness::MAX_TARGET_LUFS,
        );
        self
    }

    // что реально играет: база пользователя, умноженная на компенсацию копии
    pub fn effective_speed(&self) -> f32 {
        (self.speed * self.speed_ratio).clamp(0.5, 2.0)
    }
}

#[derive(Clone)]
pub struct QueuedTrack {
    pub track_id: u64,
    pub duration_ms: u32,
    pub source: PlaybackSource,
    // усиление нормализации в дБ
    pub gain_db: f32,
    // слот, который обновляет фоновый замер; переходит в playback при старте
    pub gain_slot: Arc<AtomicU32>,
    // ключ замера громкости: на стыке переезжает в GainSlot
    pub key: String,
    // живой замер уже декодируемого chunked-потока
    pub live: Option<Arc<crate::audio::engine::LiveLoudness>>,
    // компенсация скорости копии-варианта: у входящего трека она своя
    pub speed_ratio: f32,
}

// следующий трек уже добавлен в очередь плеера и ждет перехода на него
#[derive(Clone)]
pub struct GaplessNext {
    pub track_id: u64,
    pub duration_ms: u32,
    pub from_file: bool,
    pub source: PlaybackSource,
    pub gain_slot: Arc<AtomicU32>,
    pub key: String,
    // тот же живой замер переезжает на стыке вместе со слотом усиления
    pub live: Option<Arc<crate::audio::engine::LiveLoudness>>,
    // тишина по краям, чтобы стык был без паузы
    pub trim: Option<crate::audio::trim::EdgeTrim>,
    // свой транспорт: у копии может быть другая скорость, чем у текущего трека
    pub transport: Transport,
    pub speed: f32,
}

// текущий слот усиления: его меняет фоновый замер, когда досчитает громкость
#[derive(Clone)]
pub struct GainSlot {
    pub slot: Arc<AtomicU32>,
    pub key: String,
    pub gen: u64,
}

// замеры в полете: ключ трека и слоты, которые ждут результат
// нужен, чтобы один файл не декодировался дважды одновременно
pub type LoudnessWaiters = Arc<Mutex<HashMap<String, Vec<(Arc<AtomicU32>, u64)>>>>;

pub struct TransitionRun {
    pub length: f32,
    pub elapsed: f32,
    pub in_gain: f32,
    pub out_gain: f32,
    // уходящий трек целиком: seek во время перехода возвращает его на место,
    // иначе пересобирался бы входящий и прыгал по своей длине
    pub from_source: Option<PlaybackSource>,
    pub from_track_id: u64,
    pub from_duration_ms: u32,
    pub from_file: bool,
    pub from_trim: Option<crate::audio::trim::EdgeTrim>,
    pub from_gain: Option<GainSlot>,
    // возврат с кроссфейда продолжает замер уходящего трека
    pub from_live: Option<Arc<crate::audio::engine::LiveLoudness>>,
    // транспорт уходящего: откат возвращает его вместе с темпом
    pub from_transport: Transport,
    pub from_speed: f32,
    // входящий трек перехода: откат возвращает его в очередь, иначе у уходящего
    // не остается следующего и конец трека станет обрывом
    pub next: QueuedTrack,
}

pub struct Playback {
    pub is_playing: bool,
    pub is_muted: bool,
    pub volume: f32,
    pub volume_ui: u32,
    pub duration_ms: u32,
    // длительность взята из декодера, метаданные sc ее не затирают
    pub duration_from_file: bool,
    // отрезанная тишина по краям: seek пересобирает источник с ней же
    pub trim: Option<crate::audio::trim::EdgeTrim>,
    pub source: Option<PlaybackSource>,
    // пропуск tick'ов после seek (3 = 300ms), чтобы rodio успел перемотать
    pub seek_skip_tick: u32,
    pub current_track_id: u64,
    // усиление нормализации живет в слоте, чтобы менять его во время игры
    pub gain_slot: Option<Arc<AtomicU32>>,
    // накопленный замер воспроизводимого chunked-трека, seek его переиспользует
    pub live: Option<Arc<crate::audio::engine::LiveLoudness>>,
    pub speed: f32,
    // источник и выход в секундах: source = src_anchor + (output - out_anchor) * speed
    pub src_anchor: f64,
    pub out_anchor: f64,
    // конец трека уже отправлен на фронт, второй раз не шлем
    pub ended_reported: bool,
    // источник пересобирается после seek: старый плеер мог опустеть, но это не конец
    pub seeking: bool,
}

impl Playback {
    pub fn new() -> Self {
        Self {
            is_playing: false,
            is_muted: false,
            volume: 0.8,
            volume_ui: 80,
            duration_ms: 0,
            duration_from_file: false,
            trim: None,
            source: None,
            seek_skip_tick: 0,
            current_track_id: 0,
            gain_slot: None,
            live: None,
            speed: 1.0,
            src_anchor: 0.0,
            out_anchor: 0.0,
            ended_reported: false,
            seeking: false,
        }
    }

    pub fn position_at(&self, output_secs: f64) -> Duration {
        let pos = self.src_anchor + (output_secs - self.out_anchor) * self.speed as f64;
        let pos = pos.max(0.0);
        let max = self.duration_ms as f64 / 1000.0;
        let seconds = if max > 0.0 { pos.min(max) } else { pos };
        Duration::from_secs_f64(seconds)
    }

    pub fn start(
        &mut self,
        source: PlaybackSource,
        track_id: u64,
        gain_slot: Option<Arc<AtomicU32>>,
        speed: f32,
    ) {
        self.source = Some(source);
        self.current_track_id = track_id;
        self.is_playing = true;
        self.duration_ms = 0;
        self.duration_from_file = false;
        self.trim = None;
        self.gain_slot = gain_slot;
        self.live = None;
        self.speed = speed.clamp(0.5, 2.0);
        self.src_anchor = 0.0;
        self.out_anchor = 0.0;
        self.ended_reported = false;
        self.seek_skip_tick = 0;
        self.seeking = false;
    }

    pub fn set_speed_at(&mut self, speed: f32, output_secs: f64) {
        let speed = speed.clamp(0.5, 2.0);
        self.src_anchor = self.position_at(output_secs).as_secs_f64();
        self.out_anchor = output_secs;
        self.speed = speed;
    }

    pub fn pause(&mut self) {
        self.is_playing = false;
    }

    pub fn resume(&mut self) {
        self.is_playing = true;
        // ручной play снимает mute: иначе после сбоя на старте звук останется выключен
        self.is_muted = false;
        self.ended_reported = false;
    }

    pub fn seek(&mut self, target: Duration) -> Duration {
        let max = Duration::from_millis(self.duration_ms as u64);
        let actual = if max.is_zero() { target } else { target.min(max) };

        self.src_anchor = actual.as_secs_f64();
        self.out_anchor = 0.0;
        self.seek_skip_tick = 3;
        self.ended_reported = false;
        self.seeking = false;
        actual
    }

    pub fn stop(&mut self) {
        self.source = None;
        self.is_playing = false;
        self.duration_ms = 0;
        self.duration_from_file = false;
        self.trim = None;
        self.live = None;
        self.src_anchor = 0.0;
        self.out_anchor = 0.0;
        self.ended_reported = false;
        self.seeking = false;
    }

    pub fn set_volume(&mut self, v: u32) -> f32 {
        let clamped = (v as f32 / 100.0).clamp(0.0, 1.0);
        self.volume = clamped;
        self.volume_ui = v;
        if self.is_muted { 0.0 } else { clamped }
    }

    pub fn mute(&mut self) {
        self.is_muted = true;
    }

    pub fn unmute(&mut self) {
        self.is_muted = false;
    }
}

#[derive(Clone)]
pub struct AppState {
    pub player: Arc<Mutex<rodio::Player>>,
    pub playback: Arc<Mutex<Playback>>,
    // underscore: важно держать sink живым, иначе звук отваливается
    pub _sink_handle: Arc<Mutex<Option<rodio::MixerDeviceSink>>>,
    // устройство открывается в фоне или перед первым воспроизведением, не в setup
    pub sink_init: Arc<Mutex<()>>,
    // режим системного вывода: переключение по умолчанию не трогает явный выбор
    pub follow_default: Arc<AtomicBool>,
    // устройство, на котором открыт текущий default sink
    pub default_device_id: Arc<Mutex<Option<String>>>,
    // смена устройства и ручной выбор не должны перемешиваться
    pub output_lock: Arc<Mutex<()>>,
    pub app_handle: Arc<Mutex<Option<tauri::AppHandle>>>,
    pub tick_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    pub volume_channel: Arc<Mutex<Option<tauri::ipc::Channel<u32>>>>,
    pub settings: Arc<Mutex<AudioSettings>>,
    pub eq: Arc<Mutex<EqSettings>>,
    // замеры громкости по трекам, переживают рестарт
    pub loudness: Arc<LoudnessStore>,
    // слот усиления текущего трека и номер запуска, чтобы фоновый замер не попал в чужой трек
    pub gain_slot: Arc<Mutex<Option<GainSlot>>>,
    pub loudness_gen: Arc<AtomicU64>,
    pub loudness_inflight: LoudnessWaiters,
    // выключатель живого замера: при выключенной нормализации сэмплы идут мимо него
    pub loudness_enabled: Arc<AtomicBool>,
    pub queued_next: Arc<Mutex<Option<QueuedTrack>>>,
    pub appended_next: Arc<Mutex<Option<GaplessNext>>>,
    pub transition: Arc<Mutex<Option<TransitionRun>>>,
    pub outgoing: Arc<Mutex<Option<rodio::Player>>>,
    pub transition_gen: Arc<AtomicU64>,
    // транспорт активного плеера: при переходе входящему ставится свой, уходящий
    // остается на своих атомиках и не меняет темп посреди фейда
    pub transport: Arc<Mutex<Transport>>,
    pub analyser: Arc<AnalyserBuffer>,
    pub analyser_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    // частота position-tick, настраивается из вкладки производительности
    pub position_tick_ms: Arc<AtomicU64>,
    // последний запрос play с фронта: старые не должны стартовать
    pub play_seq: Arc<AtomicU64>,
    // переход уже занял очередь и собирает источник
    pub transition_starting: Arc<AtomicBool>,
    // перемотки выполняются по одной: вторая во время первой не должна
    // пересобирать тот же поток и оставлять плеер в чужом состоянии
    pub seek_lock: Arc<Mutex<()>>,
    // конец текущего трека и его id: следующий старт даёт first_sound_ms автоперехода
    pub auto_end: Arc<Mutex<Option<(std::time::Instant, u64)>>>,
}

fn default_output_tag() -> Option<String> {
    let host = cpal::default_host();
    let device = host.default_output_device()?;
    if let Ok(id) = device.id() {
        return Some(id.to_string());
    }
    device
        .description()
        .ok()
        .map(|d| format!("{}|{}", d.name(), d.driver().unwrap_or("")))
}

fn device_label(
    device: &cpal::Device,
    index: usize,
    default_id: &Option<cpal::DeviceId>,
    seen: &mut HashMap<String, usize>,
) -> OutputDeviceInfo {
    let desc = device.description().ok();
    let raw_name = desc
        .as_ref()
        .map(|d| d.name().to_string())
        .unwrap_or_else(|| format!("Устройство {}", index + 1));
    let driver = desc
        .as_ref()
        .and_then(|d| d.driver())
        .unwrap_or("")
        .to_string();

    let base = if raw_name.contains('(') || driver.is_empty() {
        raw_name
    } else {
        format!("{raw_name} ({driver})")
    };
    let count = seen.entry(base.clone()).or_insert(0);
    *count += 1;
    let name = if *count > 1 {
        format!("{base} #{}", *count)
    } else {
        base
    };
    let detail = "Устройство вывода".to_string();

    OutputDeviceInfo {
        id: format!("{index}|{name}"),
        name,
        detail,
        is_default: device.id().ok() == *default_id,
    }
}

fn collect_devices() -> Result<Vec<(cpal::Device, OutputDeviceInfo)>, String> {
    let host = cpal::default_host();
    let default_id = host
        .default_output_device()
        .and_then(|device| device.id().ok());
    let devices = host
        .output_devices()
        .map_err(|e| format!("output devices: {e}"))?;
    let mut seen = HashMap::new();
    Ok(devices
        .enumerate()
        .map(|(index, device)| {
            let info = device_label(&device, index, &default_id, &mut seen);
            (device, info)
        })
        .collect())
}

pub fn output_devices() -> Result<Vec<OutputDeviceInfo>, String> {
    Ok(collect_devices()?
        .into_iter()
        .map(|(_, info)| info)
        .collect())
}

fn transport_ratios(speed: f32, pitch_semitones: f32, linked: bool) -> (f32, f32) {
    let speed = speed.clamp(0.5, 2.0);
    let pitch = if linked {
        speed
    } else {
        2f32.powf(pitch_semitones.clamp(-12.0, 12.0) / 12.0)
    };
    let tempo = if linked { 1.0 } else { speed / pitch };
    (pitch, tempo)
}

// транспорт одного источника: у копии-варианта своя эффективная скорость, и в
// кроссфейде входящий не должен ехать в темпе уходящего
#[derive(Clone)]
pub struct Transport {
    pub speed_milli: Arc<AtomicU32>,
    pub pitch_milli: Arc<AtomicU32>,
    pub tempo_milli: Arc<AtomicU32>,
}

impl Transport {
    pub fn new(speed: f32, pitch_semitones: f32, linked: bool) -> Self {
        let (pitch, tempo) = transport_ratios(speed, pitch_semitones, linked);
        Self {
            speed_milli: Arc::new(AtomicU32::new(milli(speed))),
            pitch_milli: Arc::new(AtomicU32::new(milli(pitch))),
            tempo_milli: Arc::new(AtomicU32::new(milli(tempo))),
        }
    }

    pub fn apply(&self, speed: f32, pitch_semitones: f32, linked: bool) {
        let (pitch, tempo) = transport_ratios(speed, pitch_semitones, linked);
        self.speed_milli.store(milli(speed), Ordering::Relaxed);
        self.pitch_milli.store(milli(pitch), Ordering::Relaxed);
        self.tempo_milli.store(milli(tempo), Ordering::Relaxed);
    }
}

fn milli(value: f32) -> u32 {
    (value.clamp(0.25, 4.0) * 1000.0).round() as u32
}

impl AppState {
    pub fn transport(&self) -> Transport {
        self.transport.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn install_transport(&self, transport: Transport) {
        *self.transport.lock().unwrap_or_else(|e| e.into_inner()) = transport;
    }

    pub fn set_transport(&self, speed: f32, pitch_semitones: f32, linked: bool) {
        self.transport
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .apply(speed, pitch_semitones, linked);
    }

    pub fn set_output_device(&self, id: Option<&str>) -> Result<String, String> {
        let _output = self.output_lock.lock().unwrap_or_else(|e| e.into_inner());
        let _init = self.sink_init.lock().unwrap_or_else(|e| e.into_inner());
        let wanted = id.unwrap_or("").trim();
        let default_mode = wanted.is_empty() || wanted == "default";
        let default_tag = if default_mode { default_output_tag() } else { None };
        let (mut sink, label) = if default_mode {
            let sink = rodio::DeviceSinkBuilder::open_default_sink()
                .map_err(|e| format!("default output: {e}"))?;
            (sink, "default".to_string())
        } else {
            let devices = collect_devices()?;
            let chosen = devices
                .iter()
                .find(|(_, info)| info.id == wanted)
                .or_else(|| {
                    let wanted_label = wanted
                        .split_once('|')
                        .map(|(_, label)| label)
                        .unwrap_or(wanted);
                    devices.iter().find(|(_, info)| {
                        info.name == wanted_label
                            || info.id.ends_with(&format!("|{wanted_label}"))
                    })
                })
                .ok_or_else(|| format!("устройство вывода не найдено: {wanted}"))?;

            let label = chosen.1.name.clone();
            let sink = rodio::DeviceSinkBuilder::from_device(chosen.0.clone())
                .map_err(|e| format!("device config: {e}"))?
                .open_stream()
                .map_err(|e| format!("device open: {e}"))?;
            (sink, label)
        };

        // смену устройства мы делаем сами: печать rodio на drop это шум в консоли
        sink.log_on_drop(false);
        self.follow_default.store(default_mode, Ordering::SeqCst);
        *self.default_device_id.lock().unwrap_or_else(|e| e.into_inner()) =
            if default_mode { default_tag } else { None };
        let player = rodio::Player::connect_new(sink.mixer());
        let mut playback = self.playback.lock().unwrap_or_else(|e| e.into_inner());
        let mut sink_guard = self._sink_handle.lock().unwrap_or_else(|e| e.into_inner());
        let mut player_guard = self.player.lock().unwrap_or_else(|e| e.into_inner());
        player_guard.stop();
        *player_guard = player;
        *sink_guard = Some(sink);
        player_guard.set_speed(1.0);
        drop(player_guard);
        drop(sink_guard);
        self.queued_next.lock().unwrap_or_else(|e| e.into_inner()).take();
        self.transition.lock().unwrap_or_else(|e| e.into_inner()).take();
        self.transition_starting.store(false, Ordering::Relaxed);
        if let Some(old) = self.outgoing.lock().unwrap_or_else(|e| e.into_inner()).take() {
            old.stop();
        }
        self.transition_gen.fetch_add(1, Ordering::Relaxed);
        playback.stop();
        drop(playback);
        if let Some(app) = self.app_handle.lock().unwrap_or_else(|e| e.into_inner()).as_ref().cloned() {
            let _ = tauri::Emitter::emit(
                &app,
                "playback:state",
                serde_json::json!({ "state": "stopped", "position": 0.0 }),
            );
        }
        Ok(label)
    }

    // открытие аудиоустройства может ждать драйвер, поэтому делаем это вне setup
    pub fn ensure_default_sink(&self) -> Result<(), String> {
        let _init = self.sink_init.lock().unwrap_or_else(|e| e.into_inner());
        if self
            ._sink_handle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
        {
            return Ok(());
        }
        let tag = default_output_tag();
        let mut sink = rodio::DeviceSinkBuilder::open_default_sink()
            .map_err(|e| format!("failed to open default audio sink: {e}"))?;
        // смену устройства мы делаем сами: печать rodio на drop это шум в консоли
        sink.log_on_drop(false);
        *self.default_device_id.lock().unwrap_or_else(|e| e.into_inner()) = tag;
        let player = rodio::Player::connect_new(sink.mixer());
        let _playback = self.playback.lock().unwrap_or_else(|e| e.into_inner());
        let mut sink_guard = self._sink_handle.lock().unwrap_or_else(|e| e.into_inner());
        let mut player_guard = self.player.lock().unwrap_or_else(|e| e.into_inner());
        *sink_guard = Some(sink);
        *player_guard = player;
        Ok(())
    }

    // системное устройство по умолчанию сменилось: переоткрываем default sink
    // и возвращаем трек на ту же позицию, пауза и mute остаются как были
    pub fn refresh_default_output(&self) -> Result<(), String> {
        if !self.follow_default.load(Ordering::SeqCst) {
            return Ok(());
        }
        let Some(current) = default_output_tag() else {
            return Ok(());
        };
        {
            let stored = self.default_device_id.lock().unwrap_or_else(|e| e.into_inner());
            if stored.as_deref() == Some(current.as_str()) {
                return Ok(());
            }
        }
        let _output = self.output_lock.lock().unwrap_or_else(|e| e.into_inner());
        if !self.follow_default.load(Ordering::SeqCst) {
            return Ok(());
        }
        let Some(current) = default_output_tag() else {
            return Ok(());
        };
        {
            let stored = self.default_device_id.lock().unwrap_or_else(|e| e.into_inner());
            if stored.as_deref() == Some(current.as_str()) {
                return Ok(());
            }
        }
        let (has_source, duration_ms, track_id) = {
            let pb = self.playback.lock().unwrap_or_else(|e| e.into_inner());
            (pb.source.is_some(), pb.duration_ms, pb.current_track_id)
        };
        // без длительности нечем перемотать новый плеер: старый источник еще жив,
        // повторим на следующем опросе, когда длительность придет с фронта
        if has_source && duration_ms == 0 {
            return Ok(());
        }
        let position = if has_source {
            crate::audio::output_position(self)
        } else {
            0.0
        };
        if has_source && !position.is_finite() {
            return Ok(());
        }
        // старый переход и подготовленный стык привязаны к прежнему устройству
        crate::audio::engine::clear_queued_next(self);
        let tag = default_output_tag();
        let _init = self.sink_init.lock().unwrap_or_else(|e| e.into_inner());
        let mut sink = rodio::DeviceSinkBuilder::open_default_sink()
            .map_err(|e| format!("default output: {e}"))?;
        sink.log_on_drop(false);
        let player = rodio::Player::connect_new(sink.mixer());
        let mut playback = self.playback.lock().unwrap_or_else(|e| e.into_inner());
        if has_source {
            // тик не должен принять пустой новый плеер за позицию 0
            playback.seeking = true;
        }
        let mut sink_guard = self._sink_handle.lock().unwrap_or_else(|e| e.into_inner());
        let mut player_guard = self.player.lock().unwrap_or_else(|e| e.into_inner());
        player_guard.stop();
        *player_guard = player;
        *sink_guard = Some(sink);
        *self.default_device_id.lock().unwrap_or_else(|e| e.into_inner()) = tag;
        drop(player_guard);
        drop(sink_guard);
        drop(playback);
        drop(_init);
        if !has_source {
            return Ok(());
        }
        let result = crate::audio::engine::seek(position, self);
        if result.is_err() {
            let mut pb = self.playback.lock().unwrap_or_else(|e| e.into_inner());
            if pb.current_track_id == track_id {
                pb.seeking = false;
            }
        }
        result.map(|_| ())
    }

    pub fn new() -> Result<Self, String> {
        // до фонового открытия sink плеер-заглушка, звук появится после ensure
        let (player, _detached) = rodio::Player::new();
        let state = Self {
            _sink_handle: Arc::new(Mutex::new(None)),
            sink_init: Arc::new(Mutex::new(())),
            follow_default: Arc::new(AtomicBool::new(true)),
            default_device_id: Arc::new(Mutex::new(None)),
            output_lock: Arc::new(Mutex::new(())),
            player: Arc::new(Mutex::new(player)),
            playback: Arc::new(Mutex::new(Playback::new())),
            app_handle: Arc::new(Mutex::new(None)),
            tick_task: Arc::new(Mutex::new(None)),
            volume_channel: Arc::new(Mutex::new(None)),
            settings: Arc::new(Mutex::new(AudioSettings::default())),
            eq: Arc::new(Mutex::new(EqSettings::default())),
            loudness: Arc::new(LoudnessStore::new()),
            gain_slot: Arc::new(Mutex::new(None)),
            loudness_gen: Arc::new(AtomicU64::new(0)),
            loudness_inflight: Arc::new(Mutex::new(HashMap::new())),
            loudness_enabled: Arc::new(AtomicBool::new(false)),
            queued_next: Arc::new(Mutex::new(None)),
            appended_next: Arc::new(Mutex::new(None)),
            transition: Arc::new(Mutex::new(None)),
            outgoing: Arc::new(Mutex::new(None)),
            transition_gen: Arc::new(AtomicU64::new(0)),
            transport: Arc::new(Mutex::new(Transport::new(1.0, 0.0, true))),
            analyser: AnalyserBuffer::new(),
            analyser_task: Arc::new(Mutex::new(None)),
            position_tick_ms: Arc::new(AtomicU64::new(100)),
            play_seq: Arc::new(AtomicU64::new(0)),
            transition_starting: Arc::new(AtomicBool::new(false)),
            seek_lock: Arc::new(Mutex::new(())),
            auto_end: Arc::new(Mutex::new(None)),
        };
        // событие смены default-устройства без окна сообщений windows недоступно:
        // раз в секунду сверяем id устройства, на котором открыт default sink
        let monitor = state.clone();
        let spawned = std::thread::Builder::new()
            .name("audio-output-monitor".into())
            .spawn(move || loop {
                std::thread::sleep(Duration::from_secs(1));
                if let Err(err) = monitor.refresh_default_output() {
                    log::debug!("[audio] автопереключение вывода: {err}");
                }
            });
        if let Err(err) = spawned {
            log::warn!("[audio] монитор устройства вывода не запустился: {err}");
        }
        Ok(state)
    }
}

#[cfg(test)]
mod device_tests {
    use std::collections::HashSet;

    #[test]
    fn every_output_device_has_a_distinct_label() {
        let Ok(devices) = super::output_devices() else {
            return;
        };
        let labels: Vec<_> = devices.iter().map(|device| device.name.as_str()).collect();
        log::info!("output devices: {labels:?}");
        assert!(labels.iter().all(|label| !label.is_empty()));
        let unique: HashSet<_> = labels.iter().collect();
        assert_eq!(unique.len(), labels.len());
    }
}

#[cfg(test)]
mod settings_tests {
    use super::*;

    #[test]
    fn audio_settings_deserialize_from_frontend() {
        let value = serde_json::json!({
            "normalization": true,
            "normalizationMode": "fast",
            "speed": 1.25,
            "pitchSemitones": 3.0,
            "linked": false,
            "transition": "crossfade",
            "crossfadeSecs": 6.0
        });
        let settings: AudioSettings = serde_json::from_value(value).unwrap();
        assert!(settings.normalization);
        assert_eq!(settings.normalization_mode, LoudnessMode::Fast);
        assert_eq!(settings.speed, 1.25);
        assert_eq!(settings.speed_ratio, 1.0);
        assert_eq!(settings.pitch_semitones, 3.0);
        assert!(!settings.linked);
        assert_eq!(settings.transition, TransitionMode::Crossfade);
        assert_eq!(settings.crossfade_secs, 6.0);
    }

    #[test]
    fn speed_multiplies_output_position() {
        let mut playback = Playback::new();
        playback.duration_ms = 100_000;
        playback.speed = 2.0;
        playback.src_anchor = 10.0;
        playback.out_anchor = 0.0;
        playback.is_playing = true;
        let pos = playback.position_at(1.0).as_secs_f64();
        assert!((pos - 12.0).abs() < 1e-6, "pos={pos}");
    }

    #[test]
    fn linked_mode_uses_vinyl_ratios() {
        let (pitch, tempo) = transport_ratios(1.3, 0.0, true);
        assert!((pitch - 1.3).abs() < 1e-6);
        assert!((tempo - 1.0).abs() < 1e-6);
    }

    #[test]
    fn independent_mode_keeps_tempo_and_pitch_separate() {
        let (pitch, tempo) = transport_ratios(1.3, 4.5, false);
        assert!((pitch - 2f32.powf(4.5 / 12.0)).abs() < 1e-6);
        assert!((pitch * tempo - 1.3).abs() < 1e-6);
    }

    #[test]
    fn audio_settings_clamp_out_of_range_values() {
        let settings = AudioSettings {
            normalization: false,
            normalization_target_lufs: -40.0,
            normalization_mode: LoudnessMode::Fast,
            speed: 5.0,
            speed_ratio: 1.0,
            pitch_semitones: 20.0,
            linked: false,
            transition: TransitionMode::Gapless,
            crossfade_secs: 60.0,
            gapless_strength: 9,
        }
        .normalized();
        assert_eq!(settings.speed, 2.0);
        assert_eq!(settings.pitch_semitones, 12.0);
        assert_eq!(settings.crossfade_secs, 12.0);
        assert_eq!(settings.normalization_target_lufs, -18.0);
        assert_eq!(settings.gapless_strength, 5);
    }
}
