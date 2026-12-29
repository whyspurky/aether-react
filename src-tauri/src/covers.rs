use std::path::{Path, PathBuf};
use tauri::Manager;

const MAX_BYTES: u64 = 24 * 1024 * 1024;
const EXTS: [&str; 7] = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"];

// ключ попадает в имя файла: только безопасные символы
fn sanitize_key(key: &str) -> String {
    let cleaned: String = key
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(48)
        .collect();
    if cleaned.is_empty() {
        "cover".to_string()
    } else {
        cleaned
    }
}

fn covers_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("covers");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

// старые файлы того же ключа удаляем: иначе каждая смена обложки оставляет копию
fn purge_old(dir: &Path, stem: &str, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let prefix = format!("{stem}-");
    for entry in entries.flatten() {
        let path = entry.path();
        if path == keep {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.starts_with(&prefix) {
            let _ = std::fs::remove_file(&path);
        }
    }
}

// обложка больше не нужна: сброс или удаление плейлиста не должны оставлять файл
#[tauri::command]
pub fn remove_cover_file(app: tauri::AppHandle, key: String) -> Result<(), String> {
    let dir = covers_dir(&app)?;
    let stem = sanitize_key(&key);
    let prefix = format!("{stem}-");
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.starts_with(&prefix) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    Ok(())
}

// обложка из файла на диске: копируем в свой каталог, в сторе остаётся путь, а не base64
#[tauri::command]
pub async fn save_cover_file(
    app: tauri::AppHandle,
    key: String,
    src: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let source = PathBuf::from(&src);
        let meta = std::fs::metadata(&source).map_err(|_| "файл не найден".to_string())?;
        if !meta.is_file() {
            return Err("это не файл".to_string());
        }
        if meta.len() > MAX_BYTES {
            return Err("файл больше 24 мб".to_string());
        }
        let ext = source
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if !EXTS.contains(&ext.as_str()) {
            return Err("подходят png, jpg, webp, gif, bmp, avif".to_string());
        }

        let dir = covers_dir(&app)?;
        let stem = sanitize_key(&key);
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let dest = dir.join(format!("{stem}-{millis}.{ext}"));
        std::fs::copy(&source, &dest).map_err(|e| e.to_string())?;
        purge_old(&dir, &stem, &dest);
        Ok(dest.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
