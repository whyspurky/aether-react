mod state;
mod engine;
mod dsp;
mod trim;
mod analyser;
mod loudness;
mod loudness_store;

pub use state::{AppState, OutputDeviceInfo};

// позиция активного плеера для внешних подсистем (discord presence)
pub(crate) fn output_position(state: &AppState) -> f64 {
    engine::output_position(state)
}
use crate::api::core::quality::AudioQuality;
use crate::api::core::source::Source;
use crate::api::core::stream::StreamInfo;
use crate::track_cache::chunked::StreamProgress;
use crate::track_cache::state::CacheError;
use crate::track_cache::TrackCacheState;
use std::sync::Arc;
use tauri::State;

// прогресс чанкового потока идет и в статистику загрузок, и в полосу буфера
fn chunked_progress(
    cache: &TrackCacheState,
    track_id: u64,
) -> Arc<dyn Fn(StreamProgress) + Send + Sync> {
    let overall = cache.progress_emitter(track_id, "chunked", false);
    let events = cache.clone();
    Arc::new(move |snapshot: StreamProgress| {
        overall(snapshot.value);
        events.emit_event(
            "track:buffer-progress",
            serde_json::json!({
                "trackId": track_id,
                "ranges": snapshot.ranges,
            }),
        );
    })
}

#[derive(serde::Serialize)]
pub struct StreamPlayback {
    pub sync: engine::PlaybackSync,
    pub stream: Option<StreamInfo>,
    // hls отдает длину из плейлиста, у остальных она уже есть в метаданных
    pub duration_ms: Option<u64>,
}

#[tauri::command]
pub async fn play_chunked(
    track_id: u64,
    quality: Option<String>,
    play_seq: Option<u64>,
    source: Option<String>,
    external_id: Option<String>,
    save: Option<bool>,
    offline: Option<bool>,
    duration_ms: Option<u64>,
    cache: State<'_, TrackCacheState>,
    state: State<'_, AppState>,
) -> Result<StreamPlayback, CacheError> {
    let started = std::time::Instant::now();
    let quality = AudioQuality::from_label(quality.as_deref());
    let source = source.as_deref().and_then(Source::parse);
    // новый запуск снимает старую отмену этого же трека
    crate::track_cache::chunked::clear_cancelled(track_id);
    // уже скачанный трек не качаем заново: чанковый режим только про новые
    if let Some(path) = cache.get_cache_path(track_id) {
        cache.inner().emit_event(
            "track:buffer-progress",
            serde_json::json!({ "trackId": track_id, "ranges": [[0.0, 1.0]] }),
        );
        let app_state = state.inner().clone();
        let path = std::path::PathBuf::from(path);
        let sync = tauri::async_runtime::spawn_blocking(move || {
            engine::play_file(path, track_id, play_seq, &app_state)
        })
        .await
        .map_err(|e| CacheError::new("audio", e.to_string()))?
        .map_err(|e| CacheError::new("audio", e))?;
        cache.set_playing(Some(track_id));
        return Ok(StreamPlayback {
            sync,
            stream: None,
            duration_ms: None,
        });
    }
    let stream = crate::track_cache::chunked::ChunkedStream::open(
        track_id,
        source,
        external_id,
        quality,
    )
    .await
    .map_err(|err| CacheError::new(err.code, err.message))?;
    // пока резолвили, пользователь мог уйти на другой трек: не начинаем
    // и не сохраняем в кэш уже ненужное
    if !cache.is_playback_target(track_id) {
        return Err(CacheError::new(
            "stale",
            "цель воспроизведения уже другая",
        ));
    }
    let info = stream.info();
    // громкость из ответа сервиса: замер файла для такого трека не понадобится
    if let Some(lufs) = info.loudness_lufs {
        engine::seed_loudness(&state, track_id, stream.total(), lufs);
    }
    let save = save.unwrap_or(true);
    // без кэша пропущенное после seek докачивать не нужно
    stream.set_fill_holes(save);
    let duration_ms = duration_ms.or_else(|| stream.duration_ms());
    stream.set_progress(chunked_progress(cache.inner(), track_id));
    let buffer_events = cache.inner().clone();
    stream.set_buffer_listener(Arc::new(move |state| {
        buffer_events.emit_event(
            "track:buffering",
            serde_json::json!({ "trackId": track_id, "state": state }),
        );
    }));
    let failure_cache = cache.inner().clone();
    stream.set_failure(Arc::new(move |message| {
        failure_cache.emit_event(
            "track:chunked-failed",
            serde_json::json!({ "trackId": track_id, "message": message }),
        );
    }));
    // завершенный поток сохраняем тем же путем, что обычную загрузку
    if save {
        let cache_state = cache.inner().clone();
        let finished = stream.clone();
        let offline = offline.unwrap_or(false);
        tauri::async_runtime::spawn(async move {
            // скип отменяет загрузку, но доигранный трек сохраняем всегда,
            // даже если цель воспроизведения уже переехала на следующий
            finished
                .finished_while(|| !finished.cancelled())
                .await;
            if finished.completed_len().is_some() {
                if let Err(err) = cache_state
                    .store_streamed_spool(
                        track_id,
                        &finished,
                        finished.info(),
                        quality,
                        duration_ms,
                        offline,
                        false,
                    )
                    .await
                {
                    log::warn!("[chunked] {track_id}: не сохранился в кэш: {err}");
                    cache_state.emit_event(
                        "track:cache-failed",
                        serde_json::json!({ "trackId": track_id }),
                    );
                }
            }
        });
    }
    let stream = Arc::new(stream);
    let app_state = state.inner().clone();
    let sync = tauri::async_runtime::spawn_blocking(move || {
        engine::play_chunked(stream, track_id, play_seq, &app_state)
    })
    .await
    .map_err(|e| CacheError::new("audio", e.to_string()))?
    .map_err(|e| CacheError::new("audio", e))?;
    cache.set_playing(Some(track_id));
    log::info!("[chunked] {track_id}: движок отдал звук за {:?}", started.elapsed());
    Ok(StreamPlayback {
        sync,
        stream: Some(info),
        duration_ms,
    })
}

// прогревает трек к нажатию play: чанковый поток открывается заранее, поэтому
// play_chunked стартует без резолва и без ожидания первого куска
#[tauri::command]
pub async fn prefetch_chunked(
    track_id: u64,
    quality: Option<String>,
    source: Option<String>,
    external_id: Option<String>,
    purpose: Option<String>,
    cache: State<'_, TrackCacheState>,
) -> Result<bool, String> {
    // полный файл уже на диске: греть поток и тратить сеть незачем
    if cache.get_cache_entry(track_id).is_some_and(|entry| !entry.preview) {
        return Ok(true);
    }
    let quality = AudioQuality::from_label(quality.as_deref());
    let source = source.as_deref().and_then(Source::parse);
    let purpose = crate::track_cache::prefetch_scheduler::Purpose::parse(purpose.as_deref());
    crate::track_cache::prefetch_scheduler::prefetch(
        track_id,
        source,
        external_id,
        quality,
        purpose,
    )
    .await?;
    Ok(true)
}

#[tauri::command]
pub fn prefetch_cancel_pending() -> u64 {
    crate::track_cache::prefetch_scheduler::cancel_pending()
}

#[tauri::command]
pub fn clear_queued_next(state: State<'_, AppState>) {
    engine::clear_queued_next(state.inner());
}

#[tauri::command]
pub fn prefetch_stats() -> crate::track_cache::prefetch_scheduler::PrefetchStats {
    crate::track_cache::prefetch_scheduler::stats()
}

#[tauri::command]
pub async fn list_output_devices() -> Result<Vec<OutputDeviceInfo>, String> {
    tauri::async_runtime::spawn_blocking(state::output_devices)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_output_device(
    id: Option<String>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let app_state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || app_state.set_output_device(id.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn pause_audio(state: State<AppState>) -> Result<(), String> {
    engine::pause(state)
}

#[tauri::command]
pub fn resume_audio(state: State<AppState>) -> Result<engine::PlaybackSync, String> {
    engine::resume(state)
}

#[tauri::command]
pub fn stop_audio(
    cache: State<'_, TrackCacheState>,
    state: State<AppState>,
) -> Result<(), String> {
    cache.set_playing(None);
    engine::stop(state)
}

#[tauri::command]
pub fn mute_audio(state: State<AppState>) -> Result<(), String> {
    engine::mute_audio(state)
}

#[tauri::command]
pub fn unmute_audio(state: State<AppState>) -> Result<(), String> {
    engine::unmute_audio(state)
}

#[tauri::command]
pub fn set_volume(volume: u32, state: State<AppState>) -> Result<(), String> {
    engine::set_volume(volume, state)
}

#[tauri::command]
pub fn set_track_duration(
    duration_ms: u32,
    track_id: Option<u64>,
    state: State<AppState>,
) -> Result<(), String> {
    engine::set_track_duration(duration_ms, track_id, state)
}

#[tauri::command]
pub fn get_position(state: State<AppState>) -> Result<f64, String> {
    engine::get_position(state)
}

#[tauri::command]
pub async fn seek_audio(
    seconds: f64,
    state: State<'_, AppState>,
) -> Result<engine::PlaybackSync, String> {
    let app_state = state.inner().clone();
    // seek важнее фонового прогрева: новые тёплые потоки ждут тишины после него
    crate::track_cache::prefetch_scheduler::note_seek();
    let result = tauri::async_runtime::spawn_blocking(move || engine::seek(seconds, &app_state))
        .await
        .map_err(|e| e.to_string())
        .and_then(|inner| inner);
    crate::track_cache::prefetch_scheduler::note_seek();
    result
}

#[tauri::command]
pub async fn queue_next_chunked(
    track_id: u64,
    duration_ms: u32,
    quality: Option<String>,
    speed_ratio: Option<f32>,
    source: Option<String>,
    external_id: Option<String>,
    cache: State<'_, TrackCacheState>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let (gen, current_id) = {
        let pb = state.playback.lock().unwrap_or_else(|e| e.into_inner());
        if pb.source.is_none() {
            return Ok(false);
        }
        (
            state
                .transition_gen
                .load(std::sync::atomic::Ordering::Relaxed),
            pb.current_track_id,
        )
    };
    if state
        .transition_starting
        .load(std::sync::atomic::Ordering::SeqCst)
    {
        return Ok(false);
    }
    let quality = AudioQuality::from_label(quality.as_deref());
    let source = source.as_deref().and_then(Source::parse);
    // переход важнее фонового прогрева: остальные тёплые цели уступают очередь
    crate::track_cache::prefetch_scheduler::on_queue_next(track_id, source, quality);
    // готовый файл ставим в очередь напрямую: не открываем ради него сетевой поток
    if let Some(entry) = cache.get_cache_entry(track_id).filter(|entry| !entry.preview) {
        cache.inner().emit_event(
            "track:buffer-progress",
            serde_json::json!({ "trackId": track_id, "ranges": [[0.0, 1.0]] }),
        );
        return engine::queue_next_file(
            std::path::PathBuf::from(entry.path),
            track_id,
            duration_ms,
            speed_ratio,
            gen,
            current_id,
            state.inner(),
        );
    }
    // трек мог остаться отмененным после прошлого скипа, а очередь зовет его снова
    crate::track_cache::chunked::clear_cancelled(track_id);
    let stream = crate::track_cache::chunked::ChunkedStream::open(
        track_id,
        source,
        external_id,
        quality,
    )
    .await
    .map_err(|err| format!("queue_next_chunked: {}", err.message))?;
    // следующий трек не сохраняется в кэш до play: после seek его старое поколение не докачиваем
    stream.set_fill_holes(false);
    stream.set_progress(chunked_progress(cache.inner(), track_id));
    let buffer_events = cache.inner().clone();
    stream.set_buffer_listener(Arc::new(move |state| {
        buffer_events.emit_event(
            "track:buffering",
            serde_json::json!({ "trackId": track_id, "state": state }),
        );
    }));
    engine::queue_next_chunked(
        Arc::new(stream),
        track_id,
        duration_ms,
        speed_ratio,
        gen,
        current_id,
        state.inner(),
    )
}

#[tauri::command]
pub fn set_audio_settings(
    settings: state::AudioSettings,
    state: State<AppState>,
) -> Result<(), String> {
    engine::set_audio_settings(settings, state)
}

#[tauri::command]
pub fn set_eq(settings: dsp::EqSettings, state: State<AppState>) -> Result<(), String> {
    engine::set_eq(settings, state)
}

// спектр нужен только пока на экране визуализатор
#[tauri::command]
pub fn set_spectrum_active(active: bool, state: State<AppState>) {
    state.analyser.set_active(active);
}

// настройки производительности с фронта
#[tauri::command]
pub fn set_perf_flags(position_tick_ms: Option<u64>, state: State<AppState>) {
    if let Some(ms) = position_tick_ms {
        state
            .position_tick_ms
            .store(ms.clamp(50, 1000), std::sync::atomic::Ordering::Relaxed);
    }
}

#[tauri::command]
pub fn start_volume_stream(
    on_volume: tauri::ipc::Channel<u32>,
    state: tauri::State<AppState>,
) -> Result<(), String> {
    let current = state.playback.lock().unwrap_or_else(|e| e.into_inner()).volume_ui;
    on_volume.send(current).map_err(|e| e.to_string())?;

    *state.volume_channel.lock().unwrap_or_else(|e| e.into_inner()) = Some(on_volume);
    Ok(())
}
