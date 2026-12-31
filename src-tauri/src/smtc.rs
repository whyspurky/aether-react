// теперь-играет для системы: rust сам следит за движком, фронт присылает только метаданные трека

use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, State};
use windows::core::{factory, HSTRING};
use windows::Foundation::{TimeSpan, TypedEventHandler, Uri};
use windows::Media::{
    MediaPlaybackStatus, MediaPlaybackType, PlaybackPositionChangeRequestedEventArgs,
    SystemMediaTransportControls, SystemMediaTransportControlsButton,
    SystemMediaTransportControlsButtonPressedEventArgs, SystemMediaTransportControlsTimelineProperties,
};
use windows::Storage::Streams::RandomAccessStreamReference;
use windows::Win32::System::WinRT::ISystemMediaTransportControlsInterop;

use crate::audio::AppState;

// позиция в оверлее нужна не чаще этого, остальное обновляется по изменению
const TICK: Duration = Duration::from_millis(500);

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmtcTrack {
    pub id: u64,
    pub title: String,
    pub artist: String,
    pub cover_url: Option<String>,
    pub duration_ms: u32,
}

#[derive(Clone, serde::Serialize)]
struct SmtcAction {
    action: &'static str,
    position: Option<f64>,
}

#[derive(Clone)]
pub struct SmtcState {
    inner: Arc<Inner>,
}

struct Inner {
    track: Mutex<Option<SmtcTrack>>,
}

impl SmtcState {
    fn new() -> Self {
        Self {
            inner: Arc::new(Inner {
                track: Mutex::new(None),
            }),
        }
    }

    fn track(&self) -> Option<SmtcTrack> {
        self.inner.track.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

#[tauri::command]
pub fn smtc_set_track(track: Option<SmtcTrack>, state: State<'_, SmtcState>) {
    *state.inner.track.lock().unwrap_or_else(|e| e.into_inner()) = track.map(sanitize);
}

// webview недоверенный: длинные строки и чужие схемы в uri оверлею не нужны
fn sanitize(mut track: SmtcTrack) -> SmtcTrack {
    track.title = track.title.chars().take(128).collect();
    track.artist = track.artist.chars().take(128).collect();
    track.cover_url = track
        .cover_url
        .filter(|u| (u.starts_with("http://") || u.starts_with("https://")) && u.len() <= 2048);
    track.duration_ms = track.duration_ms.min(86_400_000);
    track
}

// вызывается из setup: без smtc приложение продолжает работать, просто без оверлея
pub fn init(app: &AppHandle, audio: AppState) {
    let state = SmtcState::new();
    app.manage(state.clone());
    if let Err(err) = setup(app, state, audio) {
        log::warn!("[smtc] не поднялся: {err}");
    }
}

fn setup(app: &AppHandle, state: SmtcState, audio: AppState) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "нет окна main".to_string())?;
    let hwnd = window.hwnd().map_err(|e| format!("hwnd: {e}"))?;
    let interop: ISystemMediaTransportControlsInterop =
        factory::<SystemMediaTransportControls, ISystemMediaTransportControlsInterop>()
            .map_err(|e| format!("фабрика: {e}"))?;
    let controls: SystemMediaTransportControls =
        unsafe { interop.GetForWindow(hwnd) }.map_err(|e| format!("GetForWindow: {e}"))?;

    controls.SetIsEnabled(true).map_err(|e| e.to_string())?;
    controls.SetIsPlayEnabled(true).map_err(|e| e.to_string())?;
    controls.SetIsPauseEnabled(true).map_err(|e| e.to_string())?;
    controls.SetIsStopEnabled(true).map_err(|e| e.to_string())?;
    controls.SetIsNextEnabled(true).map_err(|e| e.to_string())?;
    controls.SetIsPreviousEnabled(true).map_err(|e| e.to_string())?;

    let buttons_app = app.clone();
    controls
        .ButtonPressed(&TypedEventHandler::<
            SystemMediaTransportControls,
            SystemMediaTransportControlsButtonPressedEventArgs,
        >::new(move |_sender, args| {
            let Ok(args) = args.ok() else { return Ok(()) };
            let Ok(button) = args.Button() else { return Ok(()) };
            let action = if button == SystemMediaTransportControlsButton::Play {
                "play"
            } else if button == SystemMediaTransportControlsButton::Pause {
                "pause"
            } else if button == SystemMediaTransportControlsButton::Next {
                "next"
            } else if button == SystemMediaTransportControlsButton::Previous {
                "prev"
            } else if button == SystemMediaTransportControlsButton::Stop {
                "stop"
            } else {
                return Ok(());
            };
            let _ = buttons_app.emit(
                "smtc-action",
                SmtcAction {
                    action,
                    position: None,
                },
            );
            Ok(())
        }))
        .map_err(|e| format!("ButtonPressed: {e}"))?;

    let seek_app = app.clone();
    controls
        .PlaybackPositionChangeRequested(&TypedEventHandler::<
            SystemMediaTransportControls,
            PlaybackPositionChangeRequestedEventArgs,
        >::new(move |_sender, args| {
            let Ok(args) = args.ok() else { return Ok(()) };
            let Ok(time) = args.RequestedPlaybackPosition() else { return Ok(()) };
            // TimeSpan хранит 100-нс тики
            let seconds = time.Duration as f64 / 10_000_000.0;
            let _ = seek_app.emit(
                "smtc-action",
                SmtcAction {
                    action: "seek",
                    position: Some(seconds),
                },
            );
            Ok(())
        }))
        .map_err(|e| format!("PlaybackPositionChangeRequested: {e}"))?;

    thread::Builder::new()
        .name("smtc".into())
        .spawn(move || run(state, audio, controls))
        .map_err(|e| format!("поток: {e}"))?;
    Ok(())
}

fn run(state: SmtcState, audio: AppState, controls: SystemMediaTransportControls) {
    let mut shown_key = String::new();
    let mut last_status: Option<i32> = None;
    let mut last_duration_ms = u64::MAX;
    let mut last_pos_ms = i64::MIN;

    loop {
        thread::sleep(TICK);

        let track = state.track();
        let (engine_id, playing, duration_ms) = {
            let pb = audio.playback.lock().unwrap_or_else(|e| e.into_inner());
            (pb.current_track_id, pb.is_playing, pb.duration_ms as u64)
        };
        let position = crate::audio::output_position(&audio);

        let active = track.filter(|t| t.id == engine_id && !t.title.trim().is_empty());
        let Some(track) = active else {
            if !shown_key.is_empty() {
                if let Ok(updater) = controls.DisplayUpdater() {
                    let _ = updater.ClearAll();
                    let _ = updater.Update();
                }
                let _ = controls.SetPlaybackStatus(MediaPlaybackStatus::Stopped);
                shown_key.clear();
                last_status = None;
                last_duration_ms = u64::MAX;
                last_pos_ms = i64::MIN;
            }
            continue;
        };

        let key = format!(
            "{}:{}:{}:{}",
            track.id,
            track.title,
            track.artist,
            track.cover_url.as_deref().unwrap_or("")
        );
        if key != shown_key {
            if let Err(err) = show_track(&controls, &track) {
                log::warn!("[smtc] метаданные не обновились: {err}");
            }
            shown_key = key;
        }

        let duration_ms = if duration_ms > 0 {
            duration_ms
        } else {
            track.duration_ms as u64
        };
        let status = if playing {
            MediaPlaybackStatus::Playing
        } else {
            MediaPlaybackStatus::Paused
        };
        if last_status != Some(status.0) {
            let _ = controls.SetPlaybackStatus(status);
            last_status = Some(status.0);
        }

        let pos_ms = (position.max(0.0) * 1000.0) as i64;
        if duration_ms != last_duration_ms || (pos_ms - last_pos_ms).abs() >= 200 {
            if duration_ms > 0 {
                if let Ok(timeline) = timeline(duration_ms, position) {
                    let _ = controls.UpdateTimelineProperties(&timeline);
                }
            }
            last_duration_ms = duration_ms;
            last_pos_ms = pos_ms;
        }
    }
}

fn show_track(controls: &SystemMediaTransportControls, track: &SmtcTrack) -> windows::core::Result<()> {
    let updater = controls.DisplayUpdater()?;
    updater.ClearAll()?;
    updater.SetType(MediaPlaybackType::Music)?;
    let music = updater.MusicProperties()?;
    music.SetTitle(&HSTRING::from(track.title.as_str()))?;
    music.SetArtist(&HSTRING::from(track.artist.as_str()))?;
    // локальная обложка лежит путём на диске, uri её не прочитает:
    // shortcut: в smtc идёт только http(s), вернуться при жалобе на пустую обложку
    if let Some(url) = track
        .cover_url
        .as_deref()
        .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
    {
        if let Ok(uri) = Uri::CreateUri(&HSTRING::from(url)) {
            if let Ok(thumbnail) = RandomAccessStreamReference::CreateFromUri(&uri) {
                let _ = updater.SetThumbnail(&thumbnail);
            }
        }
    }
    updater.Update()
}

// таймлайн живёт в секундах файла, как position-tick: фронт сам переводит в секунды ui
fn timeline(
    duration_ms: u64,
    position: f64,
) -> windows::core::Result<SystemMediaTransportControlsTimelineProperties> {
    let timeline = SystemMediaTransportControlsTimelineProperties::new()?;
    let end = (duration_ms as i64).saturating_mul(10_000);
    let pos = ((position.max(0.0) * 10_000_000.0) as i64).clamp(0, end);
    timeline.SetStartTime(TimeSpan { Duration: 0 })?;
    timeline.SetEndTime(TimeSpan { Duration: end })?;
    timeline.SetMinSeekTime(TimeSpan { Duration: 0 })?;
    timeline.SetMaxSeekTime(TimeSpan { Duration: end })?;
    timeline.SetPosition(TimeSpan { Duration: pos })?;
    Ok(timeline)
}
