use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

use crate::track_cache::TrackCacheState;

// папка для разбора: пользователь нажал «играет не то? забыть»
const REPORT_DIR: &str = "errors";

fn write_report(
    app: &tauri::AppHandle,
    cache: &TrackCacheState,
    payload: String,
    original_id: u64,
    alt_id: u64,
) -> Result<String, String> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(REPORT_DIR);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dir = root.join(format!("{original_id}-{stamp}"));
    std::fs::create_dir_all(&dir).map_err(|e| format!("create errors dir: {e}"))?;

    // звук нужен для разбора: кладем и исходник, и копию, если они уже в кэше
    let mut files = serde_json::Map::new();
    for (label, id) in [("original", original_id), ("copy", alt_id)] {
        let Some(src) = cache.get_cache_path(id) else {
            continue;
        };
        let src = PathBuf::from(src);
        let ext = src
            .extension()
            .map(|e| e.to_string_lossy().into_owned())
            .unwrap_or_else(|| "audio".into());
        let dst = dir.join(format!("{label}.{ext}"));
        if std::fs::copy(&src, &dst).is_ok() {
            let name = dst
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            files.insert(label.to_string(), serde_json::Value::String(name));
        }
    }

    let mut value: serde_json::Value = serde_json::from_str(&payload)
        .unwrap_or_else(|_| serde_json::json!({ "raw": payload }));
    if let Some(object) = value.as_object_mut() {
        object.insert("files".into(), serde_json::Value::Object(files));
    }
    let path = dir.join("report.json");
    std::fs::write(
        &path,
        serde_json::to_vec_pretty(&value).map_err(|e| e.to_string())?,
    )
    .map_err(|e| format!("write report: {e}"))?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn save_alt_report(
    app: tauri::AppHandle,
    state: tauri::State<'_, TrackCacheState>,
    payload: String,
    original_id: u64,
    alt_id: u64,
) -> Result<String, String> {
    let cache = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        write_report(&app, &cache, payload, original_id, alt_id)
    })
    .await
    .map_err(|e| e.to_string())?
}
