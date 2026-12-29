use std::path::{Path, PathBuf};
use tauri::Manager;

// файлы оформления: картинка фона и свой шрифт лежат в appdata,
// asset protocol отдаёт их в webview без сети

const WALLPAPER_EXTS: [&str; 5] = ["png", "jpg", "jpeg", "webp", "bmp"];
const FONT_EXTS: [&str; 4] = ["ttf", "otf", "woff", "woff2"];
const MAX_BYTES: u64 = 32 * 1024 * 1024;

fn appearance_dir(app: &tauri::AppHandle, kind: &str) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("appearance")
        .join(kind);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn ext_of(path: &Path) -> String {
    path.extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

// копия файла в appdata: оригинал может исчезнуть, а путь нужен стабильный
fn copy_into(
    app: &tauri::AppHandle,
    kind: &str,
    source: &str,
    allowed: &[&str],
    fallback_name: &str,
) -> Result<String, String> {
    let source_path = PathBuf::from(source);
    let ext = ext_of(&source_path);
    if !allowed.contains(&ext.as_str()) {
        return Err(format!("формат .{ext} не поддерживается"));
    }

    let meta = std::fs::metadata(&source_path).map_err(|e| e.to_string())?;
    if meta.len() > MAX_BYTES {
        return Err("файл слишком большой".into());
    }

    let dir = appearance_dir(app, kind)?;

    // старые файлы того же вида убираем: держим один активный
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let _ = std::fs::remove_file(entry.path());
        }
    }

    let target = dir.join(format!("{fallback_name}.{ext}"));
    std::fs::copy(&source_path, &target).map_err(|e| e.to_string())?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn save_wallpaper(app: tauri::AppHandle, source: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        copy_into(&app, "wallpapers", &source, &WALLPAPER_EXTS, "wallpaper")
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_custom_font(app: tauri::AppHandle, source: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        copy_into(&app, "fonts", &source, &FONT_EXTS, "custom")
    })
    .await
    .map_err(|e| e.to_string())?
}

const COVER_MAX_BYTES: usize = 4 * 1024 * 1024;

fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let first = chunk[0] as u32;
        let second = *chunk.get(1).unwrap_or(&0) as u32;
        let third = *chunk.get(2).unwrap_or(&0) as u32;
        let value = (first << 16) | (second << 8) | third;
        out.push(TABLE[(value >> 18) as usize & 63] as char);
        out.push(TABLE[(value >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(value >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[value as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

// обложка для акцента: canvas в webview не читает пиксели чужого домена из-за cors,
// поэтому картинку тянет rust своим клиентом с прокси и отдаёт data-адресом
#[tauri::command]
pub async fn fetch_cover_data(url: String) -> Result<String, String> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("нужен http адрес".into());
    }

    let response = crate::api::http()
        .get(&url)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !response.status().is_success() {
        return Err(format!("http {}", response.status().as_u16()));
    }

    let mime = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(|value| value.trim().to_string())
        .unwrap_or_else(|| "image/jpeg".to_string());
    if !mime.starts_with("image/") {
        return Err("это не картинка".into());
    }

    let bytes = response.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() > COVER_MAX_BYTES {
        return Err("картинка слишком большая".into());
    }

    Ok(format!("data:{mime};base64,{}", base64(&bytes)))
}

#[tauri::command]
pub async fn clear_wallpaper(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = appearance_dir(&app, "wallpapers")?;
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

// декодера картинок в rust нет: файл отдаём data-адресом, уменьшает webview
#[tauri::command]
pub async fn read_wallpaper_data(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let source = PathBuf::from(&path);
        let ext = ext_of(&source);
        if !WALLPAPER_EXTS.contains(&ext.as_str()) {
            return Err(format!("формат .{ext} не поддерживается"));
        }
        let meta = std::fs::metadata(&source).map_err(|e| e.to_string())?;
        if meta.len() > MAX_BYTES {
            return Err("файл слишком большой".into());
        }
        let mime = match ext.as_str() {
            "png" => "image/png",
            "webp" => "image/webp",
            "bmp" => "image/bmp",
            _ => "image/jpeg",
        };
        let bytes = std::fs::read(&source).map_err(|e| e.to_string())?;
        Ok(format!("data:{mime};base64,{}", base64(&bytes)))
    })
    .await
    .map_err(|e| e.to_string())?
}

// уменьшенная картинка фона: кладём вместо оригинала, старые файлы убираем
#[tauri::command]
pub async fn save_wallpaper_bytes(
    app: tauri::AppHandle,
    data: Vec<u8>,
    ext: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ext = ext.to_ascii_lowercase();
        if !WALLPAPER_EXTS.contains(&ext.as_str()) {
            return Err(format!("формат .{ext} не поддерживается"));
        }
        if data.len() as u64 > MAX_BYTES {
            return Err("файл слишком большой".into());
        }
        let dir = appearance_dir(&app, "wallpapers")?;
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        let target = dir.join(format!("wallpaper.{ext}"));
        std::fs::write(&target, data).map_err(|e| e.to_string())?;
        Ok(target.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
