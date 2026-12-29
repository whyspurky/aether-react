use std::collections::HashSet;

use futures::StreamExt;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use super::storage::{self, LibrarySnapshot};

async fn load_snapshot(app: AppHandle) -> Result<Option<LibrarySnapshot>, String> {
    tauri::async_runtime::spawn_blocking(move || storage::load(&app))
        .await
        .map_err(|e| e.to_string())?
}

async fn save_snapshot(app: AppHandle, snapshot: LibrarySnapshot) -> Result<LibrarySnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        storage::save(&app, &snapshot)?;
        Ok(snapshot)
    })
    .await
    .map_err(|e| e.to_string())?
}

const LIKES_PAGE: u32 = 200;
const PLAYLISTS_PAGE: u32 = 50;
const MAX_LIKES: u32 = 1000;
const MAX_PLAYLISTS: u32 = 50;

struct ImportedPlaylist {
    source_id: u64,
    title: String,
    artwork: Value,
    tracks: Vec<Value>,
}

pub async fn import_likes(app: AppHandle, limit: Option<u32>) -> Result<Value, String> {
    let max = limit.unwrap_or(MAX_LIKES).clamp(1, 5000);
    let mut cursor: Option<String> = None;
    let mut cursors = HashSet::new();
    let mut seen = HashSet::new();
    let mut imported = Vec::new();

    while imported.len() < max as usize {
        let page =
            crate::api::soundcloud::my_likes(app.clone(), cursor.clone(), Some(LIKES_PAGE)).await?;
        if page.collection.is_empty() {
            break;
        }

        for item in page.collection {
            if imported.len() >= max as usize {
                break;
            }
            // без длительности это не трек, а плейлист или обертка
            if item.duration == 0 {
                continue;
            }
            if seen.insert(item.id) {
                if let Ok(value) = serde_json::to_value(item) {
                    imported.push(value);
                }
            }
        }

        progress(&app, "likes", imported.len(), max as usize);

        let next = page.next_cursor.filter(|value| !value.is_empty());

        match next {
            Some(next) if page.has_more => {
                if !cursors.insert(next.clone()) {
                    break;
                }
                cursor = Some(next);
            }
            _ => break,
        }
    }

    let mut snapshot = load_snapshot(app.clone()).await?.unwrap_or_default();
    let count = imported.len();
    snapshot.favorites = merge_favorites(snapshot.favorites, imported);
    let snapshot = save_snapshot(app.clone(), snapshot).await?;

    Ok(json!({
        "snapshot": snapshot.to_value(),
        "imported": count,
        "skipped": 0,
        "failed": 0,
    }))
}

pub async fn import_playlists(app: AppHandle, limit: Option<u32>) -> Result<Value, String> {
    let max = limit.unwrap_or(MAX_PLAYLISTS).clamp(1, 200);
    let mut cursor: Option<String> = None;
    let mut cursors = HashSet::new();
    let mut seen = HashSet::new();
    let mut found = Vec::new();

    while found.len() < max as usize {
        let page =
            crate::api::soundcloud::my_playlists(app.clone(), cursor.clone(), Some(PLAYLISTS_PAGE))
                .await?;
        if page.collection.is_empty() {
            break;
        }

        for item in page.collection {
            if found.len() >= max as usize {
                break;
            }
            if seen.insert(item.id) {
                found.push(item);
            }
        }

        let next = page
            .next_cursor
            .filter(|value| !value.is_empty());

        match next {
            Some(next) if page.has_more => {
                if !cursors.insert(next.clone()) {
                    break;
                }
                cursor = Some(next);
            }
            _ => break,
        }
    }

    let total = found.len();
    let mut imported = Vec::with_capacity(total);
    let mut failed = 0;
    let mut done = 0;

    // треки разных плейлистов независимы; окно ограничено, порядок и прогресс прежние
    let mut pending = futures::stream::iter(found.into_iter().map(|item| async move {
        let source_id = item.id;
        let title = if item.title.trim().is_empty() {
            "плейлист".to_string()
        } else {
            item.title.clone()
        };
        let artwork = item
            .artwork_url
            .clone()
            .map(Value::String)
            .unwrap_or(Value::Null);
        let tracks = crate::api::soundcloud::playlist_tracks(&source_id.to_string()).await;
        (source_id, title, artwork, tracks)
    }))
    .buffered(4);
    while let Some((source_id, title, artwork, tracks)) = pending.next().await {
        match tracks {
            Ok(tracks) => {
                let tracks = tracks
                    .into_iter()
                    .filter_map(|track| serde_json::to_value(track).ok())
                    .collect();
                imported.push(ImportedPlaylist {
                    source_id,
                    title,
                    artwork,
                    tracks,
                });
            }
            // один битый плейлист не должен останавливать остальные
            Err(_) => failed += 1,
        }
        done += 1;
        progress(&app, "playlists", done, total);
    }

    let imported_count = imported.len();
    let mut snapshot = load_snapshot(app.clone()).await?.unwrap_or_default();
    let (playlists, skipped) = merge_playlists(snapshot.playlists, imported);
    snapshot.playlists = playlists;
    let snapshot = save_snapshot(app.clone(), snapshot).await?;

    Ok(json!({
        "snapshot": snapshot.to_value(),
        "imported": imported_count,
        "skipped": skipped,
        "failed": failed,
    }))
}

fn progress(app: &AppHandle, phase: &str, done: usize, total: usize) {
    let _ = app.emit(
        "library:import-progress",
        json!({ "phase": phase, "done": done, "total": total }),
    );
}

fn merge_favorites(existing: Vec<Value>, imported: Vec<Value>) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut result = Vec::with_capacity(existing.len() + imported.len());

    // свежие лайки сверху, как и раньше на фронте
    for track in imported {
        if let Some(id) = track.get("id").and_then(Value::as_u64) {
            if seen.insert(id) {
                result.push(track);
            }
        }
    }

    for track in existing {
        match track.get("id").and_then(Value::as_u64) {
            Some(id) => {
                if seen.insert(id) {
                    result.push(track);
                }
            }
            None => result.push(track),
        }
    }

    result
}

fn merge_playlists(existing: Vec<Value>, imported: Vec<ImportedPlaylist>) -> (Vec<Value>, usize) {
    let mut result = Vec::new();
    let mut updated = HashSet::new();
    let mut skipped = 0;

    for item in imported {
        let source = item.source_id.to_string();
        let current = existing
            .iter()
            .find(|playlist| source_id_of(playlist).as_deref() == Some(source.as_str()));

        if let Some(current) = current {
            // локальные правки важнее повторного импорта
            if current
                .get("dirty")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                skipped += 1;
                continue;
            }

            let mut next = current.clone();
            next["tracks"] = Value::Array(item.tracks);
            next["name"] = Value::String(item.title.clone());
            next["title"] = Value::String(item.title.clone());
            if !item.artwork.is_null() {
                next["artwork_url"] = item.artwork;
            }
            next["sourceId"] = json!(item.source_id);
            next["sourceTitle"] = Value::String(item.title);
            next["sourceUpdatedAt"] = json!(now_ms());
            next["dirty"] = json!(false);
            result.push(next);
        } else {
            result.push(json!({
                "id": format!("sc-{}", item.source_id),
                "name": item.title.clone(),
                "title": item.title.clone(),
                "tracks": item.tracks,
                "artwork_url": item.artwork,
                "createdAt": now_ms(),
                "sourceId": item.source_id,
                "sourceTitle": item.title,
                "sourceUpdatedAt": now_ms(),
                "dirty": false,
            }));
        }

        updated.insert(source);
    }

    for playlist in existing {
        if source_id_of(&playlist)
            .as_deref()
            .map_or(false, |source| updated.contains(source))
        {
            continue;
        }
        result.push(playlist);
    }

    (result, skipped)
}

fn source_id_of(playlist: &Value) -> Option<String> {
    if let Some(source) = playlist.get("sourceId") {
        return match source {
            Value::String(value) => Some(value.clone()),
            Value::Number(value) => Some(value.to_string()),
            _ => None,
        };
    }

    let raw = match playlist.get("id")? {
        Value::String(value) => value.clone(),
        Value::Number(value) => value.to_string(),
        _ => return None,
    };

    raw.strip_prefix("sc-")
        .or_else(|| raw.strip_prefix("sc:"))
        .map(str::to_string)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn favorites_keep_imported_order_and_dedupe() {
        let existing = vec![json!({ "id": 1 }), json!({ "id": 2 })];
        let imported = vec![json!({ "id": 2 }), json!({ "id": 3 })];

        let merged = merge_favorites(existing, imported);
        let ids: Vec<u64> = merged
            .iter()
            .filter_map(|track| track.get("id").and_then(Value::as_u64))
            .collect();

        assert_eq!(ids, vec![2, 3, 1]);
    }

    #[test]
    fn playlists_update_clean_and_skip_dirty() {
        let existing = vec![
            json!({ "id": "sc-1", "name": "old", "tracks": [], "dirty": false }),
            json!({ "id": "sc-2", "name": "mine", "tracks": [], "dirty": true }),
        ];
        let imported = vec![
            ImportedPlaylist {
                source_id: 1,
                title: "new".into(),
                artwork: Value::Null,
                tracks: vec![json!({ "id": 10 })],
            },
            ImportedPlaylist {
                source_id: 2,
                title: "server".into(),
                artwork: Value::Null,
                tracks: vec![json!({ "id": 20 })],
            },
        ];

        let (merged, skipped) = merge_playlists(existing, imported);
        assert_eq!(skipped, 1);

        let first = merged
            .iter()
            .find(|playlist| playlist.get("id").and_then(Value::as_str) == Some("sc-1"))
            .expect("sc-1");
        assert_eq!(first.get("name").and_then(Value::as_str), Some("new"));
        assert_eq!(
            first.get("tracks").and_then(Value::as_array).map(Vec::len),
            Some(1)
        );

        let second = merged
            .iter()
            .find(|playlist| playlist.get("id").and_then(Value::as_str) == Some("sc-2"))
            .expect("sc-2");
        assert_eq!(second.get("name").and_then(Value::as_str), Some("mine"));
        assert_eq!(
            second.get("tracks").and_then(Value::as_array).map(Vec::len),
            Some(0)
        );
    }
}
