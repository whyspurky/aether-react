// разбор ответов innertube youtube music: рендереры превращаются в общий
// контракт Track/Playlist/User, который уже умеет рисовать фронт.
// парсер терпимый: ищет рендереры рекурсивно и не падает на незнакомой верстке

use serde_json::Value;

use crate::api::core::models::{Playlist, Track, User};
use crate::api::core::source::{yt_playlist_id, yt_track_id};
use super::client::MUSIC_ORIGIN;

pub const SOURCE: &str = "ytmusic";

// рекурсивно собирает значения по ключу: структура ответов youtube меняется
// чаще, чем имена рендереров, поэтому точные пути здесь плохая идея
pub fn collect<'a>(value: &'a Value, key: &str, out: &mut Vec<&'a Value>) {
    match value {
        Value::Object(map) => {
            if let Some(found) = map.get(key) {
                out.push(found);
            }
            for child in map.values() {
                collect(child, key, out);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect(item, key, out);
            }
        }
        _ => {}
    }
}

pub fn text(value: &Value) -> String {
    if let Some(text) = value.as_str() {
        return text.to_string();
    }
    if let Some(text) = value.get("simpleText").and_then(|value| value.as_str()) {
        return text.to_string();
    }
    if let Some(runs) = value.get("runs").and_then(|value| value.as_array()) {
        return runs
            .iter()
            .filter_map(|run| run.get("text").and_then(|value| value.as_str()))
            .collect::<Vec<_>>()
            .join("");
    }
    String::new()
}

fn flex_text(renderer: &Value, index: usize) -> String {
    renderer
        .get("flexColumns")
        .and_then(|value| value.as_array())
        .and_then(|columns| columns.get(index))
        .and_then(|column| column.get("musicResponsiveListItemFlexColumnRenderer"))
        .and_then(|column| column.get("text"))
        .map(text)
        .unwrap_or_default()
}

fn fixed_text(renderer: &Value) -> String {
    renderer
        .get("fixedColumns")
        .and_then(|value| value.as_array())
        .and_then(|columns| columns.first())
        .and_then(|column| column.get("musicResponsiveListItemFixedColumnRenderer"))
        .and_then(|column| column.get("text"))
        .map(text)
        .unwrap_or_default()
}

// обложка ищется по фиксированным путям: рекурсивный поиск любого ключа
// thumbnails подхватывал аватар артиста и миниатюры меню, из-за чего
// «слабую» картинку приходилось угадывать по домену
const THUMBNAIL_PATHS: [&[&str]; 4] = [
    &["thumbnail", "musicThumbnailRenderer", "thumbnail", "thumbnails"],
    &["thumbnail", "croppedSquareThumbnailRenderer", "thumbnail", "thumbnails"],
    &["thumbnailRenderer", "musicThumbnailRenderer", "thumbnail", "thumbnails"],
    &["thumbnail", "thumbnails"],
];

// размер, который youtube вписал в url: width и height приходят не всегда,
// а =w544-h544 или =s544 есть почти всегда
fn url_side(url: &str) -> u64 {
    let tail = url.rsplit('=').next().unwrap_or_default();
    tail.chars()
        .skip(1)
        .take_while(|c| c.is_ascii_digit())
        .collect::<String>()
        .parse()
        .unwrap_or(0)
}

// самый большой по площади: youtube music отдаёт список по возрастанию,
// а размеры бывают не у всех элементов
fn largest(list: &Value) -> Option<String> {
    let items = list.as_array()?;
    let mut best: Option<(&str, u64)> = None;
    for item in items {
        let Some(url) = item.get("url").and_then(Value::as_str) else {
            continue;
        };
        let area = item.get("width").and_then(Value::as_u64).unwrap_or(0)
            * item.get("height").and_then(Value::as_u64).unwrap_or(0);
        let side = url_side(url);
        let score = match area {
            0 => side * side,
            area => area,
        };
        let better = match best {
            None => true,
            Some((_, best_score)) => score >= best_score,
        };
        if better {
            best = Some((url, score));
        }
    }
    best.map(|(url, _)| url.to_string())
}

fn thumb_url(renderer: &Value) -> Option<String> {
    THUMBNAIL_PATHS.iter().find_map(|path| {
        let mut node = renderer;
        for key in *path {
            node = node.get(*key)?;
        }
        largest(node)
    })
}

// у строки плейлиста миниатюры часто нет, а у видео она есть всегда
fn video_thumbnail(video_id: &str) -> String {
    format!("https://i.ytimg.com/vi/{video_id}/hqdefault.jpg")
}

pub fn duration_ms(text: &str) -> u64 {
    let parts: Vec<u64> = text
        .trim()
        .split(':')
        .filter_map(|part| part.trim().parse::<u64>().ok())
        .collect();
    match parts.as_slice() {
        [minutes, seconds] => (minutes * 60 + seconds) * 1000,
        [hours, minutes, seconds] => (hours * 3600 + minutes * 60 + seconds) * 1000,
        _ => 0,
    }
}

fn looks_like_duration(text: &str) -> bool {
    let parts: Vec<&str> = text.trim().split(':').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return false;
    }
    parts.iter().all(|part| {
        !part.is_empty() && part.len() <= 2 && part.chars().all(|c| c.is_ascii_digit())
    })
}

fn video_id(renderer: &Value) -> Option<String> {
    if let Some(id) = renderer
        .get("playlistItemData")
        .and_then(|value| value.get("videoId"))
        .and_then(|value| value.as_str())
    {
        return Some(id.to_string());
    }
    if let Some(id) = renderer
        .get("navigationEndpoint")
        .and_then(|value| value.get("watchEndpoint"))
        .and_then(|value| value.get("videoId"))
        .and_then(|value| value.as_str())
    {
        return Some(id.to_string());
    }
    let mut endpoints = Vec::new();
    collect(renderer, "watchEndpoint", &mut endpoints);
    endpoints
        .first()
        .and_then(|endpoint| endpoint.get("videoId"))
        .and_then(|value| value.as_str())
        .map(String::from)
}

fn browse_id(renderer: &Value) -> Option<String> {
    renderer
        .get("navigationEndpoint")
        .and_then(|value| value.get("browseEndpoint"))
        .and_then(|value| value.get("browseId"))
        .and_then(|value| value.as_str())
        .map(String::from)
}

pub fn is_playlist_browse(browse_id: &str) -> bool {
    browse_id.starts_with("MPREb_") || browse_id.starts_with("VL")
}

// субтитр трека: артист • альбом • 3:45, у альбомов: артист • 2024
fn subtitle_parts(renderer: &Value) -> Vec<String> {
    flex_text(renderer, 1)
        .split('•')
        .map(|part| part.trim().to_string())
        .filter(|part| !part.is_empty())
        .collect()
}

pub fn track_from_renderer(renderer: &Value) -> Option<Track> {
    let video_id = video_id(renderer)?;
    let title = flex_text(renderer, 0);
    if title.is_empty() {
        return None;
    }
    let parts = subtitle_parts(renderer);
    let artist = parts.first().cloned().unwrap_or_default();
    let duration_text = fixed_text(renderer);
    let duration_text = if duration_text.is_empty() {
        parts
            .iter()
            .rev()
            .find(|part| looks_like_duration(part))
            .cloned()
            .unwrap_or_default()
    } else {
        duration_text
    };

    Some(Track {
        id: yt_track_id(&video_id),
        title,
        permalink_url: format!("{MUSIC_ORIGIN}/watch?v={video_id}"),
        duration: duration_ms(&duration_text),
        artwork_url: thumb_url(renderer).or_else(|| Some(video_thumbnail(&video_id))),
        user: Some(User {
            id: 0,
            username: artist,
            ..Default::default()
        }),
        streamable: Some(true),
        source: Some(SOURCE.into()),
        external_id: Some(video_id),
        ..Default::default()
    })
}

pub fn playlist_from_renderer(renderer: &Value) -> Option<Playlist> {
    let browse_id = browse_id(renderer)?;
    if !is_playlist_browse(&browse_id) {
        return None;
    }
    // list-рендерер держит заголовок в flexColumns, карусельный в title
    let mut title = flex_text(renderer, 0);
    if title.is_empty() {
        title = renderer.get("title").map(text).unwrap_or_default();
    }
    if title.is_empty() {
        return None;
    }
    let parts = if subtitle_parts(renderer).is_empty() {
        renderer
            .get("subtitle")
            .map(text)
            .unwrap_or_default()
            .split('•')
            .map(|part| part.trim().to_string())
            .filter(|part| !part.is_empty())
            .collect()
    } else {
        subtitle_parts(renderer)
    };
    let artist = parts.first().cloned().unwrap_or_default();
    let is_album = browse_id.starts_with("MPREb_");
    Some(Playlist {
        id: yt_playlist_id(&browse_id),
        title,
        permalink_url: Some(format!("{MUSIC_ORIGIN}/browse/{browse_id}")),
        artwork_url: thumb_url(renderer),
        user: Some(User {
            id: 0,
            username: artist,
            ..Default::default()
        }),
        playlist_type: Some(if is_album { "album" } else { "playlist" }.into()),
        is_album: Some(is_album),
        source: Some(SOURCE.into()),
        external_id: Some(browse_id),
        ..Default::default()
    })
}

// шапка альбома или плейлиста: musicDetailHeaderRenderer или
// musicResponsiveHeaderRenderer, поля ищем терпимо
pub fn playlist_from_header(header: &Value, browse_id: &str, is_album: bool) -> Playlist {
    let mut title_values = Vec::new();
    if let Some(title) = header.get("title") {
        title_values.push(title);
    }
    let title = title_values.first().map(|value| text(value)).unwrap_or_default();
    let subtitle = header
        .get("subtitle")
        .or_else(|| header.get("straplineTextOne"))
        .map(text)
        .unwrap_or_default();
    let artist = subtitle
        .split('•')
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    Playlist {
        id: yt_playlist_id(browse_id),
        title,
        permalink_url: Some(format!("{MUSIC_ORIGIN}/browse/{browse_id}")),
        artwork_url: thumb_url(header),
        user: Some(User {
            id: 0,
            username: artist,
            ..Default::default()
        }),
        playlist_type: Some(if is_album { "album" } else { "playlist" }.into()),
        is_album: Some(is_album),
        source: Some(SOURCE.into()),
        external_id: Some(browse_id.to_string()),
        ..Default::default()
    }
}

pub fn tracks_from_response(value: &Value) -> Vec<Track> {
    let mut renderers = Vec::new();
    collect(value, "musicResponsiveListItemRenderer", &mut renderers);
    let mut out: Vec<Track> = Vec::new();
    for renderer in renderers {
        if let Some(track) = track_from_renderer(renderer) {
            if !out.iter().any(|item| item.id == track.id) {
                out.push(track);
            }
        }
    }
    out
}

// на странице альбома/плейлиста есть и рекомендации: берем только первую полку,
// иначе в треклист попадут чужие песни
pub fn tracks_from_browse(value: &Value) -> Vec<Track> {
    let mut shelves = Vec::new();
    collect(value, "musicPlaylistShelfRenderer", &mut shelves);
    collect(value, "musicShelfRenderer", &mut shelves);
    let Some(shelf) = shelves.first() else {
        return tracks_from_response(value);
    };
    let mut renderers = Vec::new();
    collect(shelf, "musicResponsiveListItemRenderer", &mut renderers);
    let mut out: Vec<Track> = Vec::new();
    for renderer in renderers {
        if let Some(track) = track_from_renderer(renderer) {
            if !out.iter().any(|item| item.id == track.id) {
                out.push(track);
            }
        }
    }
    if out.is_empty() {
        tracks_from_response(value)
    } else {
        out
    }
}

pub fn playlists_from_response(value: &Value) -> Vec<Playlist> {
    let mut renderers = Vec::new();
    collect(value, "musicResponsiveListItemRenderer", &mut renderers);
    collect(value, "musicTwoRowItemRenderer", &mut renderers);
    let mut out: Vec<Playlist> = Vec::new();
    for renderer in renderers {
        if let Some(playlist) = playlist_from_renderer(renderer) {
            if !out.iter().any(|item| item.id == playlist.id) {
                out.push(playlist);
            }
        }
    }
    out
}

pub fn continuation_token(value: &Value) -> Option<String> {
    let mut commands = Vec::new();
    collect(value, "continuationCommand", &mut commands);
    commands
        .first()
        .and_then(|command| command.get("token"))
        .and_then(|value| value.as_str())
        .map(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn song_renderer(video_id: &str, title: &str, artist: &str, duration: &str) -> Value {
        json!({
            "playlistItemData": { "videoId": video_id },
            "flexColumns": [
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [{ "text": title }] } } },
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [
                    { "text": artist }, { "text": " • " }, { "text": "album" }, { "text": " • " }, { "text": duration }
                ] } } }
            ],
            "fixedColumns": [
                { "musicResponsiveListItemFixedColumnRenderer": { "text": { "runs": [{ "text": duration }] } } }
            ],
            "thumbnail": { "musicThumbnailRenderer": { "thumbnail": { "thumbnails": [
                { "url": "https://img/small" }, { "url": "https://img/big" }
            ] } } }
        })
    }

    #[test]
    fn song_renderer_maps_to_track() {
        let track = track_from_renderer(&song_renderer("dQw4w9WgXcQ", "song", "artist", "3:45")).unwrap();
        assert_eq!(track.title, "song");
        assert_eq!(track.duration, 225_000);
        assert_eq!(track.user.unwrap().username, "artist");
        assert_eq!(track.artwork_url.as_deref(), Some("https://img/big"));
        assert_eq!(track.source.as_deref(), Some("ytmusic"));
        assert_eq!(track.external_id.as_deref(), Some("dQw4w9WgXcQ"));
        assert_eq!(track.id, yt_track_id("dQw4w9WgXcQ"));
    }

    #[test]
    fn thumbnail_picks_the_largest_not_the_last() {
        let renderer = json!({
            "playlistItemData": { "videoId": "abc" },
            "flexColumns": [
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "simpleText": "song" } } },
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [
                    { "text": "artist" }, { "text": " • 3:00" }
                ] } } }
            ],
            "thumbnail": { "musicThumbnailRenderer": { "thumbnail": { "thumbnails": [
                { "url": "https://img/544", "width": 544, "height": 544 },
                { "url": "https://img/120", "width": 120, "height": 120 }
            ] } } }
        });
        let track = track_from_renderer(&renderer).unwrap();
        assert_eq!(track.artwork_url.as_deref(), Some("https://img/544"));
    }

    #[test]
    fn thumbnail_size_comes_from_the_url_when_dimensions_are_missing() {
        let renderer = json!({
            "playlistItemData": { "videoId": "abc" },
            "flexColumns": [
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "simpleText": "song" } } },
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [
                    { "text": "artist" }, { "text": " • 3:00" }
                ] } } }
            ],
            "thumbnail": { "musicThumbnailRenderer": { "thumbnail": { "thumbnails": [
                { "url": "https://lh3.googleusercontent.com/abc=w544-h544-l90-rj" },
                { "url": "https://lh3.googleusercontent.com/abc=w60-h60-l90-rj" }
            ] } } }
        });
        let track = track_from_renderer(&renderer).unwrap();
        assert_eq!(
            track.artwork_url.as_deref(),
            Some("https://lh3.googleusercontent.com/abc=w544-h544-l90-rj")
        );
    }

    #[test]
    fn row_without_thumbnail_gets_the_video_still() {
        let renderer = json!({
            "playlistItemData": { "videoId": "abc" },
            "flexColumns": [
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "simpleText": "song" } } },
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [
                    { "text": "artist" }, { "text": " • 3:00" }
                ] } } }
            ]
        });
        let track = track_from_renderer(&renderer).unwrap();
        assert_eq!(
            track.artwork_url.as_deref(),
            Some("https://i.ytimg.com/vi/abc/hqdefault.jpg")
        );
    }

    #[test]
    fn artist_avatar_is_not_taken_for_the_cover() {
        let renderer = json!({
            "playlistItemData": { "videoId": "abc" },
            "flexColumns": [
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "simpleText": "song" } } },
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [
                    { "text": "artist" }, { "text": " • 3:00" }
                ] } } }
            ],
            "menu": { "thumbnails": [{ "url": "https://yt3.ggpht.com/avatar=s88" }] },
            "thumbnail": { "musicThumbnailRenderer": { "thumbnail": { "thumbnails": [
                { "url": "https://img/544", "width": 544, "height": 544 }
            ] } } }
        });
        let track = track_from_renderer(&renderer).unwrap();
        assert_eq!(track.artwork_url.as_deref(), Some("https://img/544"));
    }

    #[test]
    fn playlist_renderer_is_recognized_by_browse_prefix() {
        let renderer = json!({
            "navigationEndpoint": { "browseEndpoint": { "browseId": "MPREb_abc" } },
            "flexColumns": [
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "simpleText": "album" } } },
                { "musicResponsiveListItemFlexColumnRenderer": { "text": { "runs": [{ "text": "artist" }, { "text": " • 2024" }] } } }
            ]
        });
        let playlist = playlist_from_renderer(&renderer).unwrap();
        assert_eq!(playlist.title, "album");
        assert_eq!(playlist.is_album, Some(true));
        assert_eq!(playlist.external_id.as_deref(), Some("MPREb_abc"));
    }

    #[test]
    fn duration_parses_minutes_and_hours() {
        assert_eq!(duration_ms("3:45"), 225_000);
        assert_eq!(duration_ms("1:02:03"), 3_723_000);
        assert_eq!(duration_ms(""), 0);
        assert!(looks_like_duration("3:45"));
        assert!(!looks_like_duration("2024"));
    }

    #[test]
    fn continuation_token_is_found_deep() {
        let value = json!({
            "contents": [{ "continuationItemRenderer": { "continuationEndpoint": {
                "continuationCommand": { "token": "abc" }
            } } }]
        });
        assert_eq!(continuation_token(&value).as_deref(), Some("abc"));
    }
}
