use std::collections::HashSet;
use std::time::Duration;
use futures::stream::{self, StreamExt};
use serde_json::{json, Value};
use tauri::Manager;

use crate::api::core::error::ApiError;
use crate::api::core::http::{apply_all, get_proxy_status, http, http_alt, ProxyConfig};
use crate::api::core::models::{parse_items, Comment, FeedItem, Page, Playlist, Repost, Track, User};
use super::client::{fetch_retry, fetch_retry_auth};
use super::{client_id, BASE_URL};

const TRACKS_CHUNK_SIZE: usize = 50;
const ARTIST_PAGE_LIMIT: u32 = 30;
const ARTIST_SECTION_LIMIT: u32 = 12;
// списки живут в кэше метаданных: скролл назад и возврат на страницу не должны
// снова дергать api-v2, который отвечает 429
const SEARCH_TTL: Duration = Duration::from_secs(120);
const LIST_TTL: Duration = Duration::from_secs(120);
const PROFILE_TTL: Duration = Duration::from_secs(300);

// общая обертка: повтор и кэш в одном месте
async fn cached_json(url: &str, ttl: Duration) -> Result<Value, String> {
    crate::api::core::meta_cache::json(url, ttl, || fetch_retry(url))
        .await
        .map_err(|e| e.to_string())
}

// у api-v2 offset в next_href это курсор вида "<created_at>,tracks,<id>", а не число
fn cursor_from(next_href: &str) -> Option<String> {
    let query = next_href.split_once('?')?.1;
    for pair in query.split('&') {
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        if key != "offset" {
            continue;
        }
        let decoded = urlencoding::decode(value).ok()?.into_owned();
        if !decoded.is_empty() {
            return Some(decoded);
        }
    }
    None
}

// одна страница списка: без добивания всех next_href, чтобы не ловить 429
fn page_from(data: Value, limit: u32) -> Value {
    let collection = data.get("collection").cloned().unwrap_or_else(|| json!([]));
    let raw_len = collection.as_array().map_or(0, |items| items.len());
    let next_href = data.get("next_href").and_then(|h| h.as_str());
    // some endpoints не отдают next_href, но полная страница значит что может быть ещё
    let has_more = next_href.is_some() || (raw_len > 0 && raw_len >= limit as usize);
    let next_cursor = next_href.and_then(cursor_from);
    json!({ "collection": collection, "has_more": has_more, "count": raw_len, "next_cursor": next_cursor })
}

// типизированная страница: разбор в структуру сам отбрасывает поля, которых
// фронт не читает, поэтому шага обрезки здесь нет
fn page_of<T: serde::de::DeserializeOwned>(data: Value, limit: u32) -> Page<T> {
    let mut data = data;
    let collection = data
        .as_object_mut()
        .and_then(|obj| obj.remove("collection"))
        .unwrap_or(Value::Null);
    let raw_len = collection.as_array().map_or(0, |items| items.len());
    let next_href = data.get("next_href").and_then(|h| h.as_str()).map(str::to_string);
    let has_more = next_href.is_some() || (raw_len > 0 && raw_len >= limit as usize);
    let next_cursor = next_href.as_deref().and_then(cursor_from);
    let (collection, skipped) = parse_items::<T>(collection);
    if skipped > 0 {
        log::warn!("[api] пропущено {skipped} элементов без нужных полей");
    }
    Page { collection, has_more, count: raw_len, next_cursor }
}

// без linked_partitioning некоторые эндпоинты отдают голый массив, приводим к одной форме
fn page_or_array(data: Value, limit: u32) -> Value {
    if data.is_array() {
        let count = data.as_array().map_or(0, |items| items.len());
        return json!({
            "collection": data,
            "has_more": false,
            "count": count,
            "next_cursor": null,
        });
    }
    page_from(data, limit)
}

// фронт читает только эти поля. остальное (media.transcodings, waveform_url,
// tag_list, visuals, badges, track_authorization) весит больше нужного в 6 раз
// и живет в heap рендерера и в сторе до конца сессии
const TRACK_KEYS: &[&str] = &[
    "id", "title", "permalink_url", "duration", "artwork_url", "waveform_url", "streamable",
    "access", "policy", "playback_count", "genre", "created_at", "user",
];
const USER_KEYS: &[&str] = &[
    "id", "username", "full_name", "permalink_url", "avatar_url", "verified",
    "followers_count", "city", "country_code", "track_count", "reposts_count",
    "description",
];

fn keep_only(obj: &mut serde_json::Map<String, Value>, keys: &[&str]) -> bool {
    let before = obj.len();
    obj.retain(|key, _| keys.contains(&key.as_str()));
    obj.len() != before
}

fn slim_user_inner(value: &mut Value) -> bool {
    let Some(obj) = value.as_object_mut() else { return false };
    keep_only(obj, USER_KEYS)
}

fn slim_track_inner(value: &mut Value) -> bool {
    let Some(obj) = value.as_object_mut() else { return false };
    let mut changed = keep_only(obj, TRACK_KEYS);
    if let Some(user) = obj.get_mut("user") {
        changed |= slim_user_inner(user);
    }
    changed
}

// true если поле выкинули: по этому флагу старое сохранение переписывается один раз
pub fn slim_track_changed(value: &mut Value) -> bool {
    slim_track_inner(value)
}

#[tauri::command]
pub async fn proxy_set_custom(
    kind: String,
    host: String,
    port: u16,
    username: String,
    password: String,
) -> Result<(), String> {
    let config = ProxyConfig { kind, host, port, username, password };
    apply_all(Some(config))
}

#[tauri::command]
pub async fn proxy_clear() -> Result<(), String> {
    // режим off: прямое соединение, без явного и без системного прокси windows
    crate::api::core::http::apply_all_direct()
}

// пустая строка возвращает встроенный client_id
#[tauri::command]
pub async fn auth_set_client_id(client_id: Option<String>) -> Result<(), String> {
    super::set_client_id(client_id);
    Ok(())
}

// проверяем ключ живым запросом: формат ничего не гарантирует, отозванный ключ тоже выглядит нормально
#[tauri::command]
pub async fn auth_check_client_id(client_id: String) -> Result<(), String> {
    let value = client_id.trim().to_string();
    if value.is_empty() {
        return Err("пустой client id".into());
    }

    let url = format!(
        "{}/search/tracks?q=a&limit=1&client_id={}",
        BASE_URL,
        urlencoding::encode(&value)
    );
    let mut status = 0;
    for client in [http(), http_alt()] {
        let resp = client
            .get(&url)
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|e| format!("сеть: {e}"))?;
        status = resp.status().as_u16();
        if status != 403 {
            break;
        }
    }

    match status {
        200 => Ok(()),
        401 | 403 => Err("soundcloud не принял этот client id".into()),
        429 => Err("слишком много запросов, попробуй позже".into()),
        status => Err(format!("soundcloud ответил {status}")),
    }
}

#[tauri::command]
pub async fn proxy_get_status() -> Result<Option<ProxyConfig>, String> {
    Ok(get_proxy_status())
}

// id вошедшего нужен, если /me у списка не поддерживается
fn account_user_id(app: &tauri::AppHandle) -> Option<u64> {
    app.try_state::<std::sync::Arc<crate::auth::AuthRegistry>>()
        .and_then(|state| state.soundcloud.user_id())
}

// лайки могут приходить оберткой вида { kind: "like", track: {...} }, разворачиваем
fn likes_page(data: Value, limit: u32) -> Page<Track> {
    let mut data = data;
    let collection = data
        .as_object_mut()
        .and_then(|obj| obj.remove("collection"))
        .unwrap_or(Value::Null);
    let raw_len = collection.as_array().map_or(0, |items| items.len());
    let next_href = data.get("next_href").and_then(|h| h.as_str()).map(str::to_string);
    let has_more = next_href.is_some() || (raw_len > 0 && raw_len >= limit as usize);
    let next_cursor = next_href.as_deref().and_then(cursor_from);

    let unwrapped: Vec<Value> = collection
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|mut item| {
            let track = item.get_mut("track").map(std::mem::take);
            match track {
                Some(value) if !value.is_null() => value,
                _ => item,
            }
        })
        .collect();

    let (collection, skipped) = parse_items::<Track>(Value::Array(unwrapped));
    if skipped > 0 {
        log::warn!("[likes] пропущено {skipped} записей без нужных полей");
    }
    Page { collection, has_more, count: raw_len, next_cursor }
}

// 404 значит эндпоинт другой, 401 значит токен не приняли: в обоих случаях
// пробуем следующий адрес, у личных списков дальше идут публичные /users/{id}
async fn account_page(urls: Vec<String>, limit: u32) -> Result<Value, String> {
    let mut tried = String::new();
    for url in urls {
        let path = url.split('?').next().unwrap_or(&url).to_string();
        match fetch_retry_auth(&url).await {
            Ok(data) => {
                log::info!("[account] список отдал {}", path);
                return Ok(page_or_array(data, limit));
            }
            Err(ApiError::NotFound)
            | Err(ApiError::Unauthorized)
            | Err(ApiError::SessionExpired) => tried.push_str(&path),
            Err(error) => return Err(error.to_string()),
        }
    }
    Err(format!("soundcloud не отдал список ({tried})"))
}

// запись в аккаунт отключена: синхронизация только внутрь приложения
#[tauri::command]
pub async fn my_likes(
    app: tauri::AppHandle,
    cursor: Option<String>,
    limit: Option<u32>,
) -> Result<Page<Track>, String> {
    let limit = limit.unwrap_or(30);
    // без linked_partitioning soundcloud может отдать голый массив без collection
    let mut suffix = format!("&limit={}&linked_partitioning=1", limit);
    if let Some(cursor) = cursor.filter(|value| !value.is_empty()) {
        suffix.push_str("&offset=");
        suffix.push_str(&urlencoding::encode(&cursor));
    }

    let mut urls = vec![format!(
        "{}/me/likes/tracks?client_id={}{}",
        BASE_URL,
        client_id(),
        suffix
    )];
    if let Some(user_id) = account_user_id(&app) {
        // у api-v2 часть списков живет под /users/{id}, поэтому пробуем несколько форм
        for path in ["likes/tracks", "likes"] {
            urls.push(format!(
                "{}/users/{}/{}?client_id={}{}",
                BASE_URL,
                user_id,
                path,
                client_id(),
                suffix
            ));
        }
    }

    let page = account_page(urls, limit).await?;
    let page = likes_page(page, limit);
    log::info!("[likes] получено {}", page.count);
    Ok(page)
}

// плейлисты аккаунта, тоже только чтение
#[tauri::command]
pub async fn my_playlists(
    app: tauri::AppHandle,
    cursor: Option<String>,
    limit: Option<u32>,
) -> Result<Page<Playlist>, String> {
    let limit = limit.unwrap_or(50);
    let mut suffix = format!("&limit={}&linked_partitioning=1", limit);
    if let Some(cursor) = cursor.filter(|value| !value.is_empty()) {
        suffix.push_str("&offset=");
        suffix.push_str(&urlencoding::encode(&cursor));
    }

    let mut urls = vec![format!(
        "{}/me/playlists?client_id={}{}",
        BASE_URL,
        client_id(),
        suffix
    )];
    if let Some(user_id) = account_user_id(&app) {
        // плейлисты тоже пробуем несколькими формами пути
        for path in ["playlists", "playlists_without_albums", "albums"] {
            urls.push(format!(
                "{}/users/{}/{}?client_id={}{}",
                BASE_URL,
                user_id,
                path,
                client_id(),
                suffix
            ));
        }
    }

    let page = account_page(urls, limit).await?;
    let page: Page<Playlist> = page_of(page, limit);
    log::info!("[playlists] получено {}", page.count);
    Ok(page)
}

// лента это активности: разворачиваем их в плоские элементы трек или плейлист
fn feed_page(data: Value, limit: u32) -> Page<FeedItem> {
    let mut data = data;
    let collection = data
        .as_object_mut()
        .and_then(|obj| obj.remove("collection"))
        .unwrap_or(Value::Null);
    let raw_len = collection.as_array().map_or(0, |items| items.len());
    let next_href = data.get("next_href").and_then(|h| h.as_str()).map(str::to_string);
    let has_more = next_href.is_some() || (raw_len > 0 && raw_len >= limit as usize);
    let next_cursor = next_href.as_deref().and_then(cursor_from);

    let mut seen = HashSet::new();
    let mut items = Vec::new();
    let mut skipped = 0usize;

    for mut item in collection.as_array().cloned().unwrap_or_default() {
        // забираем вложенное владением, чтобы не копировать активность целиком
        let track_value = item.get_mut("track").map(std::mem::take).unwrap_or(Value::Null);
        let playlist_value = item.get_mut("playlist").map(std::mem::take).unwrap_or(Value::Null);
        let track: Option<Track> = serde_json::from_value(track_value).ok();
        let playlist: Option<Playlist> = serde_json::from_value(playlist_value).ok();

        let (kind, payload_id) = match (&track, &playlist) {
            (Some(track), _) => ("track", track.id),
            (None, Some(playlist)) => ("playlist", playlist.id),
            _ => {
                skipped += 1;
                continue;
            }
        };
        let key = format!("{kind}:{payload_id}");
        if !seen.insert(key.clone()) {
            continue;
        }

        let activity = item
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let reposter = if activity.ends_with("-repost") {
            item.get("user")
                .and_then(|user| user.get("username"))
                .and_then(Value::as_str)
                .map(str::to_string)
        } else {
            None
        };

        items.push(FeedItem {
            id: key,
            kind,
            activity_type: activity,
            created_at: item.get("created_at").and_then(Value::as_str).map(str::to_string),
            reposter,
            track,
            playlist,
        });
    }

    if skipped > 0 {
        log::warn!("[feed] пропущено {skipped} активностей без трека или плейлиста");
    }

    Page { collection: items, has_more, count: raw_len, next_cursor }
}

// лента подписок, только для вошедших
#[tauri::command]
pub async fn my_feed(
    app: tauri::AppHandle,
    cursor: Option<String>,
    limit: Option<u32>,
) -> Result<Page<FeedItem>, String> {
    let limit = limit.unwrap_or(20);
    let mut suffix = format!("&limit={}&linked_partitioning=1", limit);
    if let Some(cursor) = cursor.filter(|value| !value.is_empty()) {
        suffix.push_str("&offset=");
        suffix.push_str(&urlencoding::encode(&cursor));
    }

    let mut urls = vec![format!(
        "{}/stream?client_id={}{}",
        BASE_URL,
        client_id(),
        suffix
    )];
    if let Some(user_id) = account_user_id(&app) {
        for path in [format!("users/{user_id}/stream"), "stream/me".to_string()] {
            urls.push(format!(
                "{}/{}?client_id={}{}",
                BASE_URL,
                path,
                client_id(),
                suffix
            ));
        }
    }

    let page = account_page(urls, limit).await?;
    let page = feed_page(page, limit);
    log::info!("[feed] получено {}", page.count);
    Ok(page)
}

#[derive(serde::Serialize)]
pub struct ApiTestResult {
    pub ok: bool,
    pub status: u16,
    pub time_ms: u64,
    pub error: Option<String>,
}

#[derive(serde::Serialize)]
pub struct CdnTestResult {
    pub ok: bool,
    pub status: u16,
    pub time_ms: u64,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn proxy_test_api() -> Result<ApiTestResult, String> {
    let start = std::time::Instant::now();
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        http().get("https://api-v2.soundcloud.com").send(),
    ).await;

    let (ok, status, error) = match result {
        Ok(Ok(r)) => (true, r.status().as_u16(), None),
        Ok(Err(e)) => (false, 0, Some(e.to_string())),
        Err(_) => (false, 0, Some("timeout".into())),
    };

    Ok(ApiTestResult { ok, status, time_ms: start.elapsed().as_millis() as u64, error })
}

#[tauri::command]
pub async fn proxy_test_cdn() -> Result<CdnTestResult, String> {
    let start = std::time::Instant::now();
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        http().head("https://cf-media.sndcdn.com").send(),
    ).await;

    let (ok, status, error) = match result {
        Ok(Ok(r)) => {
            let st = r.status().as_u16();
            let ok = st == 403 || st == 200 || st == 404;
            (ok, st, None)
        }
        Ok(Err(e)) => (false, 0, Some(e.to_string())),
        Err(_) => (false, 0, Some("timeout".into())),
    };

    Ok(CdnTestResult { ok, status, time_ms: start.elapsed().as_millis() as u64, error })
}

#[tauri::command]
pub async fn search_users(query: String, limit: u32, offset: u32) -> Result<Page<User>, String> {
    let url = format!(
        "{}/search/users?client_id={}&q={}&limit={}&offset={}&linked_partitioning=1",
        BASE_URL, client_id(), urlencoding::encode(&query), limit, offset
    );
    let data = cached_json(&url, SEARCH_TTL).await?;
    Ok(page_of(data, limit))
}

#[tauri::command]
pub async fn search_tracks(query: String, limit: u32, offset: u32) -> Result<Page<Track>, String> {
    let url = format!(
        "{}/search/tracks?client_id={}&q={}&limit={}&offset={}",
        BASE_URL, client_id(), urlencoding::encode(&query), limit, offset
    );

    let data = cached_json(&url, SEARCH_TTL).await?;
    if data.get("collection").map(|c| c.is_array()).unwrap_or(false) {
        Ok(page_of(data, limit))
    } else {
        Ok(Page::empty())
    }
}


#[tauri::command]
pub async fn search_playlists(query: String, limit: u32, offset: u32) -> Result<Page<Playlist>, String> {
    let url = format!(
        "{}/search/playlists?client_id={}&q={}&limit={}&offset={}",
        BASE_URL, client_id(), urlencoding::encode(&query), limit, offset
    );
    let data = cached_json(&url, SEARCH_TTL).await?;
    Ok(page_of(data, limit))
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct SelectionItem {
    pub kind: String,
    pub id: Option<u64>,
    pub urn: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub artwork_url: Option<String>,
    pub permalink_url: Option<String>,
    pub track_count: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct SelectionShelf {
    pub urn: String,
    pub title: String,
    pub description: Option<String>,
    pub items: Vec<SelectionItem>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct SystemPlaylist {
    pub urn: String,
    pub title: String,
    pub description: Option<String>,
    pub artwork_url: Option<String>,
    pub permalink_url: Option<String>,
    pub tracks: Vec<Track>,
}

fn text_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn selection_item(value: &Value) -> Option<SelectionItem> {
    let kind = value.get("kind")?.as_str()?.to_string();
    if kind != "playlist" && kind != "system-playlist" {
        return None;
    }
    let title = text_field(value, "title")?;
    let artwork = text_field(value, "artwork_url")
        .or_else(|| text_field(value, "calculated_artwork_url"));
    let track_count = value
        .get("track_count")
        .and_then(Value::as_u64)
        .or_else(|| {
            value
                .get("tracks")
                .and_then(Value::as_array)
                .map(|items| items.len() as u64)
        });
    Some(SelectionItem {
        kind,
        id: value.get("id").and_then(Value::as_u64),
        urn: text_field(value, "urn"),
        title,
        description: text_field(value, "description"),
        artwork_url: artwork,
        permalink_url: text_field(value, "permalink_url"),
        track_count,
    })
}

fn selection_shelf(value: &Value) -> Option<SelectionShelf> {
    let urn = text_field(value, "urn")?;
    let title = text_field(value, "title")?;
    let items = value
        .pointer("/items/collection")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(selection_item).collect::<Vec<_>>())
        .unwrap_or_default();
    if items.is_empty() {
        return None;
    }
    Some(SelectionShelf {
        urn,
        title,
        description: text_field(value, "description"),
        items,
    })
}

// полка подборок soundcloud: обычные плейлисты и системные списки без своей волны
#[tauri::command]
pub async fn get_mixed_selections(limit: Option<u32>) -> Result<Vec<SelectionShelf>, String> {
    let limit = clamp_limit(limit, 16, 16);
    let url = format!(
        "{}/mixed-selections?client_id={}&limit={}",
        BASE_URL,
        client_id(),
        limit
    );
    let data = cached_json(&url, LIST_TTL).await?;
    Ok(data
        .get("collection")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(selection_shelf).collect())
        .unwrap_or_default())
}

fn valid_system_urn(urn: &str) -> bool {
    urn.starts_with("soundcloud:system-playlists:")
        && urn.len() <= 256
        && urn
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, ':' | '-' | '_'))
}

#[tauri::command]
pub async fn get_system_playlist(urn: String) -> Result<SystemPlaylist, String> {
    let urn = urn.trim().to_string();
    if !valid_system_urn(&urn) {
        return Err("некорректный urn системного плейлиста".into());
    }
    let url = format!(
        "{}/system-playlists/{}?client_id={}&representation=full",
        BASE_URL,
        urlencoding::encode(&urn),
        client_id()
    );
    let data = cached_json(&url, PROFILE_TTL).await?;
    let ids = playlist_track_ids(&data).unwrap_or_default();
    let secret = data
        .get("secret_token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty());
    let tracks = hydrate_tracks(&ids, secret).await;
    Ok(SystemPlaylist {
        urn,
        title: text_field(&data, "title").unwrap_or_default(),
        description: text_field(&data, "description"),
        artwork_url: text_field(&data, "artwork_url")
            .or_else(|| text_field(&data, "calculated_artwork_url")),
        permalink_url: text_field(&data, "permalink_url"),
        tracks,
    })
}

async fn hydrate_tracks(ids: &[u64], secret: Option<&str>) -> Vec<Track> {
    if ids.is_empty() {
        return Vec::new();
    }
    let urls: Vec<String> = ids
        .chunks(TRACKS_CHUNK_SIZE)
        .map(|chunk| {
            let ids_str = chunk
                .iter()
                .map(u64::to_string)
                .collect::<Vec<_>>()
                .join(",");
            playlist_tracks_url(&ids_str, &client_id(), None, secret)
        })
        .collect();
    let results: Vec<_> = stream::iter(urls)
        .map(|url| async move { cached_json(&url, LIST_TTL).await.map_err(ApiError::Other) })
        .buffered(4)
        .collect()
        .await;
    let mut all = Vec::new();
    let mut seen = HashSet::new();
    for data in results.into_iter().flatten() {
        let (tracks, _) = parse_items::<Track>(data);
        for track in tracks {
            if seen.insert(track.id) {
                all.push(track);
            }
        }
    }
    all
}

// ссылку на трек принимаем только с публичного домена soundcloud, не с api/cdn
fn soundcloud_track_link(input: &str) -> Option<String> {
    let raw = input.trim();
    if raw.is_empty() {
        return None;
    }
    let parsed = url::Url::parse(raw).ok().or_else(|| {
        let lower = raw.to_ascii_lowercase();
        [
            "soundcloud.com/",
            "www.soundcloud.com/",
            "m.soundcloud.com/",
            "on.soundcloud.com/",
        ]
        .iter()
        .any(|prefix| lower.starts_with(prefix))
        .then(|| url::Url::parse(&format!("https://{raw}")).ok())
        .flatten()
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host == "api.soundcloud.com" || host == "api-v2.soundcloud.com" {
        return None;
    }
    if host != "soundcloud.com" && !host.ends_with(".soundcloud.com") {
        return None;
    }
    let has_path = parsed
        .path_segments()
        .map_or(false, |mut segments| segments.any(|part| !part.is_empty()));
    has_path.then(|| parsed.to_string())
}

#[tauri::command]
pub async fn resolve_track_url(url: String) -> Result<Track, String> {
    let link = soundcloud_track_link(&url).ok_or("нужна публичная ссылка на трек soundcloud")?;
    let api = format!(
        "{}/resolve?client_id={}&url={}",
        BASE_URL,
        client_id(),
        urlencoding::encode(&link)
    );
    let data = fetch_retry(&api).await.map_err(|e| e.to_string())?;
    if data.get("kind").and_then(Value::as_str) != Some("track") {
        return Err("ссылка ведет не на трек".into());
    }
    serde_json::from_value(data).map_err(|e| format!("resolve_track_url: {e}"))
}

// пики волны лежат на wave.sndcdn.com отдельным json: тянем через наш пул,
// чтобы прокси, таймаут и кэш работали как у остального api
#[tauri::command]
pub async fn get_waveform(url: String) -> Result<Vec<u32>, String> {
    let parsed = url::Url::parse(url.trim()).map_err(|_| "некорректная ссылка волны".to_string())?;
    if parsed.scheme() != "https"
        || parsed.host_str() != Some("wave.sndcdn.com")
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("ссылка волны должна быть с wave.sndcdn.com".into());
    }
    if !parsed.path().ends_with(".json") {
        return Err("ссылка волны должна вести на json".into());
    }
    let data = cached_json(parsed.as_str(), PROFILE_TTL).await?;
    let samples = data
        .get("samples")
        .and_then(Value::as_array)
        .ok_or("в ответе волны нет samples")?;
    if samples.is_empty() || samples.len() > 8192 {
        return Err("недопустимая длина волны".into());
    }
    Ok(samples
        .iter()
        .filter_map(|value| value.as_u64().map(|n| n.min(u32::MAX as u64) as u32))
        .collect())
}

#[tauri::command]
pub async fn search_albums(
    query: String,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Page<Playlist>, String> {
    let limit = clamp_limit(limit, 12, 50);
    let offset = offset.unwrap_or(0);
    let url = format!(
        "{}/search/albums?client_id={}&q={}&limit={}&offset={}&linked_partitioning=1",
        BASE_URL,
        client_id(),
        urlencoding::encode(&query),
        limit,
        offset
    );
    let data = page_or_array(cached_json(&url, SEARCH_TTL).await?, limit);
    Ok(page_of(data, limit))
}

#[tauri::command]
pub async fn get_user_followers(
    user_id: String,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Page<User>, String> {
    let limit = clamp_limit(limit, ARTIST_PAGE_LIMIT, 100);
    let offset = offset.unwrap_or(0);
    let url = format!(
        "{}/users/{}/followers?client_id={}&limit={}&offset={}&linked_partitioning=1",
        BASE_URL,
        urlencoding::encode(&user_id),
        client_id(),
        limit,
        offset
    );
    let data = page_or_array(cached_json(&url, LIST_TTL).await?, limit);
    Ok(page_of(data, limit))
}

#[tauri::command]
pub async fn get_user_followings(
    user_id: String,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Page<User>, String> {
    let limit = clamp_limit(limit, ARTIST_PAGE_LIMIT, 100);
    let offset = offset.unwrap_or(0);
    let url = format!(
        "{}/users/{}/followings?client_id={}&limit={}&offset={}&linked_partitioning=1",
        BASE_URL,
        urlencoding::encode(&user_id),
        client_id(),
        limit,
        offset
    );
    let data = page_or_array(cached_json(&url, LIST_TTL).await?, limit);
    Ok(page_of(data, limit))
}

async fn comments_page(path: &str, limit: Option<u32>, offset: Option<u32>) -> Result<Page<Comment>, String> {
    let limit = clamp_limit(limit, 20, 100);
    let offset = offset.unwrap_or(0);
    // без явного threaded=0 soundcloud отвечает 400, даже если ветки не нужны
    let url = format!(
        "{}/{path}/comments?client_id={}&limit={}&offset={}&threaded=0&linked_partitioning=1",
        BASE_URL,
        client_id(),
        limit,
        offset
    );
    let data = page_or_array(cached_json(&url, LIST_TTL).await?, limit);
    Ok(page_of(data, limit))
}

#[tauri::command]
pub async fn get_track_comments(
    track_id: String,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Page<Comment>, String> {
    comments_page(&format!("tracks/{}", urlencoding::encode(&track_id)), limit, offset).await
}

#[tauri::command]
pub async fn get_user_comments(
    user_id: String,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Page<Comment>, String> {
    comments_page(&format!("users/{}", urlencoding::encode(&user_id)), limit, offset).await
}

fn id_list(data: Value) -> Vec<u64> {
    let items = data.get("collection").cloned().unwrap_or(data);
    items
        .as_array()
        .map(|array| {
            array
                .iter()
                .filter_map(|item| {
                    item.as_u64()
                        .or_else(|| item.get("id").and_then(Value::as_u64))
                })
                .collect()
        })
        .unwrap_or_default()
}

// серверная история прослушиваний: локальная первична, эта только подмешивается
#[tauri::command]
pub async fn my_play_history(limit: Option<u32>) -> Result<Page<Track>, String> {
    let limit = clamp_limit(limit, 50, 100);
    let url = format!(
        "{}/me/play-history/tracks?client_id={}&limit={}&linked_partitioning=1",
        BASE_URL,
        client_id(),
        limit
    );
    let data = fetch_retry_auth(&url).await.map_err(|e| e.to_string())?;
    Ok(page_of(page_or_array(data, limit), limit))
}

#[tauri::command]
pub async fn my_followings_ids(limit: Option<u32>) -> Result<Vec<u64>, String> {
    let limit = clamp_limit(limit, 100, 1000);
    let url = format!(
        "{}/me/followings/ids?client_id={}&limit={}",
        BASE_URL,
        client_id(),
        limit
    );
    let data = fetch_retry_auth(&url).await.map_err(|e| e.to_string())?;
    Ok(id_list(data))
}

#[tauri::command]
pub async fn my_track_likes_ids(limit: Option<u32>) -> Result<Vec<u64>, String> {
    let limit = clamp_limit(limit, 100, 1000);
    let url = format!(
        "{}/me/track_likes/ids?client_id={}&limit={}",
        BASE_URL,
        client_id(),
        limit
    );
    let data = fetch_retry_auth(&url).await.map_err(|e| e.to_string())?;
    Ok(id_list(data))
}

fn clamp_limit(limit: Option<u32>, fallback: u32, max: u32) -> u32 {
    limit.unwrap_or(fallback).clamp(1, max)
}

#[tauri::command]
pub async fn get_user_tracks(
    user_id: String,
    limit: Option<u32>,
    offset: Option<u32>,
    cursor: Option<String>,
    sort: Option<String>,
) -> Result<Page<Track>, String> {
    let limit = clamp_limit(limit, ARTIST_PAGE_LIMIT, 100);
    let offset = offset.unwrap_or(0);
    // popular это toptracks, new это обычный список, soundcloud отдаёт его от новых
    let path = if sort.as_deref() == Some("popular") { "toptracks" } else { "tracks" };
    // у новых треков offset это курсор из next_href, у toptracks число
    let offset_param = match cursor {
        Some(value) if !value.trim().is_empty() => urlencoding::encode(value.trim()).into_owned(),
        _ => offset.to_string(),
    };
    let url = format!(
        "{}/users/{}/{}?client_id={}&limit={}&offset={}&linked_partitioning=1",
        BASE_URL, user_id, path, client_id(), limit, offset_param
    );
    let data = cached_json(&url, LIST_TTL).await?;
    Ok(page_of(data, limit))
}

#[tauri::command]
pub async fn get_user_popular_tracks(
    user_id: String,
    limit: Option<u32>,
) -> Result<Page<Track>, String> {
    let limit = clamp_limit(limit, ARTIST_SECTION_LIMIT, 50);
    let url = format!(
        "{}/users/{}/toptracks?client_id={}&limit={}&linked_partitioning=1",
        BASE_URL, user_id, client_id(), limit
    );
    let data = cached_json(&url, LIST_TTL).await?;
    Ok(page_of(data, limit))
}

#[tauri::command]
pub async fn get_related_artists(
    user_id: String,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Page<User>, String> {
    let limit = clamp_limit(limit, ARTIST_SECTION_LIMIT, 50);
    let offset = offset.unwrap_or(0);
    // на soundcloud это fans also like, порядок это релевантность
    let url = format!(
        "{}/users/{}/related?client_id={}&limit={}&offset={}&linked_partitioning=1",
        BASE_URL, user_id, client_id(), limit, offset
    );
    let data = match cached_json(&url, LIST_TTL).await {
        Ok(data) => data,
        // старый вариант на случай, если related выпилят
        Err(_) => {
            let fallback = format!(
                "{}/users/{}/related-artists?client_id={}&limit={}&offset={}&linked_partitioning=1",
                BASE_URL, user_id, client_id(), limit, offset
            );
            cached_json(&fallback, LIST_TTL).await?
        }
    };

    let mut page: Page<User> = page_of(data, limit);
    // чистим страницу: без имени строку не нарисовать, себя и дубли тоже убираем
    let raw_len = page.count;
    let mut seen = HashSet::new();
    page.collection.retain(|user| {
        user.id.to_string() != user_id && !user.username.is_empty() && seen.insert(user.id)
    });
    page.has_more = page.has_more && raw_len > 0;
    Ok(page)
}

#[tauri::command]
pub async fn get_user(user_id: String) -> Result<User, String> {
    let url = format!("{}/users/{}?client_id={}", BASE_URL, user_id, client_id());
    let data = cached_json(&url, PROFILE_TTL).await?;
    serde_json::from_value(data).map_err(|e| format!("get_user: {e}"))
}

#[tauri::command]
pub async fn get_user_reposts(
    user_id: String,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Page<Repost>, String> {
    let limit = clamp_limit(limit, ARTIST_PAGE_LIMIT, 100);
    let offset = offset.unwrap_or(0);
    let url = format!(
        "{}/stream/users/{}/reposts?client_id={}&limit={}&offset={}&linked_partitioning=1",
        BASE_URL, user_id, client_id(), limit, offset
    );
    let data = cached_json(&url, LIST_TTL).await?;
    let mut page: Page<Repost> = page_of(data, limit);
    // запись без трека и без плейлиста нарисовать нечем
    page.collection.retain(|repost| !repost.is_empty());
    Ok(page)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PlaylistTarget {
    Id {
        id: String,
        secret_token: Option<String>,
    },
    Resolve {
        page_url: String,
        secret_token: Option<String>,
    },
}

impl PlaylistTarget {
    fn secret_token(&self) -> Option<&str> {
        match self {
            Self::Id { secret_token, .. } | Self::Resolve { secret_token, .. } => {
                secret_token.as_deref()
            }
        }
    }

    fn id(&self) -> Option<&str> {
        match self {
            Self::Id { id, .. } => Some(id),
            Self::Resolve { .. } => None,
        }
    }

    fn api_url(&self, cid: &str) -> String {
        let mut url = match self {
            Self::Id { id, .. } => format!(
                "{}/playlists/{}?client_id={}",
                BASE_URL,
                urlencoding::encode(id),
                urlencoding::encode(cid)
            ),
            Self::Resolve { page_url, .. } => format!(
                "{}/resolve?url={}&client_id={}",
                BASE_URL,
                urlencoding::encode(page_url),
                urlencoding::encode(cid)
            ),
        };
        append_secret(&mut url, self.secret_token());
        url
    }
}

fn clean_secret(token: &str, require_prefix: bool) -> Option<String> {
    let token = token.trim();
    if token.is_empty()
        || token.len() > 128
        || (require_prefix && !token.starts_with("s-"))
        || !token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return None;
    }
    Some(token.to_string())
}

fn append_secret(url: &mut String, secret: Option<&str>) {
    if let Some(token) = secret {
        url.push_str("&secret_token=");
        url.push_str(&urlencoding::encode(token));
    }
}

// приватная ссылка это не только id: в пути лежит s-токен, а слаг плейлиста
// не число, поэтому такой url сначала резолвим в api-v2
fn parse_playlist_target(input: &str) -> PlaylistTarget {
    let raw = input.trim();
    let parsed = url::Url::parse(raw).ok().or_else(|| {
        let lower = raw.to_ascii_lowercase();
        [
            "soundcloud.com/",
            "www.soundcloud.com/",
            "m.soundcloud.com/",
            "on.soundcloud.com/",
            "api.soundcloud.com/",
            "api-v2.soundcloud.com/",
        ]
        .iter()
        .any(|prefix| lower.starts_with(prefix))
        .then(|| url::Url::parse(&format!("https://{raw}")).ok())
        .flatten()
    });

    if let Some(parsed) = parsed {
        if matches!(parsed.scheme(), "http" | "https") {
            let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
            if host == "soundcloud.com" || host.ends_with(".soundcloud.com") {
                let segments: Vec<String> = parsed
                    .path_segments()
                    .map(|parts| {
                        parts
                            .filter(|part| !part.is_empty())
                            .map(|part| {
                                urlencoding::decode(part)
                                    .map(|value| value.into_owned())
                                    .unwrap_or_else(|_| part.to_string())
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let query_secret = parsed.query_pairs().find_map(|(key, value)| {
                    key.eq_ignore_ascii_case("secret_token")
                        .then(|| clean_secret(&value, false))
                        .flatten()
                });
                let path_secret = segments
                    .iter()
                    .skip_while(|part| part.as_str() != "sets")
                    .skip(1)
                    .find_map(|part| clean_secret(part, true));
                let secret_token = query_secret.or(path_secret);
                let api_host = host == "api.soundcloud.com" || host == "api-v2.soundcloud.com";
                if api_host && segments.first().map(String::as_str) == Some("playlists") {
                    if let Some(id) = segments
                        .get(1)
                        .filter(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_digit()))
                    {
                        return PlaylistTarget::Id {
                            id: id.clone(),
                            secret_token,
                        };
                    }
                }
                return PlaylistTarget::Resolve {
                    page_url: raw.to_string(),
                    secret_token,
                };
            }
        }
    }

    let (head, query) = raw.split_once('?').unwrap_or((raw, ""));
    let secret_token = url::form_urlencoded::parse(query.as_bytes()).find_map(|(key, value)| {
        key.eq_ignore_ascii_case("secret_token")
            .then(|| clean_secret(&value, false))
            .flatten()
    });
    let path = head.split('#').next().unwrap_or(head).trim_end_matches('/');
    let id = path.rsplit('/').next().unwrap_or(path).trim().to_string();
    PlaylistTarget::Id { id, secret_token }
}

fn playlist_tracks_url(
    ids: &str,
    cid: &str,
    playlist_id: Option<&str>,
    secret: Option<&str>,
) -> String {
    let mut url = format!(
        "{}/tracks?ids={}&client_id={}",
        BASE_URL,
        ids,
        urlencoding::encode(cid)
    );
    let Some(token) = secret else {
        return url;
    };
    append_secret(&mut url, Some(token));
    // приватному плейлисту мало одного secret_token: web-клиент шлёт ещё id и токен плейлиста
    if let Some(playlist_id) = playlist_id {
        url.push_str("&playlistId=");
        url.push_str(&urlencoding::encode(playlist_id));
        url.push_str("&playlistSecretToken=");
        url.push_str(&urlencoding::encode(token));
    }
    url
}

#[tauri::command]
pub async fn get_playlist(url_or_id: String) -> Result<Playlist, String> {
    let target = parse_playlist_target(&url_or_id);
    let url = target.api_url(&client_id());
    let data = cached_json(&url, PROFILE_TTL).await?;
    serde_json::from_value(data).map_err(|e| format!("get_playlist: {e}"))
}

// в плейлисте треки могут прийти и объектами, и числами
fn playlist_track_ids(data: &Value) -> Option<Vec<u64>> {
    let items = data.get("tracks")?.as_array()?;
    Some(
        items
            .iter()
            .filter_map(|item| match item {
                Value::Number(number) => number.as_u64(),
                other => other.get("id").and_then(Value::as_u64),
            })
            .collect(),
    )
}

// общий путь для команды и импорта библиотеки
pub async fn playlist_tracks(url_or_id: &str) -> Result<Vec<Track>, String> {
    let target = parse_playlist_target(url_or_id);
    let pl_url = target.api_url(&client_id());
    let pl_data = cached_json(&pl_url, PROFILE_TTL).await?;
    let ids = playlist_track_ids(&pl_data).ok_or("нет треков в плейлисте")?;

    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let playlist_id = pl_data
        .get("id")
        .and_then(Value::as_u64)
        .map(|id| id.to_string())
        .or_else(|| target.id().filter(|id| !id.is_empty()).map(str::to_string));

    let urls: Vec<String> = ids
        .chunks(TRACKS_CHUNK_SIZE)
        .map(|chunk| {
            let ids_str = chunk.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",");
            playlist_tracks_url(
                &ids_str,
                &client_id(),
                playlist_id.as_deref(),
                target.secret_token(),
            )
        })
        .collect();

    let results: Vec<_> = stream::iter(urls)
        .map(|url| async move { cached_json(&url, LIST_TTL).await.map_err(ApiError::Other) })
        .buffered(4)
        .collect()
        .await;

    let mut all: Vec<Track> = Vec::new();
    let mut seen = HashSet::new();
    for data in results.into_iter().flatten() {
        let (tracks, _) = parse_items::<Track>(data);
        for track in tracks {
            if seen.insert(track.id) {
                all.push(track);
            }
        }
    }

    Ok(all)
}

#[tauri::command]
pub async fn get_playlist_tracks(url_or_id: String) -> Result<Page<Track>, String> {
    let collection = playlist_tracks(&url_or_id).await?;
    let count = collection.len();
    Ok(Page { collection, has_more: false, count, next_cursor: None })
}

#[tauri::command]
pub async fn get_user_playlists(
    user_id: String,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Page<Playlist>, String> {
    let limit = clamp_limit(limit, ARTIST_PAGE_LIMIT, 100);
    let offset = offset.unwrap_or(0);
    let url = format!(
        "{}/users/{}/playlists?client_id={}&limit={}&offset={}&linked_partitioning=1",
        BASE_URL, user_id, client_id(), limit, offset
    );
    let data = cached_json(&url, LIST_TTL).await?;
    Ok(page_of(data, limit))
}

#[tauri::command]
pub async fn fetch_url(url: String) -> Result<Value, String> {
    let parsed = url::Url::parse(&url).map_err(|e| format!("fetch_url: {e}"))?;
    let host = parsed.host_str().unwrap_or_default();
    const ALLOWED_HOSTS: &[&str] = &["api-v2.soundcloud.com", "api.soundcloud.com"];
    if !ALLOWED_HOSTS.contains(&host) {
        return Err(format!("fetch_url: домен не разрешён: {host}"));
    }
    fetch_retry(&url).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    // фронт живет на этих полях: обрезка не должна выкинуть нужное
    #[test]
    fn slim_track_keeps_front_fields() {
        let mut track = json!({
            "id": 1, "title": "t", "permalink_url": "u", "duration": 1000,
            "artwork_url": "a", "streamable": true, "access": "playable",
            "policy": "ALLOW", "playback_count": 5, "genre": "x",
            "created_at": "2020", "description": "long", "waveform_url": "w",
            "tag_list": "a b", "media": { "transcodings": [1, 2, 3] },
            "visuals": { "urn": "x" }, "track_authorization": "tok",
            "user": {
                "id": 2, "username": "u", "avatar_url": "av", "verified": true,
                "followers_count": 10, "city": "c", "country_code": "RU",
                "description": "bio", "visuals": { "a": 1 }, "badges": [],
                "permalink": "p", "web_profiles": ["x"]
            }
        });

        assert!(slim_track_changed(&mut track));

        assert!(track.get("media").is_none());
        assert!(track.get("description").is_none());
        assert!(track.get("track_authorization").is_none());
        assert_eq!(track["id"], 1);
        assert_eq!(track["artwork_url"], "a");
        assert_eq!(track["waveform_url"], "w");
        assert_eq!(track["user"]["username"], "u");
        assert_eq!(track["user"]["followers_count"], 10);
        assert_eq!(track["user"]["description"], "bio");
        assert!(track["user"].get("visuals").is_none());
        assert!(track["user"].get("web_profiles").is_none());
    }

    #[test]
    fn playlist_target_parses_ids_and_secret_links() {
        assert_eq!(
            parse_playlist_target("12345"),
            PlaylistTarget::Id { id: "12345".into(), secret_token: None }
        );
        assert_eq!(
            parse_playlist_target("https://api-v2.soundcloud.com/playlists/12345?secret_token=s-abc_1"),
            PlaylistTarget::Id { id: "12345".into(), secret_token: Some("s-abc_1".into()) }
        );
        let private = "https://soundcloud.com/artist/sets/my-set/s-Tok_en-1";
        assert_eq!(
            parse_playlist_target(private),
            PlaylistTarget::Resolve { page_url: private.into(), secret_token: Some("s-Tok_en-1".into()) }
        );
        let public = "https://soundcloud.com/artist/sets/my-set";
        assert_eq!(
            parse_playlist_target(public),
            PlaylistTarget::Resolve { page_url: public.into(), secret_token: None }
        );
        let query = "https://soundcloud.com/artist/sets/my-set?si=abc&secret_token=s-Query_1";
        assert_eq!(
            parse_playlist_target(query),
            PlaylistTarget::Resolve { page_url: query.into(), secret_token: Some("s-Query_1".into()) }
        );
        // без префикса s- сегмент пути это слаг, а не токен
        assert_eq!(
            parse_playlist_target("https://soundcloud.com/artist/sets/my-set/token"),
            PlaylistTarget::Resolve {
                page_url: "https://soundcloud.com/artist/sets/my-set/token".into(),
                secret_token: None
            }
        );
    }

    #[test]
    fn playlist_urls_carry_secret_only_for_private_links() {
        let direct = parse_playlist_target("https://api.soundcloud.com/playlists/42?secret_token=s-Q_1");
        assert_eq!(
            direct.api_url("cid"),
            format!("{}/playlists/42?client_id=cid&secret_token=s-Q_1", BASE_URL)
        );
        let private = parse_playlist_target("https://soundcloud.com/artist/sets/my-set/s-Tok_1");
        let resolved = private.api_url("cid");
        assert!(resolved.starts_with(&format!("{}/resolve?url=", BASE_URL)));
        assert!(resolved.ends_with("&client_id=cid&secret_token=s-Tok_1"));
        let ids = playlist_tracks_url("1,2", "cid", Some("77"), Some("s-Tok_1"));
        assert_eq!(
            ids,
            format!(
                "{}/tracks?ids=1,2&client_id=cid&secret_token=s-Tok_1&playlistId=77&playlistSecretToken=s-Tok_1",
                BASE_URL
            )
        );
        let public = playlist_tracks_url("1,2", "cid", Some("77"), None);
        assert_eq!(public, format!("{}/tracks?ids=1,2&client_id=cid", BASE_URL));
    }

    #[test]
    fn track_link_accepts_only_public_soundcloud_pages() {
        assert_eq!(
            soundcloud_track_link("https://soundcloud.com/artist/track"),
            Some("https://soundcloud.com/artist/track".to_string())
        );
        assert!(soundcloud_track_link("soundcloud.com/artist/track").is_some());
        assert!(soundcloud_track_link("https://on.soundcloud.com/abc").is_some());
        assert_eq!(soundcloud_track_link("https://api.soundcloud.com/tracks/1"), None);
        assert_eq!(soundcloud_track_link("https://api-v2.soundcloud.com/tracks/1"), None);
        assert_eq!(soundcloud_track_link("https://soundcloud.com"), None);
        assert_eq!(soundcloud_track_link("https://evil.example/soundcloud.com/a"), None);
        assert_eq!(soundcloud_track_link("javascript:alert(1)"), None);
    }

    #[test]
    fn mixed_selection_maps_playlists_and_system_lists() {
        let shelf = json!({
            "urn": "soundcloud:selections:buzzing",
            "title": "Artists to watch out for",
            "description": "d",
            "items": {
                "collection": [
                    { "kind": "playlist", "id": 7, "title": "P", "artwork_url": "a", "track_count": 5 },
                    { "kind": "system-playlist", "urn": "soundcloud:system-playlists:x:y", "title": "S", "calculated_artwork_url": "b", "tracks": [1, 2] },
                    { "kind": "track", "id": 9, "title": "skip" },
                    { "kind": "playlist", "id": 8, "title": "" }
                ]
            }
        });
        let shelf = selection_shelf(&shelf).unwrap();
        assert_eq!(shelf.items.len(), 2);
        assert_eq!(shelf.items[0].kind, "playlist");
        assert_eq!(shelf.items[0].id, Some(7));
        assert_eq!(shelf.items[1].kind, "system-playlist");
        assert_eq!(shelf.items[1].urn.as_deref(), Some("soundcloud:system-playlists:x:y"));
        assert_eq!(shelf.items[1].artwork_url.as_deref(), Some("b"));
        assert_eq!(shelf.items[1].track_count, Some(2));
    }

    #[test]
    fn system_playlist_urn_and_id_list_are_validated() {
        assert!(valid_system_urn("soundcloud:system-playlists:trending-by-genre:trap"));
        assert!(!valid_system_urn("soundcloud:playlists:1"));
        assert!(!valid_system_urn("soundcloud:system-playlists:x/../y"));
        assert!(!valid_system_urn(""));
        assert_eq!(id_list(json!([1, "2", 3])), vec![1, 3]);
        assert_eq!(id_list(json!({"collection": [{"id": 4}, 5]})), vec![4, 5]);
        assert!(id_list(json!({"collection": []})).is_empty());
    }

    // живая проверка команды проверки ключа, гонять вручную: cargo test --lib -- --ignored
    #[tokio::test]
    #[ignore]
    async fn client_id_check_live() {
        assert!(auth_check_client_id(client_id()).await.is_ok());
        assert!(auth_check_client_id("deadbeefdeadbeefdeadbeefdeadbeef".into())
            .await
            .is_err());
    }
}