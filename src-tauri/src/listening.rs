// журнал прослушиваний, заметки к трекам и история поиска в aether.db
// запись идёт upsert-ом из ui, поэтому обрыв приложения не теряет уже накопленное

use std::collections::{HashMap, HashSet};

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::db::Db;

const PAUSED_KEY: &str = "listening_paused";
const RETENTION_KEY: &str = "listening_retention_days";
const SEARCH_HISTORY_MAX: usize = 50;
const NOTE_MAX_CHARS: usize = 2000;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListeningEventInput {
    pub id: String,
    pub track_id: i64,
    pub title: String,
    pub artist: String,
    pub artist_id: Option<i64>,
    #[serde(default)]
    pub genre: String,
    #[serde(default)]
    pub duration_ms: i64,
    #[serde(default)]
    pub played_ms: i64,
    #[serde(default)]
    pub end_reason: String,
    #[serde(default)]
    pub context: String,
    #[serde(default)]
    pub loop_count: i64,
    #[serde(default)]
    pub session: String,
    #[serde(default)]
    pub origin: String,
    pub started_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListeningEvent {
    pub id: String,
    pub track_id: i64,
    pub title: String,
    pub artist: String,
    pub artist_id: Option<i64>,
    pub genre: String,
    pub duration_ms: i64,
    pub played_ms: i64,
    pub end_reason: String,
    pub context: String,
    pub loop_count: i64,
    pub session: String,
    pub origin: String,
    pub started_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListeningSettings {
    pub paused: bool,
    pub retention_days: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DayStat {
    pub day: String,
    pub started_ms: i64,
    pub count: i64,
    pub played_ms: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopTrack {
    pub track_id: i64,
    pub title: String,
    pub artist: String,
    pub plays: i64,
    pub played_ms: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopArtist {
    pub artist_id: Option<i64>,
    pub artist: String,
    pub plays: i64,
    pub played_ms: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListeningStats {
    pub total_ms: i64,
    pub total_plays: i64,
    pub unique_tracks: i64,
    pub unique_artists: i64,
    pub days: Vec<DayStat>,
    pub hours: Vec<i64>,
    pub top_tracks: Vec<TopTrack>,
    pub top_artists: Vec<TopArtist>,
    pub forgotten: Vec<TopTrack>,
    pub current_streak: i64,
    pub longest_streak: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackNote {
    pub track_id: i64,
    pub note: String,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHistoryItem {
    pub id: i64,
    pub query: String,
    pub kind: String,
    pub created_at: i64,
}

fn clip(value: &str, max: usize) -> String {
    value.chars().take(max).collect()
}

fn normalize_query(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
        .replace('ё', "е")
}

fn read_settings(db: &Db) -> Result<ListeningSettings, String> {
    let paused = db.kv_get(PAUSED_KEY)?.as_deref() == Some("1");
    let retention_days = db
        .kv_get(RETENTION_KEY)?
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(365)
        .clamp(0, 3650);
    Ok(ListeningSettings { paused, retention_days })
}

#[tauri::command]
pub async fn listening_settings_get(db: tauri::State<'_, Db>) -> Result<ListeningSettings, String> {
    read_settings(&db)
}

#[tauri::command]
pub async fn listening_settings_set(
    db: tauri::State<'_, Db>,
    paused: bool,
    retention_days: i64,
) -> Result<ListeningSettings, String> {
    let days = retention_days.clamp(0, 3650);
    db.kv_set(PAUSED_KEY, if paused { "1" } else { "0" })?;
    db.kv_set(RETENTION_KEY, &days.to_string())?;
    if days > 0 {
        let cutoff = now_ms() - days * 86_400_000;
        db.with(|conn| conn.execute("DELETE FROM listening_events WHERE started_at < ?1", [cutoff]))?;
    }
    read_settings(&db)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as i64)
        .unwrap_or(0)
}

#[tauri::command]
pub async fn listening_upsert(
    db: tauri::State<'_, Db>,
    event: ListeningEventInput,
) -> Result<bool, String> {
    let settings = read_settings(&db)?;
    if settings.paused {
        // уже записанные события завершаем, новые не начинаем
        if !event.id.is_empty() && event.end_reason != "" {
            let played = event.played_ms.clamp(0, 86_400_000);
            db.with(|conn| {
                conn.execute(
                    "UPDATE listening_events SET played_ms = ?2, end_reason = ?3, updated_at = ?4 WHERE id = ?1",
                    params![clip(&event.id, 80), played, clip(&event.end_reason, 32), now_ms()],
                )
            })?;
        }
        return Ok(false);
    }
    if event.id.trim().is_empty() || event.started_at <= 0 {
        return Err("listening: пустое событие".into());
    }
    let played = event.played_ms.clamp(0, 86_400_000);
    let duration = event.duration_ms.clamp(0, 86_400_000);
    let updated_at = now_ms();
    db.with(|conn| {
        conn.execute(
            "INSERT INTO listening_events
             (id, track_id, title, artist, artist_id, genre, duration_ms, played_ms,
              end_reason, context, loop_count, session, origin, started_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
             ON CONFLICT(id) DO UPDATE SET
              track_id = excluded.track_id, title = excluded.title, artist = excluded.artist,
              artist_id = excluded.artist_id, genre = excluded.genre,
              duration_ms = excluded.duration_ms, played_ms = excluded.played_ms,
              end_reason = excluded.end_reason, context = excluded.context,
              loop_count = excluded.loop_count, session = excluded.session,
              origin = excluded.origin, started_at = excluded.started_at,
              updated_at = excluded.updated_at",
            params![
                clip(&event.id, 80),
                event.track_id,
                clip(&event.title, 500),
                clip(&event.artist, 300),
                event.artist_id,
                clip(&event.genre, 120),
                duration,
                played,
                clip(&event.end_reason, 32),
                clip(&event.context, 120),
                event.loop_count.clamp(0, 1000),
                clip(&event.session, 120),
                clip(&event.origin, 120),
                event.started_at,
                updated_at,
            ],
        )
    })?;
    if settings.retention_days > 0 {
        let cutoff = updated_at - settings.retention_days * 86_400_000;
        db.with(|conn| conn.execute("DELETE FROM listening_events WHERE started_at < ?1", [cutoff]))?;
    }
    Ok(true)
}

fn map_event(row: &rusqlite::Row<'_>) -> rusqlite::Result<ListeningEvent> {
    Ok(ListeningEvent {
        id: row.get(0)?,
        track_id: row.get(1)?,
        title: row.get(2)?,
        artist: row.get(3)?,
        artist_id: row.get(4)?,
        genre: row.get(5)?,
        duration_ms: row.get(6)?,
        played_ms: row.get(7)?,
        end_reason: row.get(8)?,
        context: row.get(9)?,
        loop_count: row.get(10)?,
        session: row.get(11)?,
        origin: row.get(12)?,
        started_at: row.get(13)?,
    })
}

fn load_events(db: &Db, from: i64, to: i64) -> Result<Vec<ListeningEvent>, String> {
    db.with(|conn| {
        let mut statement = conn.prepare(
            "SELECT id, track_id, title, artist, artist_id, genre, duration_ms, played_ms,
                    end_reason, context, loop_count, session, origin, started_at
             FROM listening_events WHERE started_at >= ?1 AND started_at <= ?2
             ORDER BY started_at DESC",
        )?;
        let rows = statement.query_map(params![from, to], map_event)?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
    })
}

#[tauri::command]
pub async fn listening_events(
    db: tauri::State<'_, Db>,
    from_ms: Option<i64>,
    to_ms: Option<i64>,
) -> Result<Vec<ListeningEvent>, String> {
    load_events(&db, from_ms.unwrap_or(0), to_ms.unwrap_or(i64::MAX))
}

#[tauri::command]
pub async fn listening_delete_range(
    db: tauri::State<'_, Db>,
    from_ms: i64,
    to_ms: i64,
) -> Result<u64, String> {
    db.with(|conn| {
        conn.execute(
            "DELETE FROM listening_events WHERE started_at >= ?1 AND started_at <= ?2",
            params![from_ms, to_ms],
        )
        .map(|count| count as u64)
    })
}

fn civil_from_days(days: i64) -> String {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{:04}-{:02}-{:02}", year, m, d)
}

#[tauri::command]
pub async fn listening_stats(
    db: tauri::State<'_, Db>,
    now_ms: i64,
    days: i64,
    tz_offset_min: i64,
) -> Result<ListeningStats, String> {
    let range_days = days.clamp(0, 3650);
    let cutoff = if range_days == 0 {
        0
    } else {
        now_ms - range_days * 86_400_000
    };
    let calendar_cutoff = now_ms - 371 * 86_400_000;
    let load_from = cutoff.min(calendar_cutoff);
    let events = load_events(&db, load_from, now_ms)?;
    Ok(compute_stats(&events, now_ms, cutoff, tz_offset_min))
}

fn compute_stats(
    events: &[ListeningEvent],
    now_ms: i64,
    cutoff: i64,
    tz_offset_min: i64,
) -> ListeningStats {
    let offset_ms = tz_offset_min.saturating_mul(60_000);
    let local = |ms: i64| ms.saturating_sub(offset_ms);
    let today = local(now_ms).div_euclid(86_400_000);
    let calendar_from_day = today - 370;

    let mut total_ms = 0i64;
    let mut total_plays = 0i64;
    let mut tracks: HashMap<i64, TopTrack> = HashMap::new();
    let mut artists: HashMap<String, TopArtist> = HashMap::new();
    let mut hours = vec![0i64; 24];
    let mut days: HashMap<i64, (i64, i64)> = HashMap::new();
    let mut forgotten_ids: HashSet<i64> = HashSet::new();
    let mut recent_ids: HashSet<i64> = HashSet::new();
    let mut seen_tracks: HashSet<i64> = HashSet::new();
    let mut seen_artists: HashSet<String> = HashSet::new();

    for event in events {
        let day = local(event.started_at).div_euclid(86_400_000);
        if event.started_at >= cutoff {
            total_ms += event.played_ms;
            total_plays += 1;
            seen_tracks.insert(event.track_id);
            seen_artists.insert(event.artist.clone());
            hours[local(event.started_at).rem_euclid(86_400_000) as usize / 3_600_000] += event.played_ms;
            let track = tracks.entry(event.track_id).or_insert_with(|| TopTrack {
                track_id: event.track_id,
                title: event.title.clone(),
                artist: event.artist.clone(),
                plays: 0,
                played_ms: 0,
            });
            track.plays += 1;
            track.played_ms += event.played_ms;
            let artist = artists.entry(event.artist.clone()).or_insert_with(|| TopArtist {
                artist_id: event.artist_id,
                artist: event.artist.clone(),
                plays: 0,
                played_ms: 0,
            });
            if artist.artist_id.is_none() {
                artist.artist_id = event.artist_id;
            }
            artist.plays += 1;
            artist.played_ms += event.played_ms;
            if event.started_at < now_ms - 30 * 86_400_000 {
                forgotten_ids.insert(event.track_id);
            } else {
                recent_ids.insert(event.track_id);
            }
        }
        if day >= calendar_from_day {
            let entry = days.entry(day).or_insert((0, 0));
            entry.0 += 1;
            entry.1 += event.played_ms;
        }
    }

    let mut days_list: Vec<DayStat> = days
        .into_iter()
        .map(|(day, (count, played_ms))| DayStat {
            day: civil_from_days(day),
            started_ms: day.saturating_mul(86_400_000).saturating_add(offset_ms),
            count,
            played_ms,
        })
        .collect();
    days_list.sort_by(|a, b| a.started_ms.cmp(&b.started_ms));

    let mut day_keys: Vec<i64> = days_list
        .iter()
        .map(|day| day.started_ms.saturating_sub(offset_ms).div_euclid(86_400_000))
        .collect();
    day_keys.sort_unstable();
    day_keys.dedup();
    let mut longest_streak = 0i64;
    let mut run = 0i64;
    let mut previous: Option<i64> = None;
    for key in day_keys {
        run = if previous.is_some_and(|value| key == value + 1) { run + 1 } else { 1 };
        longest_streak = longest_streak.max(run);
        previous = Some(key);
    }
    let day_set: HashSet<i64> = days_list
        .iter()
        .map(|day| day.started_ms.saturating_sub(offset_ms).div_euclid(86_400_000))
        .collect();
    let mut cursor = if day_set.contains(&today) { today } else { today - 1 };
    let mut current_streak = 0i64;
    while day_set.contains(&cursor) {
        current_streak += 1;
        cursor -= 1;
    }

    let mut top_tracks: Vec<TopTrack> = tracks.values().cloned().collect();
    top_tracks.sort_by(|a, b| b.played_ms.cmp(&a.played_ms).then(b.plays.cmp(&a.plays)));
    top_tracks.truncate(10);
    let mut top_artists: Vec<TopArtist> = artists.values().cloned().collect();
    top_artists.sort_by(|a, b| b.played_ms.cmp(&a.played_ms).then(b.plays.cmp(&a.plays)));
    top_artists.truncate(10);
    let mut forgotten: Vec<TopTrack> = tracks
        .values()
        .filter(|track| forgotten_ids.contains(&track.track_id) && !recent_ids.contains(&track.track_id))
        .cloned()
        .collect();
    forgotten.sort_by(|a, b| b.plays.cmp(&a.plays).then(b.played_ms.cmp(&a.played_ms)));
    forgotten.truncate(10);

    ListeningStats {
        total_ms,
        total_plays,
        unique_tracks: seen_tracks.len() as i64,
        unique_artists: seen_artists.len() as i64,
        days: days_list,
        hours,
        top_tracks,
        top_artists,
        forgotten,
        current_streak,
        longest_streak,
    }
}

#[tauri::command]
pub async fn track_note_get(
    db: tauri::State<'_, Db>,
    track_id: i64,
) -> Result<Option<TrackNote>, String> {
    db.with(|conn| {
        conn.query_row(
            "SELECT track_id, note, updated_at FROM track_notes WHERE track_id = ?1",
            [track_id],
            |row| {
                Ok(TrackNote {
                    track_id: row.get(0)?,
                    note: row.get(1)?,
                    updated_at: row.get(2)?,
                })
            },
        )
        .optional()
    })
}

#[tauri::command]
pub async fn track_note_set(
    db: tauri::State<'_, Db>,
    track_id: i64,
    note: String,
) -> Result<Option<TrackNote>, String> {
    if track_id <= 0 {
        return Err("заметка: неверный трек".into());
    }
    if note.chars().count() > NOTE_MAX_CHARS {
        return Err(format!("заметка: не больше {NOTE_MAX_CHARS} символов"));
    }
    if note.trim().is_empty() {
        db.with(|conn| conn.execute("DELETE FROM track_notes WHERE track_id = ?1", [track_id]))?;
        return Ok(None);
    }
    let updated_at = now_ms();
    db.with(|conn| {
        conn.execute(
            "INSERT INTO track_notes (track_id, note, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(track_id) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at",
            params![track_id, note, updated_at],
        )
    })?;
    Ok(Some(TrackNote { track_id, note, updated_at }))
}

#[tauri::command]
pub async fn track_note_delete(db: tauri::State<'_, Db>, track_id: i64) -> Result<(), String> {
    db.with(|conn| conn.execute("DELETE FROM track_notes WHERE track_id = ?1", [track_id]))?;
    Ok(())
}

#[tauri::command]
pub async fn search_history_add(
    db: tauri::State<'_, Db>,
    query: String,
    kind: String,
) -> Result<(), String> {
    let normalized = normalize_query(&query);
    if normalized.is_empty() || normalized.chars().count() > 300 {
        return Ok(());
    }
    let kind = clip(kind.trim(), 32);
    let query = clip(query.trim(), 300);
    let created_at = now_ms();
    db.with(|conn| {
        conn.execute(
            "INSERT INTO search_history (query, normalized, kind, created_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(kind, normalized) DO UPDATE SET query = excluded.query, created_at = excluded.created_at",
            params![query, normalized, kind, created_at],
        )?;
        conn.execute(
            "DELETE FROM search_history WHERE kind = ?1 AND id NOT IN (
                SELECT id FROM search_history WHERE kind = ?1 ORDER BY created_at DESC, id DESC LIMIT ?2
             )",
            params![kind, SEARCH_HISTORY_MAX as i64],
        )
    })?;
    Ok(())
}

#[tauri::command]
pub async fn search_history_list(db: tauri::State<'_, Db>) -> Result<Vec<SearchHistoryItem>, String> {
    db.with(|conn| {
        let mut statement = conn.prepare(
            "SELECT id, query, kind, created_at FROM search_history ORDER BY created_at DESC, id DESC LIMIT 250",
        )?;
        let rows = statement.query_map([], |row| {
            Ok(SearchHistoryItem {
                id: row.get(0)?,
                query: row.get(1)?,
                kind: row.get(2)?,
                created_at: row.get(3)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
    })
}

#[tauri::command]
pub async fn search_history_delete(db: tauri::State<'_, Db>, id: i64) -> Result<(), String> {
    db.with(|conn| conn.execute("DELETE FROM search_history WHERE id = ?1", [id]))?;
    Ok(())
}

#[tauri::command]
pub async fn search_history_clear(
    db: tauri::State<'_, Db>,
    kind: Option<String>,
) -> Result<(), String> {
    match kind {
        Some(value) => db.with(|conn| conn.execute("DELETE FROM search_history WHERE kind = ?1", [value]).map(|_| ())),
        None => db.with(|conn| conn.execute("DELETE FROM search_history", []).map(|_| ())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(id: &str, track_id: i64, artist: &str, started_at: i64, played_ms: i64) -> ListeningEvent {
        ListeningEvent {
            id: id.into(),
            track_id,
            title: format!("track {track_id}"),
            artist: artist.into(),
            artist_id: None,
            genre: String::new(),
            duration_ms: 200_000,
            played_ms,
            end_reason: "completed".into(),
            context: String::new(),
            loop_count: 0,
            session: "s".into(),
            origin: "queue".into(),
            started_at,
        }
    }

    #[test]
    fn normalizes_search_queries() {
        assert_eq!(normalize_query("  Hello   Ёлка "), "hello елка");
        assert_eq!(normalize_query("   "), "");
        assert_eq!(clip("абвгд", 3), "абв");
    }

    #[test]
    fn computes_totals_days_hours_and_tops() {
        let now = 1_700_000_000_000i64;
        let events = vec![
            event("a", 1, "One", now - 1_000, 60_000),
            event("b", 2, "Two", now - 2 * 86_400_000, 120_000),
            event("c", 1, "One", now - 40 * 86_400_000, 30_000),
            event("d", 3, "Three", now - 50 * 86_400_000, 40_000),
        ];
        let stats = compute_stats(&events, now, 0, 0);
        assert_eq!(stats.total_plays, 4);
        assert_eq!(stats.total_ms, 250_000);
        assert_eq!(stats.unique_tracks, 3);
        assert_eq!(stats.unique_artists, 3);
        assert_eq!(stats.top_tracks[0].track_id, 2);
        assert_eq!(stats.top_artists[0].artist, "Two");
        assert_eq!(stats.forgotten.len(), 1);
        assert_eq!(stats.forgotten[0].track_id, 3);
        assert_eq!(stats.hours.iter().sum::<i64>(), 250_000);
        assert_eq!(stats.current_streak, 1);
        assert_eq!(stats.days.len(), 4);
    }

    #[test]
    fn respects_cutoff_on_totals() {
        let now = 1_700_000_000_000i64;
        let events = vec![
            event("a", 1, "One", now - 1_000, 60_000),
            event("b", 2, "Two", now - 10 * 86_400_000, 120_000),
        ];
        let stats = compute_stats(&events, now, now - 7 * 86_400_000, 0);
        assert_eq!(stats.total_plays, 1);
        assert_eq!(stats.total_ms, 60_000);
    }
}
