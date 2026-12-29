mod import;
mod storage;

use serde_json::Value;
use tauri::AppHandle;

use storage::LibrarySnapshot;

#[tauri::command]
pub async fn library_load(app: AppHandle) -> Result<Option<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        storage::load(&app).map(|snapshot| snapshot.map(|value| value.to_value()))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn library_save(app: AppHandle, snapshot: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let snapshot = LibrarySnapshot::from_value(&snapshot);
        storage::save(&app, &snapshot)?;
        Ok::<Value, String>(snapshot.to_value())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn library_clear(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || storage::clear(&app))
        .await
        .map_err(|error| error.to_string())?
}

// история пишется одной строкой: снапшот целиком гоняется только импорт и правки плейлистов
#[tauri::command]
pub async fn library_history_push(app: AppHandle, track: Value) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || storage::push_history(&app, &track))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn library_history_remove(app: AppHandle, track_id: u64) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || storage::remove_history(&app, track_id))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn library_history_clear(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || storage::clear_history(&app))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn library_playlist_upsert(app: AppHandle, playlist: Value) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || storage::upsert_playlist(&app, &playlist))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn library_playlist_delete(app: AppHandle, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || storage::delete_playlist(&app, &id))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn library_import_likes(app: AppHandle, limit: Option<u32>) -> Result<Value, String> {
    import::import_likes(app, limit).await
}

#[tauri::command]
pub async fn library_import_playlists(app: AppHandle, limit: Option<u32>) -> Result<Value, String> {
    import::import_playlists(app, limit).await
}
