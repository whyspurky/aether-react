// разбор файлов импорта: csv (spotify/soundiiz/tunemymusic), json, m3u/m3u8, xspf, txt
// лимиты проверяются здесь, до сопоставления и походов в сеть

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MAX_IMPORT_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_IMPORT_ENTRIES: usize = 20_000;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportedTrack {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    // номер строки/записи в исходном файле, нужен для отчета и ручной проверки
    pub line: usize,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ImportFormat {
    Csv,
    Json,
    M3u,
    Xspf,
    Txt,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedImport {
    pub format: ImportFormat,
    pub tracks: Vec<ImportedTrack>,
}

fn clean(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_string())
}

fn push_entry(out: &mut Vec<ImportedTrack>, entry: ImportedTrack) -> Result<(), String> {
    let title = entry.title.trim();
    if title.is_empty() {
        return Ok(());
    }
    if out.len() >= MAX_IMPORT_ENTRIES {
        return Err(format!("больше {MAX_IMPORT_ENTRIES} строк в файле"));
    }
    out.push(ImportedTrack {
        title: title.to_string(),
        ..entry
    });
    Ok(())
}

fn split_artist_title(raw: &str) -> (Option<String>, String) {
    let raw = raw.trim();
    for sep in [" - ", " – ", " — ", "\t-\t"] {
        if let Some((left, right)) = raw.split_once(sep) {
            let artist = clean(left);
            let title = clean(right).unwrap_or_default();
            if !title.is_empty() {
                return (artist, title);
            }
        }
    }
    (None, raw.to_string())
}

fn detect_format(filename: &str, content: &str) -> ImportFormat {
    let ext = filename
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let trimmed = content.trim_start();
    match ext.as_str() {
        "csv" => ImportFormat::Csv,
        "json" => ImportFormat::Json,
        "m3u" | "m3u8" => ImportFormat::M3u,
        "xspf" => ImportFormat::Xspf,
        "txt" => ImportFormat::Txt,
        "xml" if trimmed.to_ascii_lowercase().contains("<playlist") => ImportFormat::Xspf,
        _ => {
            let lower = trimmed.to_ascii_lowercase();
            if lower.starts_with("#extm3u") {
                ImportFormat::M3u
            } else if lower.starts_with('<') && lower.contains("<playlist") {
                ImportFormat::Xspf
            } else if lower.starts_with('[') || lower.starts_with('{') {
                ImportFormat::Json
            } else if trimmed
                .lines()
                .next()
                .is_some_and(|line| line.contains(',') && csv_header(line).is_some())
            {
                ImportFormat::Csv
            } else {
                ImportFormat::Txt
            }
        }
    }
}

pub fn parse_import(filename: &str, content: &str) -> Result<ParsedImport, String> {
    if content.len() > MAX_IMPORT_BYTES {
        return Err("файл больше 10 МБ".into());
    }
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let format = detect_format(filename, content);
    let tracks = match format {
        ImportFormat::Csv => parse_csv(content)?,
        ImportFormat::Json => parse_json(content)?,
        ImportFormat::M3u => parse_m3u(content)?,
        ImportFormat::Xspf => parse_xspf(content)?,
        ImportFormat::Txt => parse_txt(content)?,
    };
    Ok(ParsedImport { format, tracks })
}

// csv: кавычки, удвоенные кавычки и переводы строк внутри кавычек
fn csv_rows(input: &str) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if quoted {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    quoted = false;
                }
            } else {
                field.push(ch);
            }
            continue;
        }
        match ch {
            '"' if field.is_empty() => quoted = true,
            ',' => {
                row.push(std::mem::take(&mut field));
            }
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                row.push(std::mem::take(&mut field));
                rows.push(std::mem::take(&mut row));
            }
            '\n' => {
                row.push(std::mem::take(&mut field));
                rows.push(std::mem::take(&mut row));
            }
            other => field.push(other),
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    rows.into_iter()
        .filter(|row| row.iter().any(|cell| !cell.trim().is_empty()))
        .collect()
}

fn normalized_header(value: &str) -> String {
    value
        .trim()
        .trim_matches('"')
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn csv_header(line: &str) -> Option<bool> {
    let row = csv_rows(line).into_iter().next()?;
    Some(row.iter().any(|cell| {
        matches!(
            normalized_header(cell).as_str(),
            "title" | "track" | "track name" | "song" | "name" | "track name(s)"
        )
    }))
}

fn header_index(headers: &[String], names: &[&str]) -> Option<usize> {
    headers.iter().position(|header| names.contains(&header.as_str()))
}

fn header_index_contains(headers: &[String], needles: &[&str]) -> Option<usize> {
    headers.iter().position(|header| needles.iter().any(|needle| header.contains(needle)))
}

fn parse_duration_ms(raw: &str, header_is_ms: bool) -> Option<u64> {
    let value: f64 = raw.trim().parse().ok()?;
    if !value.is_finite() || value < 0.0 {
        return None;
    }
    if header_is_ms {
        Some(value.round() as u64)
    } else if value <= 10_000.0 {
        // без пометки ms короткие значения считаем секундами
        Some((value * 1000.0).round() as u64)
    } else {
        Some(value.round() as u64)
    }
}

fn parse_csv(content: &str) -> Result<Vec<ImportedTrack>, String> {
    let rows = csv_rows(content);
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let first = &rows[0];
    let headers: Vec<String> = first.iter().map(|cell| normalized_header(cell)).collect();
    let title_col = header_index(&headers, &["track name", "title", "track", "song", "name", "song title", "track_title"]);
    let mut start = 0usize;
    let (title_col, artist_col, album_col, duration_col, url_col) = if let Some(title_col) = title_col {
        start = 1;
        let artist_col = header_index(&headers, &["artist name(s)", "artist name", "artist", "artists", "artist(s)", "artist_name"])
            .or_else(|| header_index_contains(&headers, &["artist"]));
        (
            Some(title_col),
            artist_col,
            header_index(&headers, &["album name", "album", "album_title"]),
            header_index_contains(&headers, &["duration", "length"]),
            header_index_contains(&headers, &["uri", "url", "link", "permalink"]),
        )
    } else {
        // без заголовка считаем первую колонку названием, вторую артистом
        (Some(0), (first.len() > 1).then_some(1), None, None, None)
    };
    let duration_is_ms = duration_col.is_some_and(|col| headers[col].contains("ms"));
    let mut out = Vec::new();
    for (index, row) in rows.iter().enumerate().skip(start) {
        let cell = |col: Option<usize>| col.and_then(|col| row.get(col)).and_then(|value| clean(value));
        let Some(title) = cell(title_col) else {
            continue;
        };
        let entry = ImportedTrack {
            title,
            artist: cell(artist_col),
            album: cell(album_col),
            duration_ms: duration_col
                .and_then(|col| row.get(col))
                .and_then(|value| parse_duration_ms(value, duration_is_ms)),
            url: cell(url_col),
            line: index + 1,
        };
        push_entry(&mut out, entry)?;
    }
    Ok(out)
}

fn json_text(value: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(text) = value.get(*key).and_then(Value::as_str).and_then(clean) {
            return Some(text);
        }
    }
    None
}

fn json_artist(value: &Value) -> Option<String> {
    if let Some(artist) = value.get("artists").and_then(Value::as_array) {
        let names: Vec<String> = artist
            .iter()
            .filter_map(|item| {
                item.as_str()
                    .and_then(clean)
                    .or_else(|| item.get("name").and_then(Value::as_str).and_then(clean))
            })
            .collect();
        if !names.is_empty() {
            return Some(names.join(", "));
        }
    }
    json_text(value, &["artist", "artistName", "artist_name", "albumArtist"])
}

fn json_duration(value: &Value) -> Option<u64> {
    for key in ["durationMs", "duration_ms"] {
        if let Some(ms) = value.get(key).and_then(Value::as_f64) {
            if ms.is_finite() && ms >= 0.0 {
                return Some(ms.round() as u64);
            }
        }
    }
    let raw = value.get("duration").and_then(Value::as_f64)?;
    if !raw.is_finite() || raw < 0.0 {
        return None;
    }
    if raw <= 10_000.0 {
        Some((raw * 1000.0).round() as u64)
    } else {
        Some(raw.round() as u64)
    }
}

fn json_url(value: &Value) -> Option<String> {
    json_text(value, &["url", "permalink_url", "uri", "location"])
        .or_else(|| json_text(value.get("external_urls")?, &["spotify"]))
}

fn push_json_item(out: &mut Vec<ImportedTrack>, item: &Value, index: usize) -> Result<(), String> {
    match item {
        Value::String(text) => {
            let (artist, title) = split_artist_title(text);
            push_entry(out, ImportedTrack {
                title,
                artist,
                album: None,
                duration_ms: None,
                url: None,
                line: index + 1,
            })
        }
        Value::Object(_) => {
            let item = item.get("track").filter(|inner| inner.is_object()).unwrap_or(item);
            let Some(title) = json_text(item, &["title", "trackName", "track_name", "name", "track"]) else {
                return Ok(());
            };
            let entry = ImportedTrack {
                title,
                artist: json_artist(item),
                album: json_text(item, &["album", "albumName", "album_name"]).or_else(|| {
                    item.get("album").and_then(|album| json_text(album, &["name"]))
                }),
                duration_ms: json_duration(item),
                url: json_url(item),
                line: index + 1,
            };
            push_entry(out, entry)
        }
        _ => Ok(()),
    }
}

fn parse_json(content: &str) -> Result<Vec<ImportedTrack>, String> {
    let value: Value = serde_json::from_str(content).map_err(|err| format!("json импорта: {err}"))?;
    let items: Vec<&Value> = match &value {
        Value::Array(items) => items.iter().collect(),
        Value::Object(map) => {
            if let Some(Value::Array(items)) = map.get("tracks").or_else(|| map.get("items")) {
                items.iter().collect()
            } else {
                vec![&value]
            }
        }
        _ => Vec::new(),
    };
    let mut out = Vec::new();
    for (index, item) in items.iter().enumerate() {
        push_json_item(&mut out, item, index)?;
    }
    Ok(out)
}

fn parse_m3u(content: &str) -> Result<Vec<ImportedTrack>, String> {
    let mut out = Vec::new();
    let mut pending: Option<(Option<String>, String, Option<u64>, Option<usize>)> = None;
    for (index, raw) in content.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            if let Some((artist, title, duration, line_no)) = pending.take() {
                push_entry(&mut out, ImportedTrack {
                    title,
                    artist,
                    album: None,
                    duration_ms: duration,
                    url: None,
                    line: line_no.unwrap_or(0),
                })?;
            }
            let (duration, name) = rest.split_once(',').unwrap_or(("", rest));
            let seconds = duration.trim().parse::<f64>().ok().filter(|value| *value >= 0.0);
            let (artist, title) = split_artist_title(name);
            pending = Some((artist, title, seconds.map(|v| (v * 1000.0).round() as u64), Some(index + 1)));
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if let Some((artist, title, duration, line_no)) = pending.take() {
            push_entry(&mut out, ImportedTrack {
                title,
                artist,
                album: None,
                duration_ms: duration,
                url: Some(line.to_string()),
                line: line_no.unwrap_or(0),
            })?;
            continue;
        }
        let path = line.rsplit('/').next().unwrap_or(line);
        let path = path.split('?').next().unwrap_or(path);
        let decoded = urlencoding::decode(path).map(|value| value.into_owned()).unwrap_or_else(|_| path.to_string());
        push_entry(&mut out, ImportedTrack {
            title: decoded,
            artist: None,
            album: None,
            duration_ms: None,
            url: Some(line.to_string()),
            line: index + 1,
        })?;
    }
    if let Some((artist, title, duration, line_no)) = pending {
        push_entry(&mut out, ImportedTrack {
            title,
            artist,
            album: None,
            duration_ms: duration,
            url: None,
            line: line_no.unwrap_or(0),
        })?;
    }
    Ok(out)
}

fn xml_decode(value: &str) -> String {
    value
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
        .trim()
        .to_string()
}

fn xml_tag(block: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let lower = block.to_ascii_lowercase();
    let start = lower.find(&open)? + open.len();
    let after_name = block[start..].find('>')? + start + 1;
    let end_rel = lower[after_name..].find(&close)?;
    Some(xml_decode(&block[after_name..after_name + end_rel]))
}

fn parse_xspf(content: &str) -> Result<Vec<ImportedTrack>, String> {
    let mut out = Vec::new();
    let lower = content.to_ascii_lowercase();
    let mut cursor = 0usize;
    let mut index = 0usize;
    while let Some(start_rel) = lower[cursor..].find("<track") {
        let start = cursor + start_rel;
        let Some(open_end_rel) = lower[start..].find('>') else {
            break;
        };
        let open_end = start + open_end_rel;
        if lower[start..open_end].ends_with('/') {
            cursor = open_end + 1;
            continue;
        }
        let Some(end_rel) = lower[open_end..].find("</track>") else {
            break;
        };
        let block = &content[open_end + 1..open_end + end_rel];
        let title = xml_tag(block, "title").unwrap_or_default();
        let location = xml_tag(block, "location");
        let title = if title.trim().is_empty() {
            location
                .as_deref()
                .and_then(|loc| loc.rsplit('/').next())
                .map(|name| name.to_string())
                .unwrap_or_default()
        } else {
            title
        };
        let duration_ms = xml_tag(block, "duration")
            .and_then(|value| value.parse::<u64>().ok());
        push_entry(&mut out, ImportedTrack {
            title,
            artist: xml_tag(block, "creator"),
            album: xml_tag(block, "album"),
            duration_ms,
            url: location,
            line: index + 1,
        })?;
        index += 1;
        cursor = open_end + end_rel + "</track>".len();
    }
    Ok(out)
}

fn parse_txt(content: &str) -> Result<Vec<ImportedTrack>, String> {
    if content.lines().count() > MAX_IMPORT_ENTRIES {
        return Err(format!("больше {MAX_IMPORT_ENTRIES} строк в файле"));
    }
    let mut out = Vec::new();
    for (index, raw) in content.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (artist, title) = split_artist_title(line);
        push_entry(&mut out, ImportedTrack {
            title,
            artist,
            album: None,
            duration_ms: None,
            url: None,
            line: index + 1,
        })?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spotify_csv_with_quotes_commas_and_ms_duration() {
        let csv = "Track URI,Track Name,Artist Name(s),Album Name,Duration (ms)\r\nspotify:track:1,\"Hello, \"\"World\"\"\",Artist A,Album X,213000\r\nspotify:track:2,Second,Artist B,Album Y,180500\r\n";
        let parsed = parse_import("playlist.csv", csv).unwrap();
        assert_eq!(parsed.format, ImportFormat::Csv);
        assert_eq!(parsed.tracks.len(), 2);
        assert_eq!(parsed.tracks[0].title, "Hello, \"World\"");
        assert_eq!(parsed.tracks[0].artist.as_deref(), Some("Artist A"));
        assert_eq!(parsed.tracks[0].duration_ms, Some(213_000));
        assert_eq!(parsed.tracks[0].url.as_deref(), Some("spotify:track:1"));
        assert_eq!(parsed.tracks[1].line, 3);
    }

    #[test]
    fn soundiiz_and_tunemymusic_headers_are_recognized() {
        let soundiiz = "Track,Artist,Album,ISRC\nSong One,Artist One,Album One,US123\n";
        let parsed = parse_import("soundiiz.csv", soundiiz).unwrap();
        assert_eq!(parsed.tracks.len(), 1);
        assert_eq!(parsed.tracks[0].title, "Song One");
        assert_eq!(parsed.tracks[0].artist.as_deref(), Some("Artist One"));
        let tune = "Title,Artist,Album,Duration\nSong Two,Artist Two,Album Two,205\n";
        let parsed = parse_import("tunemymusic.csv", tune).unwrap();
        assert_eq!(parsed.tracks[0].duration_ms, Some(205_000));
        // csv без заголовка: первая колонка название, вторая артист
        let bare = "Just Song,Just Artist\n";
        let parsed = parse_import("bare.csv", bare).unwrap();
        assert_eq!(parsed.tracks[0].title, "Just Song");
    }

    #[test]
    fn json_accepts_arrays_nested_tracks_and_strings() {
        let json = r#"[
            {"title":"A","artist":"X","duration":180000,"url":"https://soundcloud.com/x/a"},
            {"track":{"trackName":"B","artists":[{"name":"Y"}],"duration_ms":200000}},
            {"name":"C","artistName":"Z","duration":210},
            "W - D"
        ]"#;
        let parsed = parse_import("list.json", json).unwrap();
        assert_eq!(parsed.format, ImportFormat::Json);
        assert_eq!(parsed.tracks.len(), 4);
        assert_eq!(parsed.tracks[0].duration_ms, Some(180_000));
        assert_eq!(parsed.tracks[1].title, "B");
        assert_eq!(parsed.tracks[1].artist.as_deref(), Some("Y"));
        assert_eq!(parsed.tracks[2].duration_ms, Some(210_000));
        assert_eq!(parsed.tracks[3].title, "D");
        assert_eq!(parsed.tracks[3].artist.as_deref(), Some("W"));
        let root = r#"{"tracks":[{"title":"Root","artist":"R"}]}"#;
        assert_eq!(parse_import("root.json", root).unwrap().tracks[0].title, "Root");
    }

    #[test]
    fn m3u_parses_extinf_urls_and_plain_urls() {
        let m3u = "#EXTM3U\n#EXTINF:123,Artist - Title\nhttps://soundcloud.com/artist/title\n#EXTINF:45,No Artist\nhttps://soundcloud.com/x/no-artist\nhttps://soundcloud.com/direct/plain.mp3\n";
        let parsed = parse_import("list.m3u8", m3u).unwrap();
        assert_eq!(parsed.format, ImportFormat::M3u);
        assert_eq!(parsed.tracks.len(), 3);
        assert_eq!(parsed.tracks[0].title, "Title");
        assert_eq!(parsed.tracks[0].artist.as_deref(), Some("Artist"));
        assert_eq!(parsed.tracks[0].duration_ms, Some(123_000));
        assert_eq!(parsed.tracks[0].url.as_deref(), Some("https://soundcloud.com/artist/title"));
        assert_eq!(parsed.tracks[1].title, "No Artist");
        assert_eq!(parsed.tracks[2].title, "plain.mp3");
    }

    #[test]
    fn xspf_reads_tags_and_decodes_entities() {
        let xspf = r#"<?xml version="1.0"?><playlist version="1"><trackList>
            <track><title>Rock &amp; Roll</title><creator>Band</creator><album>LP</album><location>https://soundcloud.com/b/r</location><duration>213000</duration></track>
            <track><location>https://soundcloud.com/b/only-location</location></track>
        </trackList></playlist>"#;
        let parsed = parse_import("list.xspf", xspf).unwrap();
        assert_eq!(parsed.format, ImportFormat::Xspf);
        assert_eq!(parsed.tracks[0].title, "Rock & Roll");
        assert_eq!(parsed.tracks[0].artist.as_deref(), Some("Band"));
        assert_eq!(parsed.tracks[0].album.as_deref(), Some("LP"));
        assert_eq!(parsed.tracks[0].duration_ms, Some(213_000));
        assert_eq!(parsed.tracks[1].title, "only-location");
    }

    #[test]
    fn txt_splits_artist_title_and_skips_comments() {
        let txt = "# comment\n\nArtist A - Song One\nSong Two Without Artist\nArtist B – Song Three\n";
        let parsed = parse_import("list.txt", txt).unwrap();
        assert_eq!(parsed.format, ImportFormat::Txt);
        assert_eq!(parsed.tracks.len(), 3);
        assert_eq!(parsed.tracks[0].artist.as_deref(), Some("Artist A"));
        assert_eq!(parsed.tracks[0].title, "Song One");
        assert_eq!(parsed.tracks[1].title, "Song Two Without Artist");
        assert_eq!(parsed.tracks[1].artist, None);
        assert_eq!(parsed.tracks[2].title, "Song Three");
    }

    #[test]
    fn limits_and_bom_are_enforced() {
        assert!(parse_import("big.txt", &"a".repeat(MAX_IMPORT_BYTES + 1)).is_err());
        let mut many = String::new();
        for i in 0..=MAX_IMPORT_ENTRIES {
            many.push_str(&format!("line {i}\n"));
        }
        assert!(parse_import("many.txt", &many).is_err());
        let parsed = parse_import("bom.txt", "\u{feff}A - B\n").unwrap();
        assert_eq!(parsed.tracks[0].title, "B");
        assert_eq!(parse_import("bad.json", "{not json").unwrap_err().contains("json"), true);
    }

    #[test]
    fn format_is_sniffed_without_extension() {
        assert_eq!(parse_import("export", "#EXTM3U\nA - B\n").unwrap().format, ImportFormat::M3u);
        assert_eq!(parse_import("export", "[{\"title\":\"A\"}]").unwrap().format, ImportFormat::Json);
        assert_eq!(parse_import("export", "Title,Artist\nA,B\n").unwrap().format, ImportFormat::Csv);
        assert_eq!(parse_import("export", "A - B\n").unwrap().format, ImportFormat::Txt);
    }
}
