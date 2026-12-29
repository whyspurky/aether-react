// discord rich presence: rust держит ipc и сам следит за воспроизведением,
// фронт присылает только метаданные трека и настройки

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use discord_rich_presence::activity::{Activity, ActivityType, Assets, Button, Timestamps};
use discord_rich_presence::{DiscordIpc, DiscordIpcClient};
use tauri::State;

use crate::audio::AppState;

// id приложения из discord developer portal, туда же заливается иконка aether
const CLIENT_ID: &str = "1578099416403943577";
// ключ ассета в приложении discord, показывается вместо обложки
const FALLBACK_ASSET: &str = "aether";
const RETRY_AFTER: Duration = Duration::from_secs(2);
const HEARTBEAT: Duration = Duration::from_secs(20);
// короткий тик: пауза, seek и старт трека ловятся почти сразу
const TICK: Duration = Duration::from_millis(100);
// пауза между мелкими апдейтами склеивает обложку и метаданные
const MIN_PUSH_GAP: Duration = Duration::from_millis(500);
// скипы подряд не показывают промежуточные треки: ждём, пока выбор уляжется
const TRACK_SETTLE: Duration = Duration::from_millis(400);
// новый трек не стартовал: старый статус не держим дольше этого
const STALE_META: Duration = Duration::from_secs(4);
// пауза на пару секунд не должна мигать статусом и тратить апдейты
const PAUSE_GRACE: Duration = Duration::from_secs(5);
// пересчёт таймстемпов после seek не чаще этого, иначе скраб съедает бюджет
const SEEK_SYNC_GAP: Duration = Duration::from_secs(2);
const SEEK_DRIFT_SECS: f64 = 2.0;
// discord принимает примерно 5 обновлений за 20 секунд, держим запас
const PUSH_LIMIT: usize = 4;
const PUSH_WINDOW: Duration = Duration::from_secs(20);
const MAX_TEXT_UNITS: usize = 128;

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordTrack {
    pub id: u64,
    pub title: String,
    pub artist: String,
    pub cover_url: Option<String>,
    pub permalink_url: Option<String>,
    pub duration_ms: u32,
}

// что сейчас показано в discord: сравнение отсекает лишние отправки
#[derive(Clone, PartialEq)]
struct Desired {
    id: u64,
    playing: bool,
    details: String,
    state: String,
    artist: String,
    cover: Option<String>,
    url: Option<String>,
    duration_ms: u32,
}

pub struct DiscordState {
    inner: Arc<Inner>,
}

struct Inner {
    enabled: AtomicBool,
    show_paused: AtomicBool,
    show_button: AtomicBool,
    track: Mutex<Option<DiscordTrack>>,
    status: Mutex<&'static str>,
    wake: Mutex<Option<Sender<()>>>,
}

impl Clone for DiscordState {
    fn clone(&self) -> Self {
        Self { inner: self.inner.clone() }
    }
}

impl DiscordState {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Inner {
                enabled: AtomicBool::new(false),
                show_paused: AtomicBool::new(false),
                show_button: AtomicBool::new(true),
                track: Mutex::new(None),
                status: Mutex::new("idle"),
                wake: Mutex::new(None),
            }),
        }
    }

    pub fn spawn(&self, audio: AppState) {
        let (tx, rx) = mpsc::channel();
        *self.inner.wake.lock().unwrap_or_else(|e| e.into_inner()) = Some(tx);
        let state = self.clone();
        let _ = thread::Builder::new()
            .name("discord-presence".into())
            .spawn(move || run(state, audio, rx));
    }

    fn enabled(&self) -> bool {
        self.inner.enabled.load(Ordering::Relaxed)
    }

    fn show_paused(&self) -> bool {
        self.inner.show_paused.load(Ordering::Relaxed)
    }

    fn show_button(&self) -> bool {
        self.inner.show_button.load(Ordering::Relaxed)
    }

    fn track(&self) -> Option<DiscordTrack> {
        self.inner.track.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn wake(&self) {
        if let Some(tx) = self.inner.wake.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            let _ = tx.send(());
        }
    }

    fn set_status(&self, status: &'static str) {
        let mut current = self.inner.status.lock().unwrap_or_else(|e| e.into_inner());
        if *current != status {
            *current = status;
        }
    }
}

#[tauri::command]
pub fn discord_set_config(
    enabled: bool,
    show_paused: bool,
    show_button: bool,
    state: State<'_, DiscordState>,
) {
    state.inner.enabled.store(enabled, Ordering::Relaxed);
    state.inner.show_paused.store(show_paused, Ordering::Relaxed);
    state.inner.show_button.store(show_button, Ordering::Relaxed);
    state.wake();
}

#[tauri::command]
pub fn discord_set_track(track: Option<DiscordTrack>, state: State<'_, DiscordState>) {
    *state.inner.track.lock().unwrap_or_else(|e| e.into_inner()) = track;
    state.wake();
}

#[tauri::command]
pub fn discord_status(state: State<'_, DiscordState>) -> String {
    state.inner.status.lock().unwrap_or_else(|e| e.into_inner()).to_string()
}

fn run(state: DiscordState, audio: AppState, rx: Receiver<()>) {
    let mut client: Option<DiscordIpcClient> = None;
    let mut shown: Option<Desired> = None;
    let mut last_push = Instant::now();
    let mut last_pos = 0.0;
    let mut pushes: Vec<Instant> = Vec::new();
    let mut retry_at: Option<Instant> = None;
    let mut reported: Option<String> = None;
    // трек, который уже показывали: по нему считается окно склейки скипов
    let mut last_seen_id: Option<u64> = None;
    let mut settle_until: Option<Instant> = None;
    let mut mismatch_since: Option<Instant> = None;
    let mut pause_since: Option<Instant> = None;
    let mut last_playing: Option<bool> = None;

    loop {
        // без включённого presence и трека тикать незачем: команды будят поток сами
        if !state.enabled() || state.track().is_none() {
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

        if !state.enabled() {
            if shown.is_some() {
                clear(&mut client);
                shown = None;
            }
            client = None;
            last_seen_id = None;
            settle_until = None;
            mismatch_since = None;
            pause_since = None;
            last_playing = None;
            pushes.clear();
            state.set_status("idle");
            continue;
        }

        let Some(track) = state.track() else {
            if shown.is_some() {
                clear(&mut client);
                shown = None;
            }
            last_seen_id = None;
            settle_until = None;
            mismatch_since = None;
            pause_since = None;
            last_playing = None;
            state.set_status("idle");
            continue;
        };

        let (is_playing, current_track_id, engine_duration) = {
            let pb = audio.playback.lock().unwrap_or_else(|e| e.into_inner());
            (pb.is_playing, pb.current_track_id, pb.duration_ms)
        };
        // фронт ещё не прислал метаданные нового трека или аудио ещё грузится
        if current_track_id != track.id {
            let since = *mismatch_since.get_or_insert_with(Instant::now);
            // новый трек так и не стартовал: старый статус не держим
            if !is_playing && shown.is_some() && since.elapsed() >= STALE_META {
                clear(&mut client);
                shown = None;
                last_seen_id = None;
                last_playing = None;
                state.set_status(if client.is_some() { "connected" } else { "idle" });
            }
            continue;
        }
        mismatch_since = None;

        // скипы подряд не должны показывать промежуточные треки
        if last_seen_id != Some(track.id) {
            last_seen_id = Some(track.id);
            settle_until = Some(Instant::now() + TRACK_SETTLE);
        }

        let position = crate::audio::output_position(&audio);
        let desired = build_desired(
            &track,
            is_playing,
            position,
            state.show_paused(),
            state.show_button(),
            engine_duration,
        );

        let since = last_push.elapsed();
        let drift = (position - (last_pos + since.as_secs_f64())).abs();
        let seek_sync = drift > SEEK_DRIFT_SECS && since >= SEEK_SYNC_GAP;
        let stale = is_playing && shown.is_some() && (seek_sync || since >= HEARTBEAT);
        let needs_push = match &desired {
            None => shown.is_some(),
            // смена play/pause важна даже когда остальное совпало
            Some(next) => shown.as_ref() != Some(next) || stale || last_playing != Some(next.playing),
        };
        if !needs_push {
            continue;
        }
        if retry_at.is_some_and(|at| Instant::now() < at) {
            continue;
        }

        if desired.is_some() {
            pause_since = None;
        }

        let Some(desired) = desired else {
            // пауза: следующий play обязан пересчитать таймстемпы
            last_playing = None;
            // короткая пауза не мигает статусом и не тратит апдейты
            let paused_for = *pause_since.get_or_insert_with(Instant::now);
            if paused_for.elapsed() < PAUSE_GRACE {
                continue;
            }
            // очистка важнее бюджета: статус не должен висеть на старом треке
            clear(&mut client);
            shown = None;
            last_seen_id = None;
            settle_until = None;
            pause_since = None;
            last_playing = None;
            last_push = Instant::now();
            state.set_status(if client.is_some() { "connected" } else { "idle" });
            continue;
        };

        // даём серии скипов улечься, показываем только конечный трек
        if settle_until.is_some_and(|at| Instant::now() < at) {
            continue;
        }
        settle_until = None;

        let track_changed = shown.as_ref().map_or(true, |prev| prev.id != desired.id);
        if !track_changed && last_push.elapsed() < MIN_PUSH_GAP {
            continue;
        }
        pushes.retain(|at| at.elapsed() < PUSH_WINDOW);
        if pushes.len() >= PUSH_LIMIT {
            continue;
        }

        if client.is_none() {
            match connect() {
                Ok(connected) => {
                    client = Some(connected);
                    state.set_status("connected");
                }
                Err(error) => {
                    report(&mut reported, &error);
                    state.set_status("unavailable");
                    retry_at = Some(Instant::now() + RETRY_AFTER);
                    continue;
                }
            }
        }

        let sent = client
            .as_mut()
            .map(|client| client.set_activity(activity_for(&desired, position)));
        match sent {
            Some(Ok(())) => {
                shown = Some(desired);
                last_push = Instant::now();
                last_pos = position;
                last_playing = Some(is_playing);
                pushes.push(last_push);
                retry_at = None;
                reported = None;
            }
            Some(Err(error)) => {
                report(&mut reported, &error.to_string());
                client = None;
                shown = None;
                state.set_status("unavailable");
                retry_at = Some(Instant::now() + RETRY_AFTER);
            }
            None => {}
        }
    }

    clear(&mut client);
}

fn connect() -> Result<DiscordIpcClient, String> {
    let mut client = DiscordIpcClient::new(CLIENT_ID);
    client.connect().map_err(|error| error.to_string())?;
    Ok(client)
}

fn clear(client: &mut Option<DiscordIpcClient>) {
    if let Some(client) = client.as_mut() {
        let _ = client.clear_activity();
    }
}

fn report(reported: &mut Option<String>, message: &str) {
    if reported.as_deref() == Some(message) {
        return;
    }
    log::warn!("[discord] {message}");
    *reported = Some(message.to_string());
}

fn build_desired(
    track: &DiscordTrack,
    playing: bool,
    position: f64,
    show_paused: bool,
    show_button: bool,
    engine_duration: u32,
) -> Option<Desired> {
    if !playing && !show_paused {
        return None;
    }

    let duration_ms = if track.duration_ms > 0 {
        track.duration_ms
    } else {
        engine_duration
    };
    let artist = fit_text(&track.artist);

    Some(Desired {
        id: track.id,
        playing,
        details: fit_text(&track.title),
        // на паузе discord не умеет замороженную полосу, поэтому позиция идет текстом
        state: if playing {
            artist.clone()
        } else {
            fit_text(&paused_state(position, duration_ms))
        },
        artist,
        cover: track
            .cover_url
            .clone()
            .filter(|url| url.starts_with("https://")),
        url: if show_button {
            track
                .permalink_url
                .clone()
                .filter(|url| url.starts_with("https://"))
        } else {
            None
        },
        duration_ms,
    })
}

fn paused_state(position: f64, duration_ms: u32) -> String {
    let current = clock(position);
    if duration_ms > 0 {
        format!("на паузе · {} / {}", current, clock(duration_ms as f64 / 1000.0))
    } else {
        format!("на паузе · {current}")
    }
}

fn clock(seconds: f64) -> String {
    let total = seconds.max(0.0).round() as u64;
    let hours = total / 3600;
    let minutes = (total % 3600) / 60;
    let secs = total % 60;
    if hours > 0 {
        format!("{hours}:{minutes:02}:{secs:02}")
    } else {
        format!("{minutes}:{secs:02}")
    }
}

fn activity_for(desired: &Desired, position: f64) -> Activity<'_> {
    let mut activity = Activity::new()
        .activity_type(ActivityType::Listening)
        .details(desired.details.as_str())
        .state(desired.state.as_str());

    let assets = match desired.cover.as_deref() {
        Some(cover) => Assets::new().large_image(cover),
        None => Assets::new().large_image(FALLBACK_ASSET),
    };
    activity = activity.assets(assets.large_text(desired.artist.as_str()));

    // discord тикает прогресс сам, позиция нужна только для пересчёта после seek
    if desired.playing && desired.duration_ms > 0 {
        let now = unix_secs();
        let start = now - position.max(0.0).round() as i64;
        let end = start + (desired.duration_ms as i64) / 1000;
        activity = activity.timestamps(Timestamps::new().start(start).end(end));
    }

    if let Some(url) = desired.url.as_deref() {
        // кнопка ведет на площадку трека, а не всегда в soundcloud
        let label = if url.contains("music.youtube.com") {
            "слушать в youtube music"
        } else {
            "слушать в soundcloud"
        };
        activity = activity.buttons(vec![Button::new(label, url)]);
    }

    activity
}

fn unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

// discord принимает 128 utf-16 единиц и минимум 2 символа в строке
fn fit_text(text: &str) -> String {
    let mut fitted = String::new();
    let mut units = 0;
    for ch in text.trim().chars() {
        let len = ch.len_utf16();
        if units + len > MAX_TEXT_UNITS {
            break;
        }
        units += len;
        fitted.push(ch);
    }
    while fitted.encode_utf16().count() < 2 {
        fitted.push('\u{200b}');
    }
    fitted
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_fits_discord_limits() {
        assert_eq!(fit_text("a").encode_utf16().count(), 2);
        assert_eq!(fit_text("").encode_utf16().count(), 2);
        let long = "ж".repeat(200);
        assert_eq!(fit_text(&long).encode_utf16().count(), MAX_TEXT_UNITS);
    }

    #[test]
    fn paused_state_shows_frozen_progress() {
        assert_eq!(clock(0.0), "0:00");
        assert_eq!(clock(83.4), "1:23");
        assert_eq!(clock(3725.0), "1:02:05");
        assert_eq!(paused_state(83.4, 225_000), "на паузе · 1:23 / 3:45");
        assert_eq!(paused_state(83.4, 0), "на паузе · 1:23");
    }
}
