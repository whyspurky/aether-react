use std::collections::HashMap;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::api::soundcloud::slim_track_changed;
use crate::db::Db;

pub const LIBRARY_VERSION: u64 = 1;

const LIBRARY_FILE: &str = "aether-library.json";
const LIBRARY_KEY: &str = "snapshot";
const LEGACY_FILE: &str = "aether-storage.json";
const LEGACY_KEY: &str = "aether-storage";
const MIGRATED_KEY: &str = "library_migrated";
// сколько записей истории держим, как в store/slices/library.ts
const HISTORY_MAX: usize = 200;

#[derive(Debug, Clone, Default)]
pub struct LibrarySnapshot {
    pub favorites: Vec<Value>,
    pub history: Vec<Value>,
    pub playlists: Vec<Value>,
}

impl LibrarySnapshot {
    pub fn from_value(value: &Value) -> Self {
        let array = |key: &str| {
            value
                .get(key)
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        };

        Self {
            favorites: array("favorites"),
            history: array("history"),
            playlists: array("playlists"),
        }
    }

    pub fn to_value(&self) -> Value {
        json!({
            "version": LIBRARY_VERSION,
            "favorites": self.favorites,
            "history": self.history,
            "playlists": self.playlists,
        })
    }

    pub fn is_empty(&self) -> bool {
        self.favorites.is_empty() && self.history.is_empty() && self.playlists.is_empty()
    }
}

pub fn load(app: &AppHandle) -> Result<Option<LibrarySnapshot>, String> {
    let db = app.state::<Db>();
    if db.meta_get(MIGRATED_KEY)?.is_none() {
        let dir = config_dir(app)?;
        let imported = import_from_dir(&dir, &db)?;
        // метку ставим, только если перенос реально что-то дал или переносить нечего:
        // иначе пустая миграция спрячет библиотеку до конца времен
        let has_files = dir.join(LIBRARY_FILE).exists() || dir.join(LEGACY_FILE).exists();
        if imported || !has_files {
            db.meta_set(MIGRATED_KEY, "1")?;
        }
    }
    load_from(&db)
}

pub fn save(app: &AppHandle, snapshot: &LibrarySnapshot) -> Result<(), String> {
    save_to(&app.state::<Db>(), snapshot)
}

pub fn clear(app: &AppHandle) -> Result<(), String> {
    let db = app.state::<Db>();
    db.with(|conn| {
        let tx = conn.transaction()?;
        for table in ["favorites", "history", "playlists", "playlist_tracks"] {
            tx.execute(&format!("DELETE FROM {table}"), [])?;
        }
        tx.commit()
    })
}

// история пишется одной строкой: раньше на каждый старт трека уходил весь снапшот
pub fn push_history(app: &AppHandle, track: &Value) -> Result<(), String> {
    push_history_to(&app.state::<Db>(), track)
}

pub fn remove_history(app: &AppHandle, track_id: u64) -> Result<(), String> {
    remove_history_from(&app.state::<Db>(), track_id)
}

pub fn clear_history(app: &AppHandle) -> Result<(), String> {
    clear_history_in(&app.state::<Db>())
}

fn push_history_to(db: &Db, track: &Value) -> Result<(), String> {
    let id = track_id(track);
    let data = track.to_string();
    db.with(|conn| {
        let tx = conn.transaction()?;
        // повторный трек поднимается наверх, а не дублируется
        tx.execute("DELETE FROM history WHERE track_id = ?1", params![id])?;
        // сдвиг в два шага: position это первичный ключ, поштучный +1 ловит конфликт
        tx.execute("UPDATE history SET position = position + 10000", [])?;
        tx.execute("UPDATE history SET position = position - 9999", [])?;
        tx.execute(
            "INSERT INTO history (track_id, position, data) VALUES (?1, 0, ?2)",
            params![id, data],
        )?;
        // тот же потолок, что и в сторе
        tx.execute("DELETE FROM history WHERE position >= ?1", params![HISTORY_MAX as i64])?;
        tx.commit()
    })
}

fn remove_history_from(db: &Db, track_id: u64) -> Result<(), String> {
    db.with(|conn| {
        conn.execute("DELETE FROM history WHERE track_id = ?1", params![track_id as i64])
            .map(|_| ())
    })
}

fn clear_history_in(db: &Db) -> Result<(), String> {
    db.with(|conn| conn.execute("DELETE FROM history", []).map(|_| ()))
}

// плейлист пишется целиком, но одним: остальные не трогаем и снапшот не гоняем
pub fn upsert_playlist(app: &AppHandle, playlist: &Value) -> Result<(), String> {
    upsert_playlist_to(&app.state::<Db>(), playlist)
}

pub fn delete_playlist(app: &AppHandle, id: &str) -> Result<(), String> {
    delete_playlist_from(&app.state::<Db>(), id)
}

fn upsert_playlist_to(db: &Db, playlist: &Value) -> Result<(), String> {
    // треки лежат отдельной таблицей, в самом плейлисте их не держим
    let mut stored = playlist.clone();
    let inline = stored
        .as_object_mut()
        .and_then(|obj| obj.remove("tracks"))
        .and_then(|value| value.as_array().cloned())
        .unwrap_or_default();
    let id = stored.get("id").map(id_string).unwrap_or_default();
    let data = stored.to_string();

    db.with(|conn| {
        let tx = conn.transaction()?;
        // существующий плейлист держит свое место, новый встает в конец
        let existing: Option<i64> = tx
            .query_row("SELECT position FROM playlists WHERE id = ?1", params![&id], |row| row.get(0))
            .optional()?;
        let position = match existing {
            Some(position) => position,
            None => tx.query_row("SELECT COALESCE(MAX(position), -1) + 1 FROM playlists", [], |row| row.get(0))?,
        };

        tx.execute("DELETE FROM playlist_tracks WHERE playlist_id = ?1", params![&id])?;
        tx.execute(
            "INSERT OR REPLACE INTO playlists (id, position, data) VALUES (?1, ?2, ?3)",
            params![&id, position, data],
        )?;
        {
            let mut stmt = tx.prepare(
                "INSERT OR REPLACE INTO playlist_tracks (playlist_id, position, track_id, data)
                 VALUES (?1, ?2, ?3, ?4)",
            )?;
            for (index, track) in inline.iter().enumerate() {
                stmt.execute(params![&id, index as i64, track_id(track), track.to_string()])?;
            }
        }
        tx.commit()
    })
}

fn delete_playlist_from(db: &Db, id: &str) -> Result<(), String> {
    db.with(|conn| {
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM playlist_tracks WHERE playlist_id = ?1", params![id])?;
        tx.execute("DELETE FROM playlists WHERE id = ?1", params![id])?;
        tx.commit()
    })
}

fn config_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_config_dir()
        .map_err(|e| format!("library: путь: {e}"))
}

// библиотека пишется одной транзакцией: файл больше не перезаписывается целиком
fn save_to(db: &Db, snapshot: &LibrarySnapshot) -> Result<(), String> {
    db.with(|conn| {
        let tx = conn.transaction()?;
        for table in ["favorites", "history", "playlists", "playlist_tracks"] {
            tx.execute(&format!("DELETE FROM {table}"), [])?;
        }
        insert_tracks(&tx, "favorites", &snapshot.favorites)?;
        insert_tracks(&tx, "history", &snapshot.history)?;

        {
            let mut playlists = tx.prepare(
                "INSERT OR REPLACE INTO playlists (id, position, data) VALUES (?1, ?2, ?3)",
            )?;
            let mut tracks = tx.prepare(
                "INSERT OR REPLACE INTO playlist_tracks (playlist_id, position, track_id, data)
                 VALUES (?1, ?2, ?3, ?4)",
            )?;
            for (index, playlist) in snapshot.playlists.iter().enumerate() {
                // треки плейлиста лежат отдельной таблицей, в самом плейлисте их не держим
                let mut stored = playlist.clone();
                let inline = stored
                    .as_object_mut()
                    .and_then(|obj| obj.remove("tracks"))
                    .and_then(|value| value.as_array().cloned())
                    .unwrap_or_default();
                let id = stored
                    .get("id")
                    .map(id_string)
                    .unwrap_or_else(|| format!("local-{index}"));
                playlists.execute(params![&id, index as i64, stored.to_string()])?;
                for (position, track) in inline.iter().enumerate() {
                    tracks.execute(params![&id, position as i64, track_id(track), track.to_string()])?;
                }
            }
        }

        tx.commit()
    })
}

fn load_from(db: &Db) -> Result<Option<LibrarySnapshot>, String> {
    let (favorites, history, playlists) = db.with(|conn| {
        let favorites = read_list(conn, "SELECT data FROM favorites ORDER BY position")?;
        let history = read_list(conn, "SELECT data FROM history ORDER BY position")?;
        let mut playlists = read_list(conn, "SELECT data FROM playlists ORDER BY position")?;

        let mut grouped: HashMap<String, Vec<Value>> = HashMap::new();
        let mut stmt = conn.prepare(
            "SELECT playlist_id, data FROM playlist_tracks ORDER BY playlist_id, position",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let data: String = row.get(1)?;
            if let Ok(value) = serde_json::from_str::<Value>(&data) {
                grouped.entry(id).or_default().push(value);
            }
        }

        for playlist in &mut playlists {
            let Some(obj) = playlist.as_object_mut() else { continue };
            let id = obj.get("id").map(id_string).unwrap_or_default();
            let tracks = grouped.remove(&id).unwrap_or_default();
            obj.insert("tracks".into(), Value::Array(tracks));
        }

        Ok((favorites, history, playlists))
    })?;

    if favorites.is_empty() && history.is_empty() && playlists.is_empty() {
        return Ok(None);
    }
    Ok(Some(LibrarySnapshot { favorites, history, playlists }))
}

fn read_list(conn: &Connection, sql: &str) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = conn.prepare(sql)?;
    let mut rows = stmt.query([])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let data: String = row.get(0)?;
        if let Ok(value) = serde_json::from_str::<Value>(&data) {
            out.push(value);
        }
    }
    Ok(out)
}

fn insert_tracks(
    tx: &rusqlite::Transaction,
    table: &str,
    tracks: &[Value],
) -> rusqlite::Result<()> {
    let sql = format!("INSERT OR REPLACE INTO {table} (track_id, position, data) VALUES (?1, ?2, ?3)");
    let mut stmt = tx.prepare(&sql)?;
    for (index, track) in tracks.iter().enumerate() {
        stmt.execute(params![track_id(track), index as i64, track.to_string()])?;
    }
    Ok(())
}

fn track_id(track: &Value) -> i64 {
    track.get("id").and_then(Value::as_i64).unwrap_or(0)
}

fn id_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

// первый запуск на sqlite: переносим старый json, сам файл не удаляем.
// true если перенесли непустую библиотеку
fn import_from_dir(dir: &Path, db: &Db) -> Result<bool, String> {
    let mut snapshot = None;

    if let Ok(raw) = std::fs::read_to_string(dir.join(LIBRARY_FILE)) {
        if let Ok(Value::Object(mut map)) = serde_json::from_str::<Value>(&raw) {
            if let Some(value) = map.remove(LIBRARY_KEY) {
                snapshot = Some(LibrarySnapshot::from_value(&value));
            }
        }
    }
    if snapshot.is_none() {
        snapshot = read_legacy(dir);
    }
    let Some(mut snapshot) = snapshot else {
        return Ok(false);
    };
    if snapshot.is_empty() {
        return Ok(false);
    }
    slim_snapshot(&mut snapshot);
    save_to(db, &snapshot)?;
    Ok(true)
}

fn read_legacy(dir: &Path) -> Option<LibrarySnapshot> {
    let raw = std::fs::read_to_string(dir.join(LEGACY_FILE)).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let state = parsed.get(LEGACY_KEY)?.as_str()?;
    let state: Value = serde_json::from_str(state).ok()?;
    let library = state.get("state")?.get("library")?;
    let snapshot = LibrarySnapshot::from_value(library);
    if snapshot.is_empty() {
        None
    } else {
        Some(snapshot)
    }
}

// треки библиотеки пишутся как пришли из api: полный объект в 6 раз больше нужного.
// сам плейлист не трогаем, у него локальные поля (name, pinned, sourceId)
fn slim_snapshot(snapshot: &mut LibrarySnapshot) -> bool {
    let mut changed = false;
    for track in snapshot.favorites.iter_mut().chain(snapshot.history.iter_mut()) {
        changed |= slim_track_changed(track);
    }
    for playlist in &mut snapshot.playlists {
        if let Some(tracks) = playlist.get_mut("tracks").and_then(|tracks| tracks.as_array_mut()) {
            for track in tracks {
                changed |= slim_track_changed(track);
            }
        }
    }
    changed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("aether-lib-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn track(id: u64, title: &str) -> Value {
        json!({ "id": id, "title": title, "user": { "id": 1, "username": "u" } })
    }

    #[test]
    fn round_trip_keeps_order_and_local_fields() {
        let dir = temp_dir("round");
        let db = Db::open(&dir).unwrap();
        let snapshot = LibrarySnapshot {
            favorites: vec![track(1, "a")],
            history: vec![track(3, "c"), track(2, "b")],
            playlists: vec![json!({
                "id": "sc-7",
                "name": "мой",
                "pinned": true,
                "customArtworkUrl": "x",
                "tracks": [track(4, "d"), track(5, "e")],
            })],
        };

        save_to(&db, &snapshot).unwrap();
        let loaded = load_from(&db).unwrap().unwrap();

        assert_eq!(loaded.history[0]["title"], "c");
        assert_eq!(loaded.history[1]["title"], "b");
        assert_eq!(loaded.playlists[0]["name"], "мой");
        assert_eq!(loaded.playlists[0]["pinned"], true);
        assert_eq!(loaded.playlists[0]["tracks"][1]["title"], "e");

        // вторая запись заменяет первую, а не дублирует
        save_to(&db, &LibrarySnapshot { favorites: vec![track(9, "z")], ..Default::default() }).unwrap();
        let loaded = load_from(&db).unwrap().unwrap();
        assert_eq!(loaded.favorites.len(), 1);
        assert_eq!(loaded.favorites[0]["id"], 9);
        assert!(loaded.playlists.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn history_push_keeps_newest_first_and_dedupes() {
        let dir = temp_dir("history");
        let db = Db::open(&dir).unwrap();
        save_to(&db, &LibrarySnapshot { history: vec![track(1, "a"), track(2, "b")], ..Default::default() })
            .unwrap();

        push_history_to(&db, &track(3, "c")).unwrap();
        let loaded = load_from(&db).unwrap().unwrap();
        assert_eq!(loaded.history.iter().map(|t| t["id"].as_u64().unwrap()).collect::<Vec<_>>(), vec![3, 1, 2]);

        // повторный трек поднимается наверх и не дублируется
        push_history_to(&db, &track(2, "b")).unwrap();
        let loaded = load_from(&db).unwrap().unwrap();
        assert_eq!(loaded.history.iter().map(|t| t["id"].as_u64().unwrap()).collect::<Vec<_>>(), vec![2, 3, 1]);

        remove_history_from(&db, 3).unwrap();
        let loaded = load_from(&db).unwrap().unwrap();
        assert_eq!(loaded.history.iter().map(|t| t["id"].as_u64().unwrap()).collect::<Vec<_>>(), vec![2, 1]);

        clear_history_in(&db).unwrap();
        // пустая история после очистки не должна оставаться на диске
        assert!(load_from(&db).unwrap().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn history_is_capped_like_the_store() {
        let dir = temp_dir("history-cap");
        let db = Db::open(&dir).unwrap();
        for id in 0..(HISTORY_MAX as u64 + 20) {
            push_history_to(&db, &track(id, "t")).unwrap();
        }
        let loaded = load_from(&db).unwrap().unwrap();
        assert_eq!(loaded.history.len(), HISTORY_MAX);
        // самый свежий сверху, самый старый вытеснен
        assert_eq!(loaded.history[0]["id"], HISTORY_MAX as u64 + 19);
        assert_eq!(loaded.history[HISTORY_MAX - 1]["id"], 20);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn playlist_upsert_keeps_position_and_local_fields() {
        let dir = temp_dir("playlist");
        let db = Db::open(&dir).unwrap();

        upsert_playlist_to(&db, &json!({
            "id": "sc-1", "name": "первый", "pinned": true, "customArtworkUrl": "x",
            "tracks": [track(10, "a"), track(11, "b")],
        }))
        .unwrap();
        upsert_playlist_to(&db, &json!({ "id": 2, "name": "второй", "tracks": [track(12, "c")] }))
            .unwrap();

        let loaded = load_from(&db).unwrap().unwrap();
        assert_eq!(loaded.playlists.len(), 2);
        assert_eq!(loaded.playlists[0]["name"], "первый");
        assert_eq!(loaded.playlists[0]["pinned"], true);
        assert_eq!(loaded.playlists[0]["customArtworkUrl"], "x");
        assert_eq!(loaded.playlists[0]["tracks"][1]["title"], "b");
        assert_eq!(loaded.playlists[1]["id"], 2);

        // правка того же плейлиста не меняет его место и заменяет треки
        upsert_playlist_to(&db, &json!({
            "id": "sc-1", "name": "первый", "pinned": true,
            "tracks": [track(10, "a")],
        }))
        .unwrap();
        let loaded = load_from(&db).unwrap().unwrap();
        assert_eq!(loaded.playlists.len(), 2);
        assert_eq!(loaded.playlists[0]["id"], "sc-1");
        assert_eq!(loaded.playlists[0]["tracks"].as_array().unwrap().len(), 1);

        delete_playlist_from(&db, "sc-1").unwrap();
        let loaded = load_from(&db).unwrap().unwrap();
        assert_eq!(loaded.playlists.len(), 1);
        assert_eq!(loaded.playlists[0]["id"], 2);
        // треки удаленного плейлиста не остаются сиротами
        let orphans: i64 = db
            .with(|conn| conn.query_row("SELECT COUNT(*) FROM playlist_tracks WHERE playlist_id = 'sc-1'", [], |row| row.get(0)))
            .unwrap();
        assert_eq!(orphans, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn imports_plugin_store_json() {
        let dir = temp_dir("import");
        let snapshot = json!({
            "version": 1,
            "favorites": [track(1, "fav")],
            "history": [track(2, "hist")],
            "playlists": [json!({ "id": 3, "name": "pl", "tracks": [track(4, "inside")] })],
        });
        std::fs::write(
            dir.join(LIBRARY_FILE),
            json!({ "snapshot": snapshot }).to_string(),
        )
        .unwrap();

        let db = Db::open(&dir).unwrap();
        assert!(import_from_dir(&dir, &db).unwrap());
        let loaded = load_from(&db).unwrap().unwrap();

        assert_eq!(loaded.favorites[0]["title"], "fav");
        assert_eq!(loaded.history[0]["title"], "hist");
        assert_eq!(loaded.playlists[0]["id"], 3);
        assert_eq!(loaded.playlists[0]["tracks"][0]["title"], "inside");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
