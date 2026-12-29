// команды youtube music для фронта: поиск, альбомы/плейлисты и статус yt-dlp

use crate::api::core::models::{Page, Playlist, Track};

use super::{browse, search, ytdlp};

fn clamp_limit(limit: Option<u32>, fallback: u32, max: u32) -> usize {
    limit.unwrap_or(fallback).clamp(1, max) as usize
}

#[tauri::command]
pub async fn yt_search_tracks(
    query: String,
    limit: Option<u32>,
    cursor: Option<String>,
) -> Result<Page<Track>, String> {
    if query.trim().is_empty() {
        return Ok(Page::empty());
    }
    let limit = clamp_limit(limit, 20, 50);
    let page = search::search_tracks(&query, limit, cursor.as_deref())
        .await
        .map_err(|err| err.to_string())?;
    Ok(Page {
        collection: page.items,
        has_more: page.next.is_some(),
        count: 0,
        next_cursor: page.next,
    })
}

#[tauri::command]
pub async fn yt_search_playlists(
    query: String,
    limit: Option<u32>,
    cursor: Option<String>,
) -> Result<Page<Playlist>, String> {
    if query.trim().is_empty() {
        return Ok(Page::empty());
    }
    let limit = clamp_limit(limit, 20, 50);
    let page = search::search_playlists(&query, limit, cursor.as_deref())
        .await
        .map_err(|err| err.to_string())?;
    Ok(Page {
        collection: page.items,
        has_more: page.next.is_some(),
        count: 0,
        next_cursor: page.next,
    })
}

#[tauri::command]
pub async fn yt_get_playlist(url_or_id: String) -> Result<Playlist, String> {
    browse::playlist(&url_or_id)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn yt_get_playlist_tracks(url_or_id: String) -> Result<Page<Track>, String> {
    let playlist = browse::playlist(&url_or_id)
        .await
        .map_err(|err| err.to_string())?;
    Ok(Page {
        count: playlist.tracks.len(),
        collection: playlist.tracks,
        has_more: false,
        next_cursor: None,
    })
}

#[tauri::command]
pub async fn yt_dlp_status() -> Result<ytdlp::YtDlpStatus, String> {
    tauri::async_runtime::spawn_blocking(ytdlp::status)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn yt_dlp_install() -> Result<(), String> {
    ytdlp::ensure_installed().await.map(|_| ())
}

#[tauri::command]
pub async fn yt_dlp_update(state: tauri::State<'_, crate::track_cache::TrackCacheState>) -> Result<(), String> {
    let result = ytdlp::update().await.map(|_| ());
    if result.is_ok() {
        // новая версия могла научиться отдавать трек, который раньше был drm
        crate::stream_availability::clear_all();
        crate::track_cache::stream_resolver::clear_cached_failures();
        state.inner().clear_transient_state();
    }
    result
}
