use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

// ключ позиции: раньше лежала в aether-position.json, теперь в kv
pub const POSITION_KEY: &str = "position";
const MIGRATED_KEY: &str = "migrated_from_json";
const DB_FILE: &str = "aether.db";

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS favorites (
    track_id INTEGER NOT NULL,
    position INTEGER PRIMARY KEY,
    data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS history (
    track_id INTEGER NOT NULL,
    position INTEGER PRIMARY KEY,
    data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS playlists (
    id TEXT PRIMARY KEY,
    position INTEGER NOT NULL,
    data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS playlist_tracks (
    playlist_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    track_id INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (playlist_id, position)
);
-- постоянная подсказка о доступности потока: без подписанных url и токенов
CREATE TABLE IF NOT EXISTS stream_availability (
    source TEXT NOT NULL,
    track_id INTEGER NOT NULL,
    quality TEXT NOT NULL,
    profile TEXT NOT NULL,
    status TEXT NOT NULL,
    origin TEXT,
    protocol TEXT,
    preset TEXT,
    error_class TEXT,
    checked_at INTEGER NOT NULL,
    valid_until INTEGER NOT NULL,
    probe_version INTEGER NOT NULL,
    last_error TEXT,
    copy_id INTEGER,
    copy_source TEXT,
    copy_external_id TEXT,
    copy_duration_ms INTEGER,
    copy_speed_ratio REAL,
    copy_checked_at INTEGER NOT NULL DEFAULT 0,
    copy_valid_until INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (source, track_id, quality)
);
-- очередь скробблов: снимок метаданных и сервиса, без токенов и ключей
CREATE TABLE IF NOT EXISTS scrobble_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service TEXT NOT NULL,
    account TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0,
    last_class TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS scrobble_queue_due
    ON scrobble_queue (service, account, retry_at);
-- лирика: кэш lrclib и пользовательский слой по ключу source:track_id
CREATE TABLE IF NOT EXISTS lyrics_cache (
    track_key TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    payload TEXT,
    duration_ms INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS lyrics_user (
    track_key TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    offset_ms INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);
-- журнал прослушиваний: upsert по id сессии проигрывания, без токенов
CREATE TABLE IF NOT EXISTS listening_events (
    id TEXT PRIMARY KEY,
    track_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    artist_id INTEGER,
    genre TEXT NOT NULL DEFAULT '',
    duration_ms INTEGER NOT NULL DEFAULT 0,
    played_ms INTEGER NOT NULL DEFAULT 0,
    end_reason TEXT NOT NULL DEFAULT '',
    context TEXT NOT NULL DEFAULT '',
    loop_count INTEGER NOT NULL DEFAULT 0,
    session TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS listening_events_started ON listening_events (started_at);
CREATE INDEX IF NOT EXISTS listening_events_track ON listening_events (track_id);
CREATE TABLE IF NOT EXISTS track_notes (
    track_id INTEGER PRIMARY KEY,
    note TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS search_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    query TEXT NOT NULL,
    normalized TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (kind, normalized)
);
"#;

// одно соединение под мьютексом: записи редкие, WAL и так сериализует писателей
#[derive(Clone)]
pub struct Db {
    conn: Arc<Mutex<Connection>>,
}

impl Db {
    pub fn open(dir: &Path) -> Result<Self, String> {
        std::fs::create_dir_all(dir).map_err(|e| format!("db: каталог: {e}"))?;
        let conn = Connection::open(dir.join(DB_FILE)).map_err(|e| format!("db: открытие: {e}"))?;
        // WAL: запись не блокирует чтение и не переписывает файл целиком
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(|e| format!("db: wal: {e}"))?;
        conn.pragma_update(None, "synchronous", "NORMAL")
            .map_err(|e| format!("db: synchronous: {e}"))?;
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(|e| format!("db: busy_timeout: {e}"))?;
        conn.execute_batch(SCHEMA).map_err(|e| format!("db: схема: {e}"))?;
        Ok(Self { conn: Arc::new(Mutex::new(conn)) })
    }

    pub fn with<T>(&self, f: impl FnOnce(&mut Connection) -> rusqlite::Result<T>) -> Result<T, String> {
        let mut conn = self.conn.lock().map_err(|_| "db: лок отравлен".to_string())?;
        f(&mut conn).map_err(|e| format!("db: {e}"))
    }

    pub fn kv_get(&self, key: &str) -> Result<Option<String>, String> {
        self.with(|conn| {
            conn.query_row("SELECT value FROM kv WHERE key = ?1", [key], |row| row.get(0))
                .optional()
        })
    }

    pub fn kv_set(&self, key: &str, value: &str) -> Result<(), String> {
        self.with(|conn| {
            conn.execute(
                "INSERT INTO kv (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [key, value],
            )
            .map(|_| ())
        })
    }

    pub fn kv_clear(&self) -> Result<(), String> {
        self.with(|conn| conn.execute("DELETE FROM kv", []).map(|_| ()))
    }

    pub fn meta_get(&self, key: &str) -> Result<Option<String>, String> {
        self.with(|conn| {
            conn.query_row("SELECT value FROM meta WHERE key = ?1", [key], |row| row.get(0))
                .optional()
        })
    }

    pub fn meta_set(&self, key: &str, value: &str) -> Result<(), String> {
        self.with(|conn| {
            conn.execute(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [key, value],
            )
            .map(|_| ())
        })
    }

    // первый старт на sqlite: переносим старые json-файлы, сами файлы не трогаем
    pub fn migrate_from_json(&self, dir: &Path) -> Result<(), String> {
        if self.meta_get(MIGRATED_KEY)?.is_some() {
            return Ok(());
        }
        if let Ok(raw) = std::fs::read_to_string(dir.join("aether-storage.json")) {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) {
                for (key, value) in map {
                    if let Some(text) = value.as_str() {
                        self.kv_set(&key, text)?;
                    }
                }
            }
        }
        if let Ok(raw) = std::fs::read_to_string(dir.join("aether-position.json")) {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) {
                if let Some(last) = map.get("last") {
                    self.kv_set(POSITION_KEY, &last.to_string())?;
                }
            }
        }
        self.meta_set(MIGRATED_KEY, "1")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("aether-db-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn kv_round_trip_and_clear() {
        let dir = temp_dir("kv");
        let db = Db::open(&dir).unwrap();
        assert_eq!(db.kv_get("aether-storage").unwrap(), None);
        db.kv_set("aether-storage", "{\"a\":1}").unwrap();
        db.kv_set("aether-storage", "{\"a\":2}").unwrap();
        assert_eq!(db.kv_get("aether-storage").unwrap().as_deref(), Some("{\"a\":2}"));
        db.kv_clear().unwrap();
        assert_eq!(db.kv_get("aether-storage").unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_legacy_json_files_once() {
        let dir = temp_dir("migrate");
        std::fs::write(
            dir.join("aether-storage.json"),
            r#"{"aether-storage":"{\"state\":{}}","other":"x"}"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("aether-position.json"),
            r#"{"last":{"position":12.5,"track_id":7}}"#,
        )
        .unwrap();

        let db = Db::open(&dir).unwrap();
        db.migrate_from_json(&dir).unwrap();

        assert_eq!(db.kv_get("aether-storage").unwrap().as_deref(), Some("{\"state\":{}}"));
        assert_eq!(db.kv_get("other").unwrap().as_deref(), Some("x"));
        let position = db.kv_get(POSITION_KEY).unwrap().unwrap();
        let parsed: Value = serde_json::from_str(&position).unwrap();
        assert_eq!(parsed["track_id"], 7);

        // повторный запуск ничего не перезаписывает
        db.kv_set("aether-storage", "new").unwrap();
        db.migrate_from_json(&dir).unwrap();
        assert_eq!(db.kv_get("aether-storage").unwrap().as_deref(), Some("new"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
