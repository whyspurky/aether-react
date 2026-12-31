// лирика: база lrclib через наш http-пул и sqlite-кэш, поверх нее
// пользовательский текст и сдвиг по треку; опция в ui выключена по умолчанию

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::Manager;

use crate::api::core::error::ApiError;
use crate::api::core::http::http;
use crate::api::core::retry;
use crate::db::Db;

const LRCLIB_BASE: &str = "https://lrclib.net/api";
// негативный ответ живёт неделю; найденный текст переживает только смену длительности
const NEGATIVE_TTL_SECS: i64 = 7 * 24 * 3600;
const DURATION_TOLERANCE_MS: i64 = 2000;
const USER_TEXT_MAX_BYTES: usize = 64 * 1024;
const OFFSET_MAX_MS: i64 = 30_000;
const HTTP_BUDGET: Duration = Duration::from_secs(6);
const USER_AGENT: &str = "aether-desktop/0.1.2";

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricsTrack {
    pub track_id: u64,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default)]
    pub duration_ms: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricsUserInput {
    pub track_id: u64,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub offset_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LyricLine {
    pub time_ms: Option<u64>,
    pub text: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricsResult {
    pub track_key: String,
    pub source: String,
    pub synced: bool,
    pub instrumental: bool,
    pub offset_ms: i64,
    pub lines: Vec<LyricLine>,
    // исходный пользовательский текст нужен редактору, у провайдера его не отдаем
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_text: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct RawLyrics {
    synced: Option<String>,
    plain: Option<String>,
    instrumental: bool,
    duration_ms: Option<u64>,
}

#[derive(Clone, Debug)]
struct CacheEntry {
    status: String,
    payload: Option<RawLyrics>,
    duration_ms: i64,
    fetched_at: i64,
}

#[derive(Clone, Debug)]
struct UserLyrics {
    text: String,
    offset_ms: i64,
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn track_key(source: &str, track_id: u64) -> Result<String, String> {
    let source = if source.trim().is_empty() { "soundcloud" } else { source.trim() };
    if source.len() > 32
        || !source
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' || ch == '-')
    {
        return Err("некорректный источник трека".into());
    }
    Ok(format!("{source}:{track_id}"))
}

fn validate_user_input(text: &str, offset_ms: i64) -> Result<(), String> {
    if text.len() > USER_TEXT_MAX_BYTES {
        return Err("текст больше 64 КБ".into());
    }
    if !(-OFFSET_MAX_MS..=OFFSET_MAX_MS).contains(&offset_ms) {
        return Err("сдвиг текста вне диапазона ±30 с".into());
    }
    Ok(())
}

fn parse_plain(text: &str) -> Vec<LyricLine> {
    let metadata = regex::Regex::new(r"^\[(ar|ti|al|by|offset|length|re|ve):[^\]]*\]$").ok();
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .filter(|line| !metadata.as_ref().is_some_and(|re| re.is_match(line)))
        .map(|line| LyricLine {
            time_ms: None,
            text: line.to_string(),
        })
        .collect()
}

fn parse_lrc(text: &str) -> Vec<LyricLine> {
    let stamp = match regex::Regex::new(r"\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]") {
        Ok(re) => re,
        Err(_) => return Vec::new(),
    };
    let word_tags = regex::Regex::new(r"<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>").ok();
    let mut lines = Vec::new();
    for raw in text.lines() {
        let raw = raw.trim();
        if raw.is_empty() {
            continue;
        }
        let mut times = Vec::new();
        let mut last_end = 0usize;
        for capture in stamp.captures_iter(raw) {
            let whole = capture.get(0).map_or(0, |m| m.end());
            let Some(minutes) = capture.get(1).and_then(|m| m.as_str().parse::<u64>().ok()) else {
                continue;
            };
            let Some(seconds) = capture.get(2).and_then(|m| m.as_str().parse::<u64>().ok()) else {
                continue;
            };
            if seconds >= 60 {
                continue;
            }
            let fraction_ms = capture.get(3).map_or(0, |m| {
                let digits = m.as_str();
                let value: u64 = digits.parse().unwrap_or(0);
                match digits.len() {
                    1 => value * 100,
                    2 => value * 10,
                    _ => value,
                }
            });
            let time_ms = minutes
                .saturating_mul(60_000)
                .saturating_add(seconds.saturating_mul(1000))
                .saturating_add(fraction_ms);
            times.push(time_ms);
            if capture.get(0).is_some_and(|m| m.start() >= last_end) {
                last_end = whole;
            }
        }
        if times.is_empty() {
            // метаданные и строки без времени в synced-файле не показываем
            continue;
        }
        let mut body = raw[last_end..].trim().to_string();
        if let Some(re) = word_tags.as_ref() {
            body = re.replace_all(&body, "").trim().to_string();
        }
        for time_ms in times {
            lines.push(LyricLine {
                time_ms: Some(time_ms),
                text: body.clone(),
            });
        }
    }
    lines.sort_by_key(|line| line.time_ms.unwrap_or(u64::MAX));
    lines
}

fn parse_any_lyrics(text: &str) -> (Vec<LyricLine>, bool) {
    let synced = parse_lrc(text);
    if !synced.is_empty() {
        return (synced, true);
    }
    (parse_plain(text), false)
}

fn usable_raw(raw: &RawLyrics) -> bool {
    raw.instrumental
        || raw
            .synced
            .as_deref()
            .is_some_and(|text| !text.trim().is_empty())
        || raw
            .plain
            .as_deref()
            .is_some_and(|text| !text.trim().is_empty())
}

fn parse_lrclib_item(value: &Value) -> Option<RawLyrics> {
    let synced = value
        .get("syncedLyrics")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|text| !text.trim().is_empty());
    let plain = value
        .get("plainLyrics")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|text| !text.trim().is_empty());
    let instrumental = value
        .get("instrumental")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let duration_ms = value
        .get("duration")
        .and_then(Value::as_f64)
        .filter(|seconds| seconds.is_finite() && *seconds >= 0.0)
        .map(|seconds| (seconds * 1000.0).round() as u64);
    Some(RawLyrics {
        synced,
        plain,
        instrumental,
        duration_ms,
    })
}

fn choose_search_candidate(items: &[RawLyrics], requested_ms: u64) -> Option<RawLyrics> {
    if requested_ms == 0 {
        return None;
    }
    let requested = requested_ms as i64;
    let fits = |raw: &&RawLyrics| {
        usable_raw(raw)
            && raw.duration_ms.is_some_and(|duration| {
                (duration as i64 - requested).abs() <= DURATION_TOLERANCE_MS
            })
    };
    items
        .iter()
        .filter(fits)
        .find(|raw| raw.synced.is_some())
        .or_else(|| items.iter().filter(fits).find(|raw| raw.plain.is_some()))
        .or_else(|| items.iter().filter(fits).find(|raw| raw.instrumental))
        .cloned()
}

fn build_provider_result(key: &str, raw: &RawLyrics, offset_ms: i64) -> LyricsResult {
    let synced_lines = raw
        .synced
        .as_deref()
        .map(parse_lrc)
        .filter(|lines| !lines.is_empty());
    let (lines, synced) = match synced_lines {
        Some(lines) => (lines, true),
        None => (
            raw.plain.as_deref().map(parse_plain).unwrap_or_default(),
            false,
        ),
    };
    LyricsResult {
        track_key: key.to_string(),
        source: "lrclib".into(),
        synced,
        instrumental: raw.instrumental && lines.is_empty(),
        offset_ms,
        lines,
        raw_text: None,
    }
}

fn build_user_result(key: &str, text: &str, offset_ms: i64) -> LyricsResult {
    let (lines, synced) = parse_any_lyrics(text);
    LyricsResult {
        track_key: key.to_string(),
        source: "user".into(),
        synced,
        instrumental: false,
        offset_ms,
        lines,
        raw_text: Some(text.to_string()),
    }
}

fn load_cache(db: &Db, key: &str) -> Result<Option<CacheEntry>, String> {
    db.with(|conn| {
        use rusqlite::OptionalExtension;
        let row = conn
            .query_row(
                "SELECT status, payload, duration_ms, fetched_at FROM lyrics_cache WHERE track_key = ?1",
                [key],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                    ))
                },
            )
            .optional()?;
        Ok(row.map(|(status, payload, duration_ms, fetched_at)| CacheEntry {
            status,
            payload: payload.and_then(|text| serde_json::from_str::<RawLyrics>(&text).ok()),
            duration_ms,
            fetched_at,
        }))
    })
}

fn cache_applies(entry: &CacheEntry, requested_ms: u64, now: i64) -> bool {
    if entry.duration_ms > 0 && requested_ms > 0 {
        if (entry.duration_ms - requested_ms as i64).abs() > DURATION_TOLERANCE_MS {
            return false;
        }
    }
    if entry.status == "hit" {
        return entry.payload.is_some();
    }
    now.saturating_sub(entry.fetched_at) < NEGATIVE_TTL_SECS
}

fn save_cache(
    db: &Db,
    key: &str,
    hit: Option<&RawLyrics>,
    duration_ms: u64,
    now: i64,
) -> Result<(), String> {
    let status = if hit.is_some() { "hit" } else { "miss" };
    let payload = hit.and_then(|raw| serde_json::to_string(raw).ok());
    db.with(|conn| {
        conn.execute(
            "INSERT INTO lyrics_cache (track_key, status, payload, duration_ms, fetched_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(track_key) DO UPDATE SET
               status = excluded.status,
               payload = excluded.payload,
               duration_ms = excluded.duration_ms,
               fetched_at = excluded.fetched_at",
            rusqlite::params![key, status, payload, duration_ms as i64, now],
        )
        .map(|_| ())
    })
}

fn load_user(db: &Db, key: &str) -> Result<Option<UserLyrics>, String> {
    db.with(|conn| {
        use rusqlite::OptionalExtension;
        let row = conn
            .query_row(
                "SELECT text, offset_ms FROM lyrics_user WHERE track_key = ?1",
                [key],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
            )
            .optional()?;
        Ok(row.map(|(text, offset_ms)| UserLyrics { text, offset_ms }))
    })
}

fn save_user(db: &Db, key: &str, text: &str, offset_ms: i64) -> Result<(), String> {
    validate_user_input(text, offset_ms)?;
    if text.trim().is_empty() && offset_ms == 0 {
        return delete_user(db, key);
    }
    let now = now_secs();
    db.with(|conn| {
        conn.execute(
            "INSERT INTO lyrics_user (track_key, text, offset_ms, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(track_key) DO UPDATE SET
               text = excluded.text,
               offset_ms = excluded.offset_ms,
               updated_at = excluded.updated_at",
            rusqlite::params![key, text, offset_ms, now],
        )
        .map(|_| ())
    })
}

fn delete_user(db: &Db, key: &str) -> Result<(), String> {
    db.with(|conn| {
        conn.execute("DELETE FROM lyrics_user WHERE track_key = ?1", [key])
            .map(|_| ())
    })
}

async fn lrclib_json(url: &str) -> Result<Option<Value>, ApiError> {
    retry::run(HTTP_BUDGET, || async {
        let response = http()
            .get(url)
            .header("Accept", "application/json")
            .header("User-Agent", USER_AGENT)
            .send()
            .await
            .map_err(|err| ApiError::Network(err.to_string()))?;
        let status = response.status().as_u16();
        match status {
            200 => response
                .json::<Value>()
                .await
                .map(Some)
                .map_err(|err| ApiError::Parse(err.to_string())),
            404 => Ok(None),
            429 => {
                let hint = retry::retry_after(
                    response
                        .headers()
                        .get("retry-after")
                        .and_then(|value| value.to_str().ok()),
                );
                Err(ApiError::RateLimited(hint))
            }
            500..=599 => Err(ApiError::Server(status)),
            401 | 403 => Err(ApiError::Forbidden),
            other => Err(ApiError::Other(format!("lrclib ответил {other}"))),
        }
    })
    .await
}

async fn lrclib_lookup(track: &LyricsTrack) -> Result<Option<RawLyrics>, String> {
    let title = track.title.trim();
    let artist = track.artist.trim();
    if title.is_empty() || artist.is_empty() {
        return Ok(None);
    }
    let mut query = format!(
        "track_name={}&artist_name={}",
        urlencoding::encode(title),
        urlencoding::encode(artist)
    );
    if let Some(album) = track.album.as_deref().map(str::trim).filter(|a| !a.is_empty()) {
        query.push_str("&album_name=");
        query.push_str(&urlencoding::encode(album));
    }
    let duration_ms = track.duration_ms;

    if duration_ms > 0 {
        let secs = ((duration_ms as f64) / 1000.0).round() as u64;
        let url = format!("{LRCLIB_BASE}/get?{query}&duration={secs}");
        if let Some(value) = lrclib_json(&url).await.map_err(|err| err.to_string())? {
            let raw = parse_lrclib_item(&value).unwrap_or(RawLyrics {
                synced: None,
                plain: None,
                instrumental: false,
                duration_ms: None,
            });
            if usable_raw(&raw) {
                return Ok(Some(raw));
            }
        }
    }

    let url = format!("{LRCLIB_BASE}/get?{query}");
    if let Some(value) = lrclib_json(&url).await.map_err(|err| err.to_string())? {
        let raw = parse_lrclib_item(&value).unwrap_or(RawLyrics {
            synced: None,
            plain: None,
            instrumental: false,
            duration_ms: None,
        });
        if usable_raw(&raw) {
            return Ok(Some(raw));
        }
    }

    // поиск без точного длительности запрещен: кандидат принимается только ±2 с
    if duration_ms == 0 {
        return Ok(None);
    }
    let url = format!("{LRCLIB_BASE}/search?{query}");
    let Some(Value::Array(items)) = lrclib_json(&url).await.map_err(|err| err.to_string())? else {
        return Ok(None);
    };
    let candidates: Vec<RawLyrics> = items.iter().filter_map(parse_lrclib_item).collect();
    Ok(choose_search_candidate(&candidates, duration_ms))
}

#[tauri::command]
pub async fn lyrics_get(
    app: tauri::AppHandle,
    track: LyricsTrack,
) -> Result<Option<LyricsResult>, String> {
    let key = track_key(&track.source, track.track_id)?;
    let db = app.state::<Db>().inner().clone();
    let user = load_user(&db, &key)?;
    let offset_ms = user.as_ref().map_or(0, |item| item.offset_ms);
    if let Some(user) = user.filter(|item| !item.text.trim().is_empty()) {
        return Ok(Some(build_user_result(&key, &user.text, offset_ms)));
    }

    let now = now_secs();
    if let Some(entry) = load_cache(&db, &key)? {
        if cache_applies(&entry, track.duration_ms, now) {
            if entry.status == "hit" {
                if let Some(raw) = entry.payload.as_ref() {
                    return Ok(Some(build_provider_result(&key, raw, offset_ms)));
                }
            } else {
                return Ok(None);
            }
        }
    }

    let fetched = lrclib_lookup(&track).await?;
    match fetched {
        Some(raw) => {
            save_cache(&db, &key, Some(&raw), track.duration_ms, now)?;
            Ok(Some(build_provider_result(&key, &raw, offset_ms)))
        }
        None => {
            save_cache(&db, &key, None, track.duration_ms, now)?;
            Ok(None)
        }
    }
}

#[tauri::command]
pub fn lyrics_save_user(
    app: tauri::AppHandle,
    input: LyricsUserInput,
) -> Result<(), String> {
    validate_user_input(&input.text, input.offset_ms)?;
    let key = track_key(&input.source, input.track_id)?;
    let db = app.state::<Db>();
    save_user(&db, &key, &input.text, input.offset_ms)
}

#[tauri::command]
pub fn lyrics_clear_user(
    app: tauri::AppHandle,
    track_id: u64,
    source: String,
) -> Result<(), String> {
    let key = track_key(&source, track_id)?;
    let db = app.state::<Db>();
    delete_user(&db, &key)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db(name: &str) -> (std::path::PathBuf, Db) {
        let dir = std::env::temp_dir().join(format!("aether-lyrics-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let db = Db::open(&dir).unwrap();
        (dir, db)
    }

    #[test]
    fn lrc_parses_timestamps_fractions_and_multiple_times() {
        let text = "[ar:Artist]\n[00:01.5]first\n[00:10.05][00:20.123]repeat <00:20.500>tail\n[00:30]last\n";
        let lines = parse_lrc(text);
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0], LyricLine { time_ms: Some(1500), text: "first".into() });
        assert_eq!(lines[1], LyricLine { time_ms: Some(10_050), text: "repeat tail".into() });
        assert_eq!(lines[2], LyricLine { time_ms: Some(20_123), text: "repeat tail".into() });
        assert_eq!(lines[3], LyricLine { time_ms: Some(30_000), text: "last".into() });
    }

    #[test]
    fn plain_text_is_not_marked_synced_and_metadata_is_skipped() {
        let lines = parse_plain("line one\n\n  line two  \n");
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0], LyricLine { time_ms: None, text: "line one".into() });
        assert_eq!(lines[1], LyricLine { time_ms: None, text: "line two".into() });
        let (lines, synced) = parse_any_lyrics("[ar:X]\njust text\n");
        assert!(!synced);
        assert_eq!(lines.len(), 1);
        let (lines, synced) = parse_any_lyrics("[00:02.00]timed\n");
        assert!(synced);
        assert_eq!(lines[0].time_ms, Some(2000));
    }

    #[test]
    fn search_candidate_needs_duration_within_two_seconds() {
        let candidate = |duration_ms: u64, synced: Option<&str>, plain: Option<&str>| RawLyrics {
            synced: synced.map(str::to_string),
            plain: plain.map(str::to_string),
            instrumental: false,
            duration_ms: Some(duration_ms),
        };
        let items = vec![
            candidate(110_000, Some("[00:01.00]far"), None),
            candidate(100_000, None, Some("plain only")),
            candidate(101_900, Some("[00:01.00]near"), None),
        ];
        let chosen = choose_search_candidate(&items, 100_000).unwrap();
        assert_eq!(chosen.synced.as_deref(), Some("[00:01.00]near"));
        assert!(choose_search_candidate(&items[..2], 100_000).unwrap().synced.is_none());
        assert!(choose_search_candidate(&[candidate(103_000, Some("x"), None)], 100_000).is_none());
        assert!(choose_search_candidate(&items, 0).is_none());
    }

    #[test]
    fn provider_result_prefers_synced_and_falls_back_to_plain() {
        let key = "soundcloud:1";
        let raw = RawLyrics {
            synced: Some("[00:01.00]sync".into()),
            plain: Some("plain".into()),
            instrumental: false,
            duration_ms: Some(1000),
        };
        let result = build_provider_result(key, &raw, 500);
        assert!(result.synced);
        assert_eq!(result.lines[0].text, "sync");
        assert_eq!(result.offset_ms, 500);
        let plain = RawLyrics { synced: None, ..raw.clone() };
        let result = build_provider_result(key, &plain, 0);
        assert!(!result.synced);
        assert_eq!(result.lines[0].text, "plain");
        let instrumental = RawLyrics { synced: None, plain: None, instrumental: true, duration_ms: None };
        assert!(build_provider_result(key, &instrumental, 0).instrumental);
    }

    #[test]
    fn user_text_and_offset_are_validated_and_prioritized() {
        let (dir, db) = temp_db("user");
        let key = "soundcloud:7";
        assert!(validate_user_input(&"a".repeat(USER_TEXT_MAX_BYTES), 30_000).is_ok());
        assert!(validate_user_input(&"a".repeat(USER_TEXT_MAX_BYTES + 1), 0).is_err());
        assert!(validate_user_input("x", 30_001).is_err());
        assert!(validate_user_input("x", -30_001).is_err());
        save_user(&db, key, "[00:01.00]свой текст", 1500).unwrap();
        let loaded = load_user(&db, key).unwrap().unwrap();
        assert_eq!(loaded.text, "[00:01.00]свой текст");
        assert_eq!(loaded.offset_ms, 1500);
        let result = build_user_result(key, &loaded.text, loaded.offset_ms);
        assert!(result.synced);
        assert_eq!(result.source, "user");
        // сдвиг без своего текста тоже сохраняется отдельно
        save_user(&db, key, "", -2000).unwrap();
        let loaded = load_user(&db, key).unwrap().unwrap();
        assert_eq!(loaded.text, "");
        assert_eq!(loaded.offset_ms, -2000);
        // пустой текст и нулевой сдвиг удаляют запись
        save_user(&db, key, "", 0).unwrap();
        assert!(load_user(&db, key).unwrap().is_none());
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_keeps_negative_seven_days_and_invalidates_on_duration_change() {
        let (dir, db) = temp_db("cache");
        let key = "ytmusic:42";
        let now = 1_000_000;
        save_cache(&db, key, None, 200_000, now).unwrap();
        let entry = load_cache(&db, key).unwrap().unwrap();
        assert!(cache_applies(&entry, 200_000, now + 100));
        assert!(cache_applies(&entry, 202_000, now + 100));
        assert!(!cache_applies(&entry, 203_000, now + 100));
        assert!(!cache_applies(&entry, 200_000, now + NEGATIVE_TTL_SECS));
        let raw = RawLyrics {
            synced: Some("[00:01.00]x".into()),
            plain: None,
            instrumental: false,
            duration_ms: Some(200_000),
        };
        save_cache(&db, key, Some(&raw), 200_000, now).unwrap();
        let entry = load_cache(&db, key).unwrap().unwrap();
        assert_eq!(entry.status, "hit");
        assert!(cache_applies(&entry, 200_000, now + NEGATIVE_TTL_SECS * 10));
        assert!(!cache_applies(&entry, 205_000, now + 1000));
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn track_key_defaults_source_and_rejects_bad_chars() {
        assert_eq!(track_key("", 5).unwrap(), "soundcloud:5");
        assert_eq!(track_key("ytmusic", 5).unwrap(), "ytmusic:5");
        assert!(track_key("bad/source", 5).is_err());
        assert!(track_key(&"a".repeat(33), 5).is_err());
    }
}
