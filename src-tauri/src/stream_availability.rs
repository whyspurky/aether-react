use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::api::core::stream::{StreamError, StreamFail};
use crate::db::Db;

// версия правил зонда: меняется вместе с лестницей кандидатов
pub const PROBE_VERSION: i64 = 1;

// окончательные классы помним дольше сети; успешный поток живет до смены профиля
const TTL_DRM_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const TTL_GEO_MS: i64 = 24 * 60 * 60 * 1000;
const TTL_NO_FORMATS_MS: i64 = 24 * 60 * 60 * 1000;
const TTL_OK_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const TTL_COPY_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const ERROR_MAX_CHARS: usize = 160;

static STORE: OnceLock<Db> = OnceLock::new();

pub fn init(db: &Db) {
    let _ = STORE.set(db.clone());
}

fn store() -> Option<&'static Db> {
    STORE.get()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

fn fingerprint(value: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in value.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

// отпечаток окружения резолва без секретов: смена маршрута или client id
// делает старые подсказки невидимыми, но не удаляет их молча
fn profile() -> String {
    let proxy = match crate::api::core::http::effective_proxy() {
        Some(p) => format!(
            "{}:{}:{}:{}",
            p.kind,
            p.host,
            p.port,
            if p.username.is_empty() { 0 } else { 1 }
        ),
        None => "none".to_string(),
    };
    // действующий client id: парный из сессии, свой из настроек или встроенный
    let client = format!("{:x}", fingerprint(&crate::api::soundcloud::client_id()));
    let auth = crate::api::soundcloud::client::auth_alive();
    let bypass = crate::bypass::is_bypass_active();
    let net = crate::api::core::http::net_generation();
    let auth_gen = crate::api::soundcloud::client::auth_generation();
    format!(
        "v{PROBE_VERSION}|{proxy}|c{client}|a{}|b{}|n{net}|g{auth_gen}",
        if auth { 1 } else { 0 },
        if bypass { 1 } else { 0 }
    )
}

// в last_error не должно остаться подписанного url или токена из текста ошибки
fn sanitize_error(message: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    for line in message.lines() {
        let lower = line.to_ascii_lowercase();
        let dangerous = lower.contains("://")
            || lower.contains("track_authorization")
            || lower.contains("client_id=")
            || lower.contains("token=")
            || lower.contains("www.");
        if dangerous {
            parts.push("<url>".into());
        } else {
            parts.push(line.trim().to_string());
        }
    }
    let joined = parts.join(" ");
    joined.trim().chars().take(ERROR_MAX_CHARS).collect()
}

fn fatal_of(fail: StreamFail) -> Option<(&'static str, i64)> {
    match fail {
        StreamFail::Encrypted => Some(("drm", TTL_DRM_MS)),
        StreamFail::Geo => Some(("geo", TTL_GEO_MS)),
        StreamFail::NoFormats => Some(("no_formats", TTL_NO_FORMATS_MS)),
        // сеть и капча не свойство трека: фатальным не запоминаем
        StreamFail::Blocked | StreamFail::Unavailable | StreamFail::PreviewOnly => None,
    }
}

pub fn fail_of_class(class: Option<&str>) -> Option<StreamFail> {
    match class {
        Some("drm") => Some(StreamFail::Encrypted),
        Some("geo") => Some(StreamFail::Geo),
        Some("no_formats") => Some(StreamFail::NoFormats),
        _ => None,
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamRecord {
    pub status: String,
    pub origin: Option<String>,
    pub protocol: Option<String>,
    pub preset: Option<String>,
    pub error_class: Option<String>,
    pub checked_at: i64,
    pub valid_until: i64,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyRecord {
    pub id: u64,
    pub source: String,
    pub external_id: Option<String>,
    pub duration_ms: Option<u64>,
    pub speed_ratio: Option<f64>,
    pub checked_at: i64,
    pub valid_until: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailabilityPeek {
    pub stream: Option<StreamRecord>,
    pub copy: Option<CopyRecord>,
}

fn prune(conn: &Connection, now: i64) -> rusqlite::Result<()> {
    conn.execute(
        "DELETE FROM stream_availability WHERE valid_until <= ?1 AND copy_valid_until <= ?1",
        params![now],
    )
    .map(|_| ())
}

fn lookup_stream_in(
    db: &Db,
    profile: &str,
    now: i64,
    source: &str,
    track_id: u64,
    quality: &str,
) -> Option<StreamRecord> {
    let result = db.with(|conn| {
        conn.query_row(
            "SELECT status, origin, protocol, preset, error_class, checked_at, valid_until, last_error
             FROM stream_availability
             WHERE source = ?1 AND track_id = ?2 AND quality = ?3
               AND profile = ?4 AND probe_version = ?5
               AND valid_until > ?6 AND status IN ('ok', 'unavailable')",
            params![source, track_id as i64, quality, profile, PROBE_VERSION, now],
            |row| {
                Ok(StreamRecord {
                    status: row.get(0)?,
                    origin: row.get(1)?,
                    protocol: row.get(2)?,
                    preset: row.get(3)?,
                    error_class: row.get(4)?,
                    checked_at: row.get(5)?,
                    valid_until: row.get(6)?,
                    last_error: row.get(7)?,
                })
            },
        )
        .optional()
    });
    match result {
        Ok(record) => record,
        Err(err) => {
            log::warn!("[availability] чтение потока: {err}");
            None
        }
    }
}

fn lookup_copy_in(
    db: &Db,
    profile: &str,
    now: i64,
    source: &str,
    track_id: u64,
) -> Option<CopyRecord> {
    let result = db.with(|conn| {
        conn.query_row(
            "SELECT copy_id, copy_source, copy_external_id, copy_duration_ms,
                    copy_speed_ratio, copy_checked_at, copy_valid_until
             FROM stream_availability
             WHERE source = ?1 AND track_id = ?2 AND profile = ?3 AND probe_version = ?4
               AND copy_id IS NOT NULL AND copy_valid_until > ?5
             ORDER BY copy_checked_at DESC LIMIT 1",
            params![source, track_id as i64, profile, PROBE_VERSION, now],
            |row| {
                let id: i64 = row.get(0)?;
                let duration: Option<i64> = row.get(3)?;
                Ok(CopyRecord {
                    id: id.max(0) as u64,
                    source: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    external_id: row.get(2)?,
                    duration_ms: duration.filter(|ms| *ms > 0).map(|ms| ms as u64),
                    speed_ratio: row.get(4)?,
                    checked_at: row.get(5)?,
                    valid_until: row.get(6)?,
                })
            },
        )
        .optional()
    });
    match result {
        Ok(record) => record,
        Err(err) => {
            log::warn!("[availability] чтение копии: {err}");
            None
        }
    }
}

// успех всегда перезаписывает старую подсказку; при смене профиля старые
// поля копии тоже к нему относились и сбрасываются
fn record_ok_in(
    db: &Db,
    profile: &str,
    now: i64,
    source: &str,
    track_id: u64,
    quality: &str,
    origin: &str,
    protocol: &str,
    preset: &str,
) -> Result<(), String> {
    db.with(|conn| {
        let tx = conn.transaction()?;
        let existing: Option<(String, i64)> = tx
            .query_row(
                "SELECT profile, probe_version FROM stream_availability
                 WHERE source = ?1 AND track_id = ?2 AND quality = ?3",
                params![source, track_id as i64, quality],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let valid_until = now + TTL_OK_MS;
        match existing {
            Some((old_profile, old_version)) if old_profile == profile && old_version == PROBE_VERSION => {
                tx.execute(
                    "UPDATE stream_availability
                     SET status = 'ok', origin = ?1, protocol = ?2, preset = ?3,
                         error_class = NULL, last_error = NULL, checked_at = ?4, valid_until = ?5
                     WHERE source = ?6 AND track_id = ?7 AND quality = ?8",
                    params![origin, protocol, preset, now, valid_until, source, track_id as i64, quality],
                )?;
            }
            Some(_) => {
                tx.execute(
                    "UPDATE stream_availability
                     SET profile = ?1, probe_version = ?2, status = 'ok',
                         origin = ?3, protocol = ?4, preset = ?5, error_class = NULL, last_error = NULL,
                         checked_at = ?6, valid_until = ?7,
                         copy_id = NULL, copy_source = NULL, copy_external_id = NULL,
                         copy_duration_ms = NULL, copy_speed_ratio = NULL,
                         copy_checked_at = 0, copy_valid_until = 0
                     WHERE source = ?8 AND track_id = ?9 AND quality = ?10",
                    params![profile, PROBE_VERSION, origin, protocol, preset, now, valid_until, source, track_id as i64, quality],
                )?;
            }
            None => {
                tx.execute(
                    "INSERT INTO stream_availability
                     (source, track_id, quality, profile, status, origin, protocol, preset,
                      error_class, checked_at, valid_until, probe_version, last_error)
                     VALUES (?1, ?2, ?3, ?4, 'ok', ?5, ?6, ?7, NULL, ?8, ?9, ?10, NULL)",
                    params![source, track_id as i64, quality, profile, origin, protocol, preset, now, valid_until, PROBE_VERSION],
                )?;
            }
        }
        prune(&tx, now)?;
        tx.commit()
    })
}

// отказ более старого зонда не затирает более свежее знание; suspect не знание,
// а метка сомнения, её можно заменить результатом любого зонда
fn record_unavailable_in(
    db: &Db,
    profile: &str,
    now: i64,
    started_at: i64,
    source: &str,
    track_id: u64,
    quality: &str,
    error: &StreamError,
) -> Result<(), String> {
    let Some((class, ttl)) = fatal_of(error.fail) else {
        return Ok(());
    };
    let valid_until = now + ttl;
    let last_error = sanitize_error(&error.message);
    db.with(|conn| {
        let tx = conn.transaction()?;
        let existing: Option<(String, i64, i64, String)> = tx
            .query_row(
                "SELECT profile, probe_version, checked_at, status FROM stream_availability
                 WHERE source = ?1 AND track_id = ?2 AND quality = ?3",
                params![source, track_id as i64, quality],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;
        let write = match &existing {
            None => true,
            Some((old_profile, old_version, checked_at, status)) => {
                old_profile != profile
                    || *old_version != PROBE_VERSION
                    || *checked_at <= started_at
                    || status == "suspect"
            }
        };
        if write {
            match existing {
                None => {
                    tx.execute(
                        "INSERT INTO stream_availability
                         (source, track_id, quality, profile, status, origin, protocol, preset,
                          error_class, checked_at, valid_until, probe_version, last_error)
                         VALUES (?1, ?2, ?3, ?4, 'unavailable', NULL, NULL, NULL, ?5, ?6, ?7, ?8, ?9)",
                        params![source, track_id as i64, quality, profile, class, started_at, valid_until, PROBE_VERSION, last_error],
                    )?;
                }
                Some((old_profile, old_version, _, _)) if old_profile == profile && old_version == PROBE_VERSION => {
                    tx.execute(
                        "UPDATE stream_availability
                         SET status = 'unavailable', origin = NULL, protocol = NULL, preset = NULL,
                             error_class = ?1, last_error = ?2, checked_at = ?3, valid_until = ?4
                         WHERE source = ?5 AND track_id = ?6 AND quality = ?7",
                        params![class, last_error, started_at, valid_until, source, track_id as i64, quality],
                    )?;
                }
                Some(_) => {
                    tx.execute(
                        "UPDATE stream_availability
                         SET profile = ?1, probe_version = ?2, status = 'unavailable',
                             origin = NULL, protocol = NULL, preset = NULL,
                             error_class = ?3, last_error = ?4, checked_at = ?5, valid_until = ?6,
                             copy_id = NULL, copy_source = NULL, copy_external_id = NULL,
                             copy_duration_ms = NULL, copy_speed_ratio = NULL,
                             copy_checked_at = 0, copy_valid_until = 0
                         WHERE source = ?7 AND track_id = ?8 AND quality = ?9",
                        params![profile, PROBE_VERSION, class, last_error, started_at, valid_until, source, track_id as i64, quality],
                    )?;
                }
            }
        }
        prune(&tx, now)?;
        tx.commit()
    })
}

// живой отказ помечает запись сомнительной: она больше не подсказка, но
// причина остается в строке до следующего удачного или полного зонда
fn mark_suspect_in(
    db: &Db,
    profile: &str,
    started_at: i64,
    source: &str,
    track_id: u64,
    quality: &str,
    message: &str,
) -> Result<(), String> {
    db.with(|conn| {
        let tx = conn.transaction()?;
        let existing: Option<(String, i64, i64, String)> = tx
            .query_row(
                "SELECT profile, probe_version, checked_at, status FROM stream_availability
                 WHERE source = ?1 AND track_id = ?2 AND quality = ?3",
                params![source, track_id as i64, quality],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;
        if let Some((old_profile, old_version, checked_at, status)) = existing {
            if old_profile == profile
                && old_version == PROBE_VERSION
                && checked_at <= started_at
                && status != "suspect"
            {
                tx.execute(
                    "UPDATE stream_availability
                     SET status = 'suspect', valid_until = 0, last_error = ?1
                     WHERE source = ?2 AND track_id = ?3 AND quality = ?4",
                    params![sanitize_error(message), source, track_id as i64, quality],
                )?;
            }
        }
        tx.commit()
    })
}

// копия одна на трек: строка другого качества теряет старую копию; строка
// с другим профилем сбрасывает и знание о потоке, чтобы оно не стало валидным
fn set_copy_in(
    db: &Db,
    profile: &str,
    now: i64,
    source: &str,
    track_id: u64,
    copy_id: u64,
    copy_source: &str,
    copy_external_id: Option<&str>,
    copy_duration_ms: Option<u64>,
    copy_speed_ratio: Option<f64>,
    quality: &str,
) -> Result<(), String> {
    db.with(|conn| {
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE stream_availability
             SET copy_id = NULL, copy_source = NULL, copy_external_id = NULL,
                 copy_duration_ms = NULL, copy_speed_ratio = NULL,
                 copy_checked_at = 0, copy_valid_until = 0
             WHERE source = ?1 AND track_id = ?2 AND quality <> ?3",
            params![source, track_id as i64, quality],
        )?;
        let existing: Option<(String, i64)> = tx
            .query_row(
                "SELECT profile, probe_version FROM stream_availability
                 WHERE source = ?1 AND track_id = ?2 AND quality = ?3",
                params![source, track_id as i64, quality],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let copy_valid_until = now + TTL_COPY_MS;
        let duration = copy_duration_ms.map(|ms| ms as i64);
        match existing {
            Some((old_profile, old_version)) if old_profile == profile && old_version == PROBE_VERSION => {
                tx.execute(
                    "UPDATE stream_availability
                     SET copy_id = ?1, copy_source = ?2, copy_external_id = ?3,
                         copy_duration_ms = ?4, copy_speed_ratio = ?5,
                         copy_checked_at = ?6, copy_valid_until = ?7
                     WHERE source = ?8 AND track_id = ?9 AND quality = ?10",
                    params![copy_id as i64, copy_source, copy_external_id, duration, copy_speed_ratio, now, copy_valid_until, source, track_id as i64, quality],
                )?;
            }
            Some(_) => {
                tx.execute(
                    "UPDATE stream_availability
                     SET profile = ?1, probe_version = ?2, status = 'unknown',
                         origin = NULL, protocol = NULL, preset = NULL, error_class = NULL,
                         last_error = NULL, checked_at = 0, valid_until = 0,
                         copy_id = ?3, copy_source = ?4, copy_external_id = ?5,
                         copy_duration_ms = ?6, copy_speed_ratio = ?7,
                         copy_checked_at = ?8, copy_valid_until = ?9
                     WHERE source = ?10 AND track_id = ?11 AND quality = ?12",
                    params![profile, PROBE_VERSION, copy_id as i64, copy_source, copy_external_id, duration, copy_speed_ratio, now, copy_valid_until, source, track_id as i64, quality],
                )?;
            }
            None => {
                tx.execute(
                    "INSERT INTO stream_availability
                     (source, track_id, quality, profile, status, checked_at, valid_until, probe_version,
                      copy_id, copy_source, copy_external_id, copy_duration_ms, copy_speed_ratio,
                      copy_checked_at, copy_valid_until)
                     VALUES (?1, ?2, ?3, ?4, 'unknown', 0, 0, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                    params![source, track_id as i64, quality, profile, PROBE_VERSION, copy_id as i64, copy_source, copy_external_id, duration, copy_speed_ratio, now, copy_valid_until],
                )?;
            }
        }
        prune(&tx, now)?;
        tx.commit()
    })
}

fn forget_copy_in(db: &Db, source: &str, track_id: u64) -> Result<(), String> {
    db.with(|conn| {
        conn.execute(
            "UPDATE stream_availability
             SET copy_id = NULL, copy_source = NULL, copy_external_id = NULL,
                 copy_duration_ms = NULL, copy_speed_ratio = NULL,
                 copy_checked_at = 0, copy_valid_until = 0
             WHERE source = ?1 AND track_id = ?2",
            params![source, track_id as i64],
        )
        .map(|_| ())
    })
}

// обёртки для рабочего кода: база и текущее окружение берутся из инициализации

pub fn lookup_stream(source: &str, track_id: u64, quality: &str) -> Option<StreamRecord> {
    lookup_stream_in(store()?, &profile(), now_ms(), source, track_id, quality)
}

pub fn lookup_copy(source: &str, track_id: u64) -> Option<CopyRecord> {
    lookup_copy_in(store()?, &profile(), now_ms(), source, track_id)
}

pub fn record_ok(
    source: &str,
    track_id: u64,
    quality: &str,
    origin: &str,
    protocol: &str,
    preset: &str,
) {
    let Some(db) = store() else {
        return;
    };
    if let Err(err) = record_ok_in(db, &profile(), now_ms(), source, track_id, quality, origin, protocol, preset) {
        log::warn!("[availability] запись ok {track_id}: {err}");
    }
}

pub fn record_unavailable(
    source: &str,
    track_id: u64,
    quality: &str,
    started_at: i64,
    error: &StreamError,
) {
    let Some(db) = store() else {
        return;
    };
    if let Err(err) = record_unavailable_in(
        db,
        &profile(),
        now_ms(),
        started_at,
        source,
        track_id,
        quality,
        error,
    ) {
        log::warn!("[availability] запись отказа {track_id}: {err}");
    }
}

pub fn mark_suspect(
    source: &str,
    track_id: u64,
    quality: &str,
    started_at: i64,
    message: &str,
) {
    let Some(db) = store() else {
        return;
    };
    if let Err(err) = mark_suspect_in(
        db,
        &profile(),
        started_at,
        source,
        track_id,
        quality,
        message,
    ) {
        log::warn!("[availability] отметка сомнения {track_id}: {err}");
    }
}

pub fn started_at_ms() -> i64 {
    now_ms()
}

// ручное обновление yt-dlp: старые классы доступности могли зависеть от его версии
pub fn clear_all() {
    let Some(db) = store() else {
        return;
    };
    if let Err(err) = db.with(|conn| conn.execute("DELETE FROM stream_availability", []).map(|_| ())) {
        log::warn!("[availability] очистка: {err}");
    }
}

// команды фронту: копии ищутся без привязки к качеству, поэтому пишутся в строку best

#[tauri::command]
pub fn stream_availability_peek(track_id: u64, source: String, quality: String) -> AvailabilityPeek {
    AvailabilityPeek {
        stream: lookup_stream(&source, track_id, &quality),
        copy: lookup_copy(&source, track_id),
    }
}

#[tauri::command]
pub fn stream_availability_set_copy(
    track_id: u64,
    source: String,
    copy_id: u64,
    copy_source: String,
    copy_external_id: Option<String>,
    copy_duration_ms: Option<u64>,
    copy_speed_ratio: Option<f64>,
) -> Result<(), String> {
    let db = store().ok_or_else(|| "кэш доступности не инициализирован".to_string())?;
    set_copy_in(
        db,
        &profile(),
        now_ms(),
        &source,
        track_id,
        copy_id,
        &copy_source,
        copy_external_id.as_deref(),
        copy_duration_ms,
        copy_speed_ratio.filter(|ratio| ratio.is_finite() && *ratio > 0.0),
        "best",
    )
}

#[tauri::command]
pub fn stream_availability_forget_copy(track_id: u64) -> Result<(), String> {
    let db = store().ok_or_else(|| "кэш доступности не инициализирован".to_string())?;
    let source = crate::api::core::source::Source::from_track_id(track_id).as_str();
    forget_copy_in(db, source, track_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db(name: &str) -> (std::path::PathBuf, Db) {
        let dir = std::env::temp_dir().join(format!(
            "aether-availability-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = Db::open(&dir).unwrap();
        (dir, db)
    }

    fn cleanup(dir: std::path::PathBuf, db: Db) {
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fatal_classes_expire_by_their_ttl() {
        let (dir, db) = temp_db("ttl");
        let now = 1_000_000;
        let drm = StreamError::encrypted("deprecated encrypted hls");
        record_unavailable_in(&db, "p", now, now, "soundcloud", 1, "best", &drm).unwrap();
        let hit = lookup_stream_in(&db, "p", now, "soundcloud", 1, "best").expect("drm записан");
        assert_eq!(hit.status, "unavailable");
        assert_eq!(hit.error_class.as_deref(), Some("drm"));
        assert!(lookup_stream_in(&db, "p", now + TTL_DRM_MS - 1, "soundcloud", 1, "best").is_some());
        assert!(lookup_stream_in(&db, "p", now + TTL_DRM_MS, "soundcloud", 1, "best").is_none());

        let geo = StreamError::geo("недоступен в регионе");
        record_unavailable_in(&db, "p", now, now, "soundcloud", 2, "best", &geo).unwrap();
        assert!(lookup_stream_in(&db, "p", now + TTL_GEO_MS - 1, "soundcloud", 2, "best").is_some());
        assert!(lookup_stream_in(&db, "p", now + TTL_GEO_MS, "soundcloud", 2, "best").is_none());
        cleanup(dir, db);
    }

    #[test]
    fn network_and_captcha_are_not_cached_as_fatal() {
        let (dir, db) = temp_db("network");
        let now = 1_000_000;
        for (id, error) in [
            (1u64, StreamError::other("timeout")),
            (2u64, StreamError::new(StreamFail::Blocked, "captcha")),
            (3u64, StreamError::new(StreamFail::Unavailable, "502")),
        ] {
            record_unavailable_in(&db, "p", now, now, "soundcloud", id, "best", &error).unwrap();
            assert!(lookup_stream_in(&db, "p", now, "soundcloud", id, "best").is_none());
        }
        let rows: i64 = db
            .with(|conn| conn.query_row("SELECT COUNT(*) FROM stream_availability", [], |row| row.get(0)))
            .unwrap();
        assert_eq!(rows, 0);
        cleanup(dir, db);
    }

    #[test]
    fn older_probe_does_not_override_newer_knowledge() {
        let (dir, db) = temp_db("guard");
        let now = 2_000;
        record_ok_in(&db, "p", now, "soundcloud", 5, "best", "primary", "hls", "aac_160k").unwrap();
        let drm = StreamError::encrypted("encrypted hls");
        record_unavailable_in(&db, "p", now + 100, now - 50, "soundcloud", 5, "best", &drm).unwrap();
        let kept = lookup_stream_in(&db, "p", now + 100, "soundcloud", 5, "best").unwrap();
        assert_eq!(kept.status, "ok");
        assert_eq!(kept.origin.as_deref(), Some("primary"));
        assert_eq!(kept.protocol.as_deref(), Some("hls"));

        // зонд, начатый не раньше записи, отказ уже перезаписывает
        record_unavailable_in(&db, "p", now + 200, now + 10, "soundcloud", 5, "best", &drm).unwrap();
        let failed = lookup_stream_in(&db, "p", now + 200, "soundcloud", 5, "best").unwrap();
        assert_eq!(failed.status, "unavailable");
        assert_eq!(failed.error_class.as_deref(), Some("drm"));

        // успех всегда важнее старого отказа
        record_ok_in(&db, "p", now + 300, "soundcloud", 5, "best", "anon", "progressive", "mp3").unwrap();
        let ok = lookup_stream_in(&db, "p", now + 300, "soundcloud", 5, "best").unwrap();
        assert_eq!(ok.status, "ok");
        assert!(ok.error_class.is_none());
        cleanup(dir, db);
    }

    #[test]
    fn live_failure_marks_record_suspect_and_invalidates_it() {
        let (dir, db) = temp_db("suspect");
        let now = 3_000;
        record_ok_in(&db, "p", now, "soundcloud", 7, "best", "primary", "hls", "aac_160k").unwrap();
        mark_suspect_in(&db, "p", now, "soundcloud", 7, "best", "timeout").unwrap();
        assert!(lookup_stream_in(&db, "p", now + 10, "soundcloud", 7, "best").is_none());
        let (status, _last_error): (String, Option<String>) = db
            .with(|conn| {
                conn.query_row(
                    "SELECT status, last_error FROM stream_availability
                     WHERE source = 'soundcloud' AND track_id = 7 AND quality = 'best'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
            })
            .unwrap();
        assert_eq!(status, "suspect");

        // сомнение не знание: новый результат замещает его
        let drm = StreamError::encrypted("encrypted hls");
        record_unavailable_in(&db, "p", now + 20, now - 10, "soundcloud", 7, "best", &drm).unwrap();
        let fatal = lookup_stream_in(&db, "p", now + 20, "soundcloud", 7, "best").unwrap();
        assert_eq!(fatal.status, "unavailable");
        cleanup(dir, db);
    }

    #[test]
    fn late_failure_does_not_mark_newer_ok_suspect() {
        let (dir, db) = temp_db("suspect-stale");
        let now = 3_500;
        record_ok_in(&db, "p", now + 100, "soundcloud", 8, "best", "primary", "hls", "aac_160k").unwrap();
        mark_suspect_in(&db, "p", now, "soundcloud", 8, "best", "old stream failed").unwrap();
        let row = lookup_stream_in(&db, "p", now + 100, "soundcloud", 8, "best")
            .expect("свежая запись должна остаться");
        assert_eq!(row.status, "ok");

        mark_suspect_in(&db, "p", now + 100, "soundcloud", 8, "best", "same probe failed").unwrap();
        assert!(lookup_stream_in(&db, "p", now + 100, "soundcloud", 8, "best").is_none());
        cleanup(dir, db);
    }

    #[test]
    fn copy_is_shared_across_qualities_and_forgotten_after_rejection() {
        let (dir, db) = temp_db("copy");
        let now = 4_000;
        set_copy_in(&db, "p", now, "soundcloud", 9, 99, "ytmusic", Some("vid"), Some(180_000), Some(1.05), "best").unwrap();
        let copy = lookup_copy_in(&db, "p", now, "soundcloud", 9).unwrap();
        assert_eq!(copy.id, 99);
        assert_eq!(copy.source, "ytmusic");
        assert_eq!(copy.external_id.as_deref(), Some("vid"));
        assert_eq!(copy.duration_ms, Some(180_000));
        assert_eq!(copy.speed_ratio, Some(1.05));
        assert!(lookup_copy_in(&db, "p", now + TTL_COPY_MS, "soundcloud", 9).is_none());

        // запись результата потока не должна терять копию
        record_ok_in(&db, "p", now + 5, "soundcloud", 9, "best", "primary", "hls", "aac_160k").unwrap();
        assert_eq!(lookup_copy_in(&db, "p", now + 5, "soundcloud", 9).unwrap().id, 99);

        // новая копия в другом качестве заменяет старую, а не плодит две
        set_copy_in(&db, "p", now + 10, "soundcloud", 9, 100, "soundcloud", None, Some(181_000), None, "low").unwrap();
        let replaced = lookup_copy_in(&db, "p", now + 10, "soundcloud", 9).unwrap();
        assert_eq!(replaced.id, 100);
        assert_eq!(replaced.source, "soundcloud");
        let best_copy: Option<i64> = db
            .with(|conn| {
                conn.query_row(
                    "SELECT copy_id FROM stream_availability
                     WHERE source = 'soundcloud' AND track_id = 9 AND quality = 'best'",
                    [],
                    |row| row.get(0),
                )
            })
            .unwrap();
        assert!(best_copy.is_none());

        forget_copy_in(&db, "soundcloud", 9).unwrap();
        assert!(lookup_copy_in(&db, "p", now + 11, "soundcloud", 9).is_none());
        cleanup(dir, db);
    }

    #[test]
    fn profile_change_hides_old_knowledge_and_resets_copy() {
        let (dir, db) = temp_db("profile");
        let now = 5_000;
        record_ok_in(&db, "p1", now, "soundcloud", 11, "best", "primary", "hls", "aac_160k").unwrap();
        set_copy_in(&db, "p1", now, "soundcloud", 11, 111, "soundcloud", None, None, None, "best").unwrap();
        assert!(lookup_stream_in(&db, "p2", now, "soundcloud", 11, "best").is_none());
        assert!(lookup_copy_in(&db, "p2", now, "soundcloud", 11).is_none());

        record_ok_in(&db, "p2", now + 1, "soundcloud", 11, "best", "anon", "hls", "aac_64k").unwrap();
        assert!(lookup_copy_in(&db, "p2", now + 1, "soundcloud", 11).is_none());
        let row = lookup_stream_in(&db, "p2", now + 1, "soundcloud", 11, "best").unwrap();
        assert_eq!(row.origin.as_deref(), Some("anon"));
        cleanup(dir, db);
    }

    #[test]
    fn quality_and_source_are_part_of_the_key() {
        let (dir, db) = temp_db("keys");
        let now = 6_000;
        let drm = StreamError::encrypted("encrypted hls");
        record_unavailable_in(&db, "p", now, now, "soundcloud", 13, "best", &drm).unwrap();
        assert!(lookup_stream_in(&db, "p", now, "soundcloud", 13, "low").is_none());
        assert!(lookup_stream_in(&db, "p", now, "ytmusic", 13, "best").is_none());
        record_ok_in(&db, "p", now, "soundcloud", 13, "low", "anon", "progressive", "mp3").unwrap();
        assert!(lookup_stream_in(&db, "p", now, "soundcloud", 13, "best").unwrap().status == "unavailable");
        assert!(lookup_stream_in(&db, "p", now, "soundcloud", 13, "low").unwrap().status == "ok");
        cleanup(dir, db);
    }

    #[test]
    fn secrets_are_not_stored_in_last_error() {
        let (dir, db) = temp_db("secrets");
        let now = 7_000;
        let error = StreamError::encrypted(
            "failed https://cdn.example/audio?Expires=1&Signature=secret\n\
             track_authorization=abc-secret\nplain reason",
        );
        record_unavailable_in(&db, "p", now, now, "soundcloud", 15, "best", &error).unwrap();
        let stored: Option<String> = db
            .with(|conn| {
                conn.query_row(
                    "SELECT last_error FROM stream_availability
                     WHERE source = 'soundcloud' AND track_id = 15 AND quality = 'best'",
                    [],
                    |row| row.get(0),
                )
            })
            .unwrap();
        let stored = stored.expect("причина сохранена");
        assert!(!stored.contains("secret"), "секрет в записи: {stored}");
        assert!(!stored.contains("http"), "url в записи: {stored}");
        assert!(!stored.contains("track_authorization"));
        assert!(stored.contains("<url>"));
        assert!(stored.contains("plain reason"));
        assert!(stored.chars().count() <= ERROR_MAX_CHARS);
        cleanup(dir, db);
    }

    #[test]
    fn broken_rows_do_not_break_lookup() {
        let (dir, db) = temp_db("broken");
        let now = 8_000;
        db.with(|conn| {
            conn.execute(
                "INSERT INTO stream_availability
                 (source, track_id, quality, profile, status, checked_at, valid_until, probe_version)
                 VALUES ('soundcloud', 17, 'best', 'p', 'weird', ?1, ?2, ?3)",
                params![now, now + 1000, PROBE_VERSION],
            )?;
            conn.execute(
                "INSERT INTO stream_availability
                 (source, track_id, quality, profile, status, checked_at, valid_until, probe_version,
                  copy_id, copy_source, copy_checked_at, copy_valid_until)
                 VALUES ('soundcloud', 18, 'best', 'p', 'ok', ?1, ?2, ?3, NULL, NULL, 0, 0)",
                params![now, now + 1000, PROBE_VERSION],
            )?;
            conn.execute(
                "INSERT INTO stream_availability
                 (source, track_id, quality, profile, status, checked_at, valid_until, probe_version)
                 VALUES ('soundcloud', 19, 'best', 'p', 'ok', ?1, ?2, ?3)",
                params![now, now + 1000, PROBE_VERSION],
            )?;
            Ok(())
        })
        .unwrap();
        assert!(lookup_stream_in(&db, "p", now, "soundcloud", 17, "best").is_none());
        assert!(lookup_stream_in(&db, "p", now, "soundcloud", 18, "best").is_some());
        assert!(lookup_copy_in(&db, "p", now, "soundcloud", 18).is_none());
        let row = lookup_stream_in(&db, "p", now, "soundcloud", 19, "best").unwrap();
        assert_eq!(row.status, "ok");
        assert!(row.origin.is_none());
        assert!(row.error_class.is_none());
        cleanup(dir, db);
    }

    #[test]
    fn migration_adds_table_to_existing_db_and_keeps_rows_on_reopen() {
        let dir = std::env::temp_dir().join(format!(
            "aether-availability-migrate-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        {
            // старая база без таблицы доступности
            let conn = Connection::open(dir.join("aether.db")).unwrap();
            conn.execute_batch(
                "CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO kv VALUES ('aether-storage', '{}');",
            )
            .unwrap();
        }
        let now = 9_000;
        {
            let db = Db::open(&dir).unwrap();
            assert_eq!(db.kv_get("aether-storage").unwrap().as_deref(), Some("{}"));
            let drm = StreamError::encrypted("encrypted hls");
            record_unavailable_in(&db, "p", now, now, "soundcloud", 21, "best", &drm).unwrap();
            set_copy_in(&db, "p", now, "soundcloud", 21, 121, "soundcloud", None, Some(150_000), None, "best").unwrap();
            // откат = удалить кэш-таблицу и открыть базу заново
            db.with(|conn| conn.execute("DROP TABLE stream_availability", []).map(|_| ())).unwrap();
        }
        {
            let db = Db::open(&dir).unwrap();
            assert!(lookup_stream_in(&db, "p", now, "soundcloud", 21, "best").is_none());
            assert!(lookup_copy_in(&db, "p", now, "soundcloud", 21).is_none());
            record_ok_in(&db, "p", now, "soundcloud", 21, "best", "primary", "hls", "aac_160k").unwrap();
        }
        {
            let db = Db::open(&dir).unwrap();
            let row = lookup_stream_in(&db, "p", now, "soundcloud", 21, "best").unwrap();
            assert_eq!(row.status, "ok");
            drop(db);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
