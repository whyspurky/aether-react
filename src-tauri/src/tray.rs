use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{MenuBuilder, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};

static HIDE_ON_CLOSE: AtomicBool = AtomicBool::new(false);

struct TrayMenu {
    play_item: MenuItem<Wry>,
}

// окно прячется в трей только если это включено в настройках
pub fn hide_on_close() -> bool {
    HIDE_ON_CLOSE.load(Ordering::Relaxed)
}

#[tauri::command]
pub fn tray_set_close(enabled: bool) {
    HIDE_ON_CLOSE.store(enabled, Ordering::Relaxed);
}

#[tauri::command]
pub fn tray_set_playing(playing: bool, app: AppHandle) {
    if let Some(state) = app.try_state::<TrayMenu>() {
        let _ = state
            .play_item
            .set_text(if playing { "пауза" } else { "играть" });
    }
}

pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn init(app: &AppHandle) -> tauri::Result<()> {
    let play_item = MenuItem::with_id(app, "tray_play", "играть", true, None::<&str>)?;
    let next_item =
        MenuItem::with_id(app, "tray_next", "следующий трек", true, None::<&str>)?;
    let mini_item =
        MenuItem::with_id(app, "tray_mini", "мини-плеер", true, None::<&str>)?;
    let show_item =
        MenuItem::with_id(app, "tray_show", "показать aether", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "tray_quit", "выход", true, None::<&str>)?;

    let menu = MenuBuilder::new(app)
        .item(&play_item)
        .item(&next_item)
        .item(&mini_item)
        .separator()
        .item(&show_item)
        .separator()
        .item(&quit_item)
        .build()?;

    let mut builder = TrayIconBuilder::with_id("aether-tray")
        .tooltip("aether")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray_play" => {
                let _ = app.emit("tray:toggle-play", ());
            }
            "tray_next" => {
                let _ = app.emit("tray:next", ());
            }
            // создание окна на windows нельзя делать синхронно в обработчике меню
            "tray_mini" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = crate::mini::toggle(&handle).await;
                });
            }
            "tray_show" => show_main(app),
            // выход из меню трея обходит перехват закрытия окна
            "tray_quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    app.manage(TrayMenu { play_item });
    Ok(())
}
