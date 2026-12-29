use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{
    AppHandle, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

const LABEL: &str = "mini";
// размеры как у оверлея liner: окно 320x56, карточка 48 в отступах по 4
const WIDTH: f64 = 320.0;
const HEIGHT: f64 = 56.0;
const TOP_PADDING: f64 = 20.0;

static AUTO_ON_MINIMIZE: AtomicBool = AtomicBool::new(true);
static WAS_MINIMIZED: AtomicBool = AtomicBool::new(false);
static AUTO_SHOWN: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn mini_set_auto(enabled: bool) {
    AUTO_ON_MINIMIZE.store(enabled, Ordering::Relaxed);
}

fn place_top_center(app: &AppHandle, window: &WebviewWindow) {
    let monitor = app
        .get_webview_window("main")
        .and_then(|main| main.current_monitor().ok().flatten())
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let width = (WIDTH * scale).round() as i32;
    let padding = (TOP_PADDING * scale).round() as i32;
    let x = area.position.x + ((area.size.width as i32 - width) / 2).max(0);
    let y = area.position.y + padding;
    let _ = window.set_position(PhysicalPosition::new(x, y));
}

fn create_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()))
        .title("aether mini")
        .inner_size(WIDTH, HEIGHT)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .build()
        .map_err(|e| e.to_string())?;
    place_top_center(app, &window);
    Ok(window)
}

fn show_window(app: &AppHandle, window: &WebviewWindow) {
    // window-state помнит старый размер мини-окна с прошлых запусков, поэтому задаем его заново
    let _ = window.set_size(LogicalSize::new(WIDTH, HEIGHT));
    place_top_center(app, window);
    let _ = window.set_always_on_top(true);
    let _ = window.show();
}

// ручное открытие и закрытие по кнопке в меню или пункту трея
pub async fn toggle(app: &AppHandle) -> Result<bool, String> {
    if let Some(window) = app.get_webview_window(LABEL) {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
            return Ok(false);
        }
        show_window(app, &window);
        return Ok(true);
    }

    let window = create_window(app)?;
    show_window(app, &window);
    Ok(true)
}

async fn show_auto(app: &AppHandle) {
    if !AUTO_ON_MINIMIZE.load(Ordering::Relaxed) || !AUTO_SHOWN.load(Ordering::Relaxed) {
        return;
    }
    let window = match app.get_webview_window(LABEL) {
        Some(window) => window,
        None => match create_window(app) {
            Ok(window) => window,
            Err(err) => {
                log::warn!("[mini] окно не создалось: {err}");
                AUTO_SHOWN.store(false, Ordering::Relaxed);
                return;
            }
        },
    };
    if !AUTO_ON_MINIMIZE.load(Ordering::Relaxed) || !AUTO_SHOWN.load(Ordering::Relaxed) {
        return;
    }
    show_window(app, &window);
}

// главное окно свернули: как оверлей liner, показываем мини-плеер сверху по центру
pub fn on_main_resized(app: &AppHandle, minimized: bool) {
    if minimized {
        let first = !WAS_MINIMIZED.swap(true, Ordering::Relaxed);
        if !first || !AUTO_ON_MINIMIZE.load(Ordering::Relaxed) {
            return;
        }
        AUTO_SHOWN.store(true, Ordering::Relaxed);
        let handle = app.clone();
        // небольшая задержка, чтобы система докрутила сворачивание и передала фокус окну под ним
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            show_auto(&handle).await;
        });
        return;
    }

    let was_minimized = WAS_MINIMIZED.swap(false, Ordering::Relaxed);
    // окно вернули: прячем только то, что показали сами при сворачивании
    if was_minimized && AUTO_SHOWN.swap(false, Ordering::Relaxed) {
        if let Some(window) = app.get_webview_window(LABEL) {
            let _ = window.hide();
        }
    }
}

#[tauri::command]
pub async fn mini_toggle(app: AppHandle) -> Result<bool, String> {
    toggle(&app).await
}

#[tauri::command]
pub fn mini_close(app: AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.close();
    }
}
