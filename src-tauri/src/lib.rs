mod api;
mod audio;
mod auth;
mod bypass;
mod covers;
mod cover_cache;
mod appearance;
mod db;
mod diagnostics;
mod netdiag;
mod discord;
mod scrobble;
mod stream_availability;
mod track_cache;
mod zapret;
mod global_binds;
#[cfg(all(windows, not(test)))]
mod smtc;
#[cfg(not(all(windows, not(test))))]
mod smtc {
    // в тестовой сборке winrt-ссылки не линкуем: окружение без api-ms-win-core-winrt
    pub fn init(_app: &tauri::AppHandle, _audio: crate::audio::AppState) {}
    #[tauri::command]
    pub fn smtc_set_track() {}
}
mod library;
mod import;
mod listening;
mod secret;
mod system;
mod tray;
mod mini;
use audio::AppState;
use db::Db;
use tauri::Manager;

const POSITION_KEY: &str = db::POSITION_KEY;

// пароль пользовательского прокси в aether-storage.json шифруем dpapi, остальное не трогаем
fn proxy_password_at_rest(raw: &str, seal: bool) -> String {
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(raw) else {
        return raw.to_string();
    };
    let Some(slot) = value.pointer_mut("/state/proxy/custom/password") else {
        return raw.to_string();
    };
    let Some(text) = slot.as_str() else {
        return raw.to_string();
    };
    let next = if seal {
        secret::seal_text(text)
    } else {
        secret::open_text(text)
    };
    *slot = serde_json::Value::String(next);
    serde_json::to_string(&value).unwrap_or_else(|_| raw.to_string())
}

#[tauri::command]
async fn save_store(app: tauri::AppHandle, key: String, value: String) -> Result<(), String> {
    let value = proxy_password_at_rest(&value, true);
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Db>();
        db.kv_set(&key, &value)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn load_store(app: tauri::AppHandle, key: String) -> Result<Option<String>, String> {
    let raw = tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Db>();
        db.kv_get(&key)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(raw.map(|value| proxy_password_at_rest(&value, false)))
}

#[tauri::command]
async fn clear_store(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Db>();
        db.kv_clear()
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Serialize, serde::Deserialize)]
struct SavedPosition {
    position: f64,
    track_id: Option<u64>,
}

// позиция пишется отдельным ключом, чтобы не переписывать весь стор
#[tauri::command]
async fn save_position(
    app: tauri::AppHandle,
    position: f64,
    track_id: Option<u64>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Db>();
        let value = serde_json::json!({ "position": position, "track_id": track_id }).to_string();
        db.kv_set(POSITION_KEY, &value)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn load_position(app: tauri::AppHandle) -> Result<Option<SavedPosition>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Db>();
        let Some(raw) = db.kv_get(POSITION_KEY)? else {
            return Ok(None);
        };
        Ok(serde_json::from_str::<SavedPosition>(&raw).ok())
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn run() {
    tauri::Builder::default()
        // обязан идти первым плагином, иначе второе окно успеет открыть sqlite
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // второй запуск не открывает новое окно, а поднимает уже открытое
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_log::Builder::new()
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some("aether".into()),
                    }),
                ])
                // info по умолчанию: debug сторонних крейтов (rustls, symphonia)
                // топит лог тысячами строк. свой крейт в dev пишет debug
                .level(log::LevelFilter::Info)
                .level_for(
                    "aether_desktop_lib",
                    if cfg!(debug_assertions) {
                        log::LevelFilter::Debug
                    } else {
                        log::LevelFilter::Info
                    },
                )
                // symphonia пишет info/debug на каждое открытие демуксера
                .level_for("symphonia_core", log::LevelFilter::Warn)
                .level_for("symphonia", log::LevelFilter::Warn)
                .level_for("symphonia_format_isomp4", log::LevelFilter::Warn)
                .level_for("symphonia_format_ogg", log::LevelFilter::Warn)
                .level_for("symphonia_bundle_mp3", log::LevelFilter::Warn)
                .level_for("symphonia_bundle_mp4", log::LevelFilter::Warn)
                .level_for("symphonia_codec_aac", log::LevelFilter::Warn)
                .level_for("symphonia_codec_mp3", log::LevelFilter::Warn)
                .max_file_size(4 * 1024 * 1024)
                .build(),
        )
        .plugin(prevent_default())
        .setup(|app| {
            // стор, позиция и библиотека живут в одном файле sqlite
            let config_dir = app
                .path()
                .app_config_dir()
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            let db = Db::open(&config_dir)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            db.migrate_from_json(&config_dir)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            stream_availability::init(&db);
            let db_for_scrobble = db.clone();
            app.manage(db);

            let cache_dir = app
                .path()
                .app_cache_dir()
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?
                .join("audio");
            let offline_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?
                .join("offline");

            let state = AppState::new()
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            *state.app_handle.lock().unwrap_or_else(|e| e.into_inner()) = Some(app.handle().clone());
            // замеры громкости лежат рядом с кэшем и переживают рестарт
            state.loudness.attach(cache_dir.join("loudness.json"));
            let audio_for_discord = state.clone();
            let audio_for_scrobble = state.clone();
            let audio_for_startup = state.clone();
            let audio_for_smtc = state.clone();
            app.manage(state);
            // открытие устройства может ждать драйвер: делаем в фоне, звук появится после ensure
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(err) = audio_for_startup.ensure_default_sink() {
                    log::warn!("[audio] устройство вывода не открылось на старте: {err}");
                }
            });

            // smtc windows: оверлей и гарнитура читают тот же движок, звук не меняется
            smtc::init(app.handle(), audio_for_smtc);

            // discord presence живёт отдельным потоком и не блокирует аудио
            let discord = discord::DiscordState::new();
            discord.spawn(audio_for_discord);
            app.manage(discord);

            let scrobble = scrobble::ScrobbleState::new(db_for_scrobble);
            scrobble.spawn(audio_for_scrobble);
            app.manage(scrobble);

            let mut cache = track_cache::init(cache_dir, offline_dir)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            cache.set_app_handle(app.handle().clone());
            let cache_for_cleanup = cache.clone();
            app.manage(cache);
            // уборка старого temp/part не должна задерживать первый кадр и трогать новые файлы
            let stale_before = std::time::SystemTime::now();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(700)).await;
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    cache_for_cleanup.cleanup_stale(stale_before);
                })
                .await;
            });

            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            app.manage(auth::AuthRegistry::init(&data_dir));
            // внешние инструменты yt music лежат рядом с сессиями
            api::ytmusic::ytdlp::init(data_dir.join("tools"));
            // готовый solver подписи youtube лежит рядом с кэшем
            if let Ok(dir) = app.path().app_cache_dir() {
                api::ytmusic::deobf::init(dir.join("youtube"));
            }
            // кэш картинок лежит рядом с обложками плейлистов, asset scope его покрывает
            if let Err(err) = cover_cache::init(app.handle()) {
                log::warn!("[covers] кэш картинок не поднялся: {err}");
            }
            let cover_handle = app.handle().clone();
            let cover_stale_before = std::time::SystemTime::now();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(900)).await;
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    cover_cache::cleanup_stale(&cover_handle, cover_stale_before);
                })
                .await;
            });
            auth::install(app.handle());
            auth::spawn_profile_refresh(app.handle());

            // сессию проверяем и при возврате фокуса, не только на старте
            if let Err(err) = tray::init(app.handle()) {
                log::warn!("[tray] иконка трея не поднялась: {err}");
            }

            if let Some(window) = app.get_webview_window("main") {
                let handle = app.handle().clone();
                let close_window = window.clone();
                window.on_window_event(move |event| match event {
                    tauri::WindowEvent::Focused(true) => auth::check_in_background(&handle),
                    // как в liner: свернули главное окно - показали мини-плеер, вернули - спрятали
                    tauri::WindowEvent::Resized(_) => {
                        let minimized = close_window.is_minimized().unwrap_or(false);
                        mini::on_main_resized(&handle, minimized);
                    }
                    // настройка включена: крестик прячет окно в трей, музыка продолжает играть
                    tauri::WindowEvent::CloseRequested { api, .. } if tray::hide_on_close() => {
                        api.prevent_close();
                        let _ = close_window.hide();
                    }
                    _ => {}
                });
            }

            // системный прокси подхватываем до первого запроса, явный фронт пришлет позже
            if let Err(err) = api::core::http::apply_all(None) {
                log::warn!("[proxy] системный прокси не применился: {err}");
            }

            // visitor youtube греем заранее: первый player-запрос не должен платить
            // лишний круг за sw.js_data. задержка, чтобы не спорить со стартом окна
            tauri::async_runtime::spawn(async {
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                api::ytmusic::client::warm().await;
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // store
            save_store,
            load_store,
            clear_store,
            save_position,
            load_position,

            // library
            covers::save_cover_file,
            covers::remove_cover_file,
            cover_cache::cover_cache_get,
            cover_cache::cover_cache_warm,
            cover_cache::cover_cache_size,
            cover_cache::cover_cache_clear,
            appearance::save_wallpaper,
            appearance::save_wallpaper_bytes,
            appearance::read_wallpaper_data,
            appearance::save_custom_font,
            appearance::fetch_cover_data,
            appearance::clear_wallpaper,
            library::library_load,
            library::library_save,
            library::library_clear,
            library::library_history_push,
            library::library_history_remove,
            library::library_history_clear,
            library::library_playlist_upsert,
            library::library_playlist_delete,
            library::library_import_likes,
            library::library_import_playlists,

            // soundcloud api
            api::soundcloud::auth_set_client_id,
            api::soundcloud::auth_check_client_id,
            auth::auth_login_start,
            auth::auth_status,
            auth::auth_check_session,
            auth::auth_logout,
            auth::auth_import_cookies,
            auth::browser::browser_login_start,
            auth::browser::browser_login_poll,
            auth::browser::browser_login_cancel,
            auth::browser::browser_import_firefox_cookie,
            api::soundcloud::my_likes,
            api::soundcloud::my_playlists,
            api::soundcloud::my_feed,
            api::soundcloud::search_tracks,
            api::soundcloud::search_users,
            api::soundcloud::search_playlists,
            api::soundcloud::get_user,
            api::soundcloud::get_user_tracks,
            api::soundcloud::get_user_popular_tracks,
            api::soundcloud::get_user_reposts,
            api::soundcloud::get_user_playlists,
            api::soundcloud::get_related_artists,
            api::soundcloud::get_playlist,
            api::soundcloud::get_playlist_tracks,
            api::soundcloud::recommend::get_recommendations,
            api::soundcloud::recommend::get_mixes,
            api::soundcloud::fetch_url,
            api::soundcloud::search_albums,
            api::soundcloud::get_user_followers,
            api::soundcloud::get_user_followings,
            api::soundcloud::get_track_comments,
            api::soundcloud::get_user_comments,
            api::soundcloud::get_mixed_selections,
            api::soundcloud::get_system_playlist,
            api::soundcloud::resolve_track_url,
            api::soundcloud::get_waveform,
            api::soundcloud::my_play_history,
            api::soundcloud::my_followings_ids,
            api::soundcloud::my_track_likes_ids,
            api::lyrics::lyrics_get,
            api::lyrics::lyrics_save_user,
            api::lyrics::lyrics_clear_user,
            import::import_parse,
            import::matcher::import_match_one,
            import::matcher::import_match_candidates,
            listening::listening_settings_get,
            listening::listening_settings_set,
            listening::listening_upsert,
            listening::listening_events,
            listening::listening_delete_range,
            listening::listening_stats,
            listening::track_note_get,
            listening::track_note_set,
            listening::track_note_delete,
            listening::search_history_add,
            listening::search_history_list,
            listening::search_history_delete,
            listening::search_history_clear,

            // youtube music api
            api::ytmusic::commands::yt_search_tracks,
            api::ytmusic::commands::yt_search_playlists,
            api::ytmusic::commands::yt_get_playlist,
            api::ytmusic::commands::yt_get_playlist_tracks,
            api::ytmusic::commands::yt_dlp_status,
            api::ytmusic::commands::yt_dlp_install,
            api::ytmusic::commands::yt_dlp_update,

            // binds
            global_binds::register_global_binds,
            global_binds::unregister_global_binds,

            // smtc
            smtc::smtc_set_track,

            // proxy
            api::soundcloud::proxy_set_custom,
            api::soundcloud::proxy_clear,
            bypass::proxy_set_builtin,
            bypass::bypass_status,
            bypass::bypass_refresh,
            api::soundcloud::proxy_get_status,
            api::soundcloud::proxy_test_api,
            api::soundcloud::proxy_test_cdn,

            // audio: единственный режим воспроизведения это чанковый поток
            audio::play_chunked,
            audio::prefetch_chunked,
            audio::prefetch_cancel_pending,
            audio::prefetch_stats,
            audio::clear_queued_next,
            audio::list_output_devices,
            audio::set_output_device,
            audio::pause_audio,
            audio::resume_audio,
            audio::stop_audio,
            audio::mute_audio,
            audio::unmute_audio,
            audio::set_volume,
            audio::set_track_duration,
            audio::get_position,
            audio::seek_audio,
            audio::queue_next_chunked,
            audio::set_audio_settings,
            audio::set_eq,
            audio::set_spectrum_active,
            audio::set_perf_flags,
            audio::start_volume_stream,

            // track cache
            track_cache::track_ensure_cached,
            track_cache::track_remove_cached,
            track_cache::track_remove_temp,
            track_cache::track_set_playing,
            track_cache::track_set_playback_target,
            track_cache::track_cancel_chunked,
            track_cache::track_cache_info,
            track_cache::track_is_cached,
            track_cache::track_cache_size,
            track_cache::track_clear_cache,
            track_cache::track_enforce_cache_limit,
            track_cache::track_cache_inventory,
            track_cache::track_partial_progress,
            track_cache::track_bulk_cache_start,
            track_cache::track_bulk_cache_status,
            track_cache::track_bulk_cache_cancel,
            track_cache::track_mark_played,
            stream_availability::stream_availability_peek,
            stream_availability::stream_availability_set_copy,
            stream_availability::stream_availability_forget_copy,

            // errors
            diagnostics::save_alt_report,
            netdiag::net_diagnostics,

            // система
            system::set_keep_awake,
            system::autostart_get,
            system::autostart_set,
            tray::tray_set_close,
            tray::tray_set_playing,
            mini::mini_toggle,
            mini::mini_close,
            mini::mini_set_auto,

            // discord presence
            discord::discord_set_config,
            discord::discord_set_track,
            discord::discord_status,

            // scrobble
            scrobble::scrobble_configure,
            scrobble::scrobble_set_track,
            scrobble::scrobble_validate_token,
            scrobble::scrobble_lastfm_connect,
            scrobble::scrobble_librefm_connect,
            scrobble::scrobble_maloja_connect,
            scrobble::scrobble_status,

            // zapret
            zapret::zapret_status,
            zapret::zapret_start,
            zapret::zapret_stop,
            zapret::zapret_run_bat,
            zapret::zapret_process_running,
            zapret::zapret_open_folder,
            zapret::zapret_open_file,
            zapret::zapret_scan_strategies,
            zapret::zapret_check_lists,
            zapret::zapret_add_soundcloud_domains,
            zapret::zapret_download,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // последний замер громкости не должен потеряться из-за дебаунса
            if matches!(event, tauri::RunEvent::Exit) {
                // реальный выход не должен оставлять фоновый прогрев и тёплые потоки
                let _ = crate::track_cache::prefetch_scheduler::cancel_pending();
                crate::track_cache::chunked::cancel_all_warm();
                app.state::<AppState>().loudness.flush();
            }
        });
}
 
#[cfg(debug_assertions)]
fn prevent_default() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_prevent_default::Builder::new()
        .with_flags(tauri_plugin_prevent_default::Flags::empty())
        .build()
}

#[cfg(not(debug_assertions))]
fn prevent_default() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_prevent_default::Builder::new()
        .platform(
            tauri_plugin_prevent_default::PlatformOptions::new()
                .browser_accelerator_keys(false)
                .default_context_menus(false)
                .default_script_dialogs(false)
                .general_autofill(true)
                .password_autosave(false),
        )
        .build()
}