// альбом, плейлист или микстейп youtube music по browseId.
// треки собираются постранично через continuation, с потолком на страницы

use serde_json::{json, Value};

use crate::api::core::error::ApiError;
use crate::api::core::models::Playlist;
use crate::api::core::source::yt_playlist_id;
use super::client::post_web;
use super::models::{
    collect, continuation_token, playlist_from_header, tracks_from_browse, tracks_from_response,
};

const MAX_TRACKS: usize = 1000;
const MAX_PAGES: usize = 10;

fn header_of(value: &Value) -> Option<&Value> {
    for key in [
        "musicDetailHeaderRenderer",
        "musicResponsiveHeaderRenderer",
        "musicImmersiveHeaderRenderer",
    ] {
        let mut found = Vec::new();
        collect(value, key, &mut found);
        if let Some(header) = found.first() {
            return Some(*header);
        }
    }
    None
}

fn empty_playlist(browse_id: &str, is_album: bool) -> Playlist {
    Playlist {
        id: yt_playlist_id(browse_id),
        playlist_type: Some(if is_album { "album" } else { "playlist" }.into()),
        is_album: Some(is_album),
        source: Some(super::models::SOURCE.into()),
        external_id: Some(browse_id.to_string()),
        ..Default::default()
    }
}

// id плейлиста из ссылки: list= или /browse/<id>, иначе считаем, что это browseId
pub fn browse_id_of(input: &str) -> String {
    let input = input.trim();
    if let Some(rest) = input.split("list=").nth(1) {
        return rest.split('&').next().unwrap_or(rest).to_string();
    }
    if let Some(rest) = input.split("/browse/").nth(1) {
        return rest.split('?').next().unwrap_or(rest).to_string();
    }
    input.to_string()
}

pub async fn playlist(browse_id: &str) -> Result<Playlist, ApiError> {    let browse_id = browse_id_of(browse_id);
    if browse_id.is_empty() {
        return Err(ApiError::Other("пустой id плейлиста".into()));
    }
    let is_album = browse_id.starts_with("MPREb_");
    let value = post_web("browse", json!({ "browseId": browse_id })).await?;

    let mut playlist = match header_of(&value) {
        Some(header) => playlist_from_header(header, &browse_id, is_album),
        None => empty_playlist(&browse_id, is_album),
    };

    let mut tracks = tracks_from_browse(&value);
    let mut next = continuation_token(&value);
    let mut pages = 0;
    while let Some(token) = next.clone() {
        if tracks.len() >= MAX_TRACKS || pages >= MAX_PAGES {
            break;
        }
        pages += 1;
        let page = post_web("browse", json!({ "continuation": token })).await?;
        for track in tracks_from_response(&page) {
            if !tracks.iter().any(|item| item.id == track.id) {
                tracks.push(track);
            }
        }
        next = continuation_token(&page);
    }

    // в альбоме у строк нет своей обложки: это одна и та же картинка релиза.
    // у плейлиста обложка общая для списка, а у трека своя, поэтому там не трогаем
    if is_album {
        if let Some(art) = playlist.artwork_url.clone() {
            for track in &mut tracks {
                track.artwork_url = Some(art.clone());
            }
        }
    }

    playlist.track_count = Some(tracks.len() as u64);
    playlist.tracks = tracks;
    Ok(playlist)
}

#[cfg(test)]
mod tests {
    use super::browse_id_of;

    #[test]
    fn browse_id_is_extracted_from_links() {
        assert_eq!(
            browse_id_of("https://music.youtube.com/playlist?list=VLPLabc&si=1"),
            "VLPLabc"
        );
        assert_eq!(
            browse_id_of("https://music.youtube.com/browse/MPREb_xyz"),
            "MPREb_xyz"
        );
        assert_eq!(browse_id_of("VLPLabc"), "VLPLabc");
    }
}
