// поиск youtube music. песни идут через параметр вкладки, альбомы и плейлисты
// обычным поиском: у него один continuation token на все секции, поэтому
// пагинация не рвется

use serde_json::{json, Value};

use crate::api::core::error::ApiError;
use crate::api::core::models::{Playlist, Track};
use super::client::post_web;
use super::models::{continuation_token, playlists_from_response, tracks_from_response};

// параметры protobuf вкладок в base64, как их ждет json innertube
const PARAM_SONGS: &str = "EgWKAQIIAWoKEAkQBRAKEAMQBA==";
const PARAM_ALBUMS: &str = "EgWKAQIYAWoKEAkQChAFEAMQBA==";
const PARAM_PLAYLISTS: &str = "EgWKAQIoAWoKEAkQChAFEAMQBA==";

// у альбомов и плейлистов разные continuation-токены: храним оба в одном
// непрозрачном курсоре для фронта
fn encode_cursor(albums: Option<String>, playlists: Option<String>) -> Option<String> {
    if albums.is_none() && playlists.is_none() {
        return None;
    }
    Some(format!(
        "a:{}|p:{}",
        albums.unwrap_or_default(),
        playlists.unwrap_or_default()
    ))
}

fn decode_cursor(cursor: &str) -> (Option<String>, Option<String>) {
    let mut albums = None;
    let mut playlists = None;
    for part in cursor.split('|') {
        if let Some(value) = part.strip_prefix("a:") {
            if !value.is_empty() {
                albums = Some(value.to_string());
            }
        }
        if let Some(value) = part.strip_prefix("p:") {
            if !value.is_empty() {
                playlists = Some(value.to_string());
            }
        }
    }
    (albums, playlists)
}

pub struct SearchPage<T> {
    pub items: Vec<T>,
    pub next: Option<String>,
}

async fn request(query: &str, params: Option<&str>, continuation: Option<&str>) -> Result<Value, ApiError> {
    let body = match continuation {
        Some(token) => json!({ "continuation": token }),
        None => match params {
            Some(params) => json!({ "query": query, "params": params }),
            None => json!({ "query": query }),
        },
    };
    post_web("search", body).await
}

pub async fn search_tracks(
    query: &str,
    _limit: usize,
    continuation: Option<&str>,
) -> Result<SearchPage<Track>, ApiError> {
    let value = request(query, Some(PARAM_SONGS), continuation).await?;
    let mut items = tracks_from_response(&value);
    let mut next = continuation_token(&value);

    // параметры вкладок youtube меняет молча: пустая выдача это повод
    // повторить обычным поиском и отфильтровать песни
    if items.is_empty() && continuation.is_none() {
        let fallback = request(query, None, None).await?;
        items = tracks_from_response(&fallback);
        next = continuation_token(&fallback);
    }

    Ok(SearchPage { items, next })
}

pub async fn search_playlists(
    query: &str,
    _limit: usize,
    continuation: Option<&str>,
) -> Result<SearchPage<Playlist>, ApiError> {
    let (album_token, playlist_token) = continuation
        .map(decode_cursor)
        .unwrap_or((None, None));

    // на первой странице тянем обе секции, дальше только те, у которых есть токен
    let albums_wanted = continuation.is_none() || album_token.is_some();
    let playlists_wanted = continuation.is_none() || playlist_token.is_some();
    let albums_fut = async {
        let value: Option<Value> = if albums_wanted {
            Some(request(query, Some(PARAM_ALBUMS), album_token.as_deref()).await?)
        } else {
            None
        };
        Ok::<Option<Value>, ApiError>(value)
    };
    let playlists_fut = async {
        let value: Option<Value> = if playlists_wanted {
            Some(request(query, Some(PARAM_PLAYLISTS), playlist_token.as_deref()).await?)
        } else {
            None
        };
        Ok::<Option<Value>, ApiError>(value)
    };
    let (albums, playlists) = tokio::try_join!(albums_fut, playlists_fut)?;

    let mut items = Vec::new();
    let mut next_albums = None;
    let mut next_playlists = None;
    if let Some(albums) = &albums {
        items.extend(playlists_from_response(albums));
        next_albums = continuation_token(albums);
    }
    if let Some(playlists) = &playlists {
        items.extend(playlists_from_response(playlists));
        next_playlists = continuation_token(playlists);
    }

    let mut seen = std::collections::HashSet::new();
    items.retain(|item| seen.insert(item.id));

    // параметры вкладок могли протухнуть: одна страница обычного поиска
    // лучше пустого экрана, пагинацию в этом случае не обещаем
    if items.is_empty() && continuation.is_none() {
        let fallback = request(query, None, None).await?;
        let mut items = playlists_from_response(&fallback);
        let mut seen = std::collections::HashSet::new();
        items.retain(|item| seen.insert(item.id));
        return Ok(SearchPage { items, next: None });
    }

    Ok(SearchPage {
        items,
        next: encode_cursor(next_albums, next_playlists),
    })
}

#[cfg(test)]
mod tests {
    // разбор ответа покрыт тестами models.rs, здесь только контракт параметров
    #[test]
    fn params_are_base64_with_padding() {
        assert!(super::PARAM_SONGS.ends_with("=="));
        assert!(!super::PARAM_SONGS.contains('%'));
    }
}
