use serde::Serialize;

use super::quality::AudioQuality;

// почему резолв не дал поток: кэш по этому признаку решает, что запоминать
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StreamFail {
    // формат есть, но только зашифрованный (widevine), локально не играем
    Encrypted,
    // ни одного пригодного формата
    NoFormats,
    // сервис закрыл трек для страны слушателя
    Geo,
    // капча-заглушка: сеть заблокирована, перебор клиентов бесполезен
    Blocked,
    // форматы были, но ни один не отдался: это сеть или протухший id, запоминать нельзя
    Unavailable,
    // есть только 30-секундное превью, а полный трек нужен
    PreviewOnly,
}

#[derive(Clone, Debug)]
pub struct StreamError {
    pub message: String,
    pub fail: StreamFail,
}

impl StreamError {
    pub fn new(fail: StreamFail, message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            fail,
        }
    }

    pub fn other(message: impl Into<String>) -> Self {
        Self::new(StreamFail::Unavailable, message)
    }

    pub fn no_formats(message: impl Into<String>) -> Self {
        Self::new(StreamFail::NoFormats, message)
    }

    pub fn encrypted(message: impl Into<String>) -> Self {
        Self::new(StreamFail::Encrypted, message)
    }

    pub fn geo(message: impl Into<String>) -> Self {
        Self::new(StreamFail::Geo, message)
    }

    pub fn preview_only(message: impl Into<String>) -> Self {
        Self::new(StreamFail::PreviewOnly, message)
    }

    // машинный код один для streaming, полного кэша и renew
    pub fn code(&self) -> &'static str {
        match self.fail {
            StreamFail::Encrypted => "drm",
            StreamFail::NoFormats => "no_formats",
            StreamFail::Geo => "geo",
            StreamFail::Blocked => "blocked",
            StreamFail::Unavailable => "unavailable",
            StreamFail::PreviewOnly => "preview_only",
        }
    }
}

impl std::fmt::Display for StreamError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct StreamInfo {
    pub url: String,
    pub genre: Option<String>,
    pub playback_count: Option<u64>,
    pub preset: String,
    pub protocol: String,
    pub bitrate: Option<u32>,
    // размер файла из player: позволяет начать range-загрузку без лишнего probe
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_length: Option<u64>,
    pub quality: AudioQuality,
    // играем 30-секундное превью вместо полного трека
    pub preview: bool,
    // когда подписанный url протухнет: до этого срока перевыпуск не нужен
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
    // itag формата: продление url просит ровно тот же формат, иначе длина не сойдется
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub itag: Option<u32>,
    // громкость трека от самого сервиса: усиление готово до первого сэмпла,
    // замер файла для такого трека не нужен
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loudness_lufs: Option<f32>,
}

// срок из самого url: cloudfront кладет его в Expires, googlevideo в expire,
// а policy-подписанные ссылки прячут DateLessThan в base64-json
pub fn url_expiry_ms(url: &str) -> Option<u64> {
    let parsed = url::Url::parse(url).ok()?;
    let mut earliest: Option<u64> = None;
    let mut take = |secs: u64| {
        let ms = secs.saturating_mul(1000);
        earliest = Some(earliest.map_or(ms, |current| current.min(ms)));
    };
    for (key, value) in parsed.query_pairs() {
        if key.eq_ignore_ascii_case("expires") || key.eq_ignore_ascii_case("expire") {
            if let Ok(secs) = value.trim().parse::<u64>() {
                take(secs);
            }
        } else if key.eq_ignore_ascii_case("policy") {
            if let Some(secs) = policy_expiry_secs(&value) {
                take(secs);
            }
        }
    }
    earliest
}

fn policy_expiry_secs(value: &str) -> Option<u64> {
    let raw = decode_base64(value)?;
    let json: serde_json::Value = serde_json::from_slice(&raw).ok()?;
    find_date_less_than(&json)
}

fn find_date_less_than(value: &serde_json::Value) -> Option<u64> {
    match value {
        serde_json::Value::Object(map) => {
            for (key, item) in map {
                if key.eq_ignore_ascii_case("datelessthan") {
                    if let Some(secs) = epoch_value(item) {
                        return Some(secs);
                    }
                }
                if let Some(found) = find_date_less_than(item) {
                    return Some(found);
                }
            }
            None
        }
        serde_json::Value::Array(items) => items.iter().find_map(find_date_less_than),
        _ => None,
    }
}

fn epoch_value(value: &serde_json::Value) -> Option<u64> {
    match value {
        serde_json::Value::Number(number) => number.as_u64(),
        serde_json::Value::String(text) => text.trim().parse::<u64>().ok(),
        serde_json::Value::Object(map) => map.iter().find_map(|(key, item)| {
            if key.to_ascii_lowercase().ends_with("epochtime") {
                epoch_value(item)
            } else {
                None
            }
        }),
        _ => None,
    }
}

// base64 без внешней зависимости: нужен только для разбора policy, алфавит url-safe тоже принимаем
fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buffer: u32 = 0;
    let mut bits: u32 = 0;
    for byte in input.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            b' ' | b'\r' | b'\n' | b'\t' => continue,
            _ => return None,
        };
        buffer = (buffer << 6) | value as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    Some(out)
}

// у youtube в url бывает вписан свой range=0-N: хост отдает только это окно и
// отклоняет запрос за его границей, хотя поток живой. проба и загрузка должны
// знать границы окна, иначе 403 прилетает на середине файла
pub fn url_window(url: &str) -> Option<(u64, u64)> {
    let parsed = url::Url::parse(url).ok()?;
    let (_, value) = parsed
        .query_pairs()
        .find(|(key, _)| key.eq_ignore_ascii_case("range"))?;
    let (from, to) = value.trim().split_once('-')?;
    let from = from.trim().parse::<u64>().ok()?;
    let to = to.trim().parse::<u64>().ok()?;
    (from <= to).then_some((from, to))
}

// ссылка жива, пока срок не вышел: запас в минуту, чтобы не начинать загрузку
// за секунду до протухания
pub fn url_alive(info: &StreamInfo, now_ms: u64) -> bool {
    match info.expires_at_ms {
        Some(expires) => expires > now_ms + 60_000,
        None => true,
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

// сервер обязан вернуть ровно запрошенный кусок: иначе в файл попадут чужие
// байты, и трек будет играть с мусором в середине
pub fn range_matches(value: &str, start: u64, end: u64) -> bool {
    let Some(rest) = value.trim().strip_prefix("bytes ") else {
        return false;
    };
    let Some((span, _)) = rest.split_once('/') else {
        return false;
    };
    let Some((from, to)) = span.split_once('-') else {
        return false;
    };
    let (Ok(from), Ok(to)) = (from.trim().parse::<u64>(), to.trim().parse::<u64>()) else {
        return false;
    };
    from == start && to == end
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expiry_is_read_from_both_param_names() {
        assert_eq!(
            url_expiry_ms("https://a/b.mp3?Expires=1700000000&Signature=x"),
            Some(1_700_000_000_000)
        );
        assert_eq!(
            url_expiry_ms("https://a/b?expire=1700000000"),
            Some(1_700_000_000_000)
        );
        assert_eq!(url_expiry_ms("https://a/b?x=1"), None);
    }

    #[test]
    fn expiry_is_read_from_aws_policy_datelessthan() {
        let policy = r#"{"Statement":[{"Resource":"https://cf.example/a","Condition":{"DateLessThan":{"AWS:EpochTime":"1700000000"}}}]}"#;
        let raw = policy.as_bytes();
        const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut encoded = String::new();
        for chunk in raw.chunks(3) {
            let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
            encoded.push(TABLE[(b[0] >> 2) as usize] as char);
            encoded.push(TABLE[(((b[0] & 3) << 4) | (b[1] >> 4)) as usize] as char);
            if chunk.len() > 1 {
                encoded.push(TABLE[(((b[1] & 15) << 2) | (b[2] >> 6)) as usize] as char);
            }
            if chunk.len() > 2 {
                encoded.push(TABLE[(b[2] & 63) as usize] as char);
            }
        }
        let url = format!("https://a/b?Policy={}&Signature=x", urlencoding::encode(&encoded));
        assert_eq!(url_expiry_ms(&url), Some(1_700_000_000_000));
        assert_eq!(url_expiry_ms("https://a/b?Policy=not-base64!!"), None);
    }

    #[test]
    fn window_is_read_from_range_param() {
        assert_eq!(url_window("https://a/b?range=0-1048575&x=1"), Some((0, 1_048_575)));
        assert_eq!(url_window("https://a/b?RANGE=100-200"), Some((100, 200)));
        assert_eq!(url_window("https://a/b?range=200-100"), None);
        assert_eq!(url_window("https://a/b?x=1"), None);
        assert_eq!(url_window("https://a/b?range=abc"), None);
    }

    #[test]
    fn expiring_url_is_dead_a_minute_before() {
        let info = StreamInfo {
            url: "u".into(),
            genre: None,
            playback_count: None,
            preset: "p".into(),
            protocol: "hls".into(),
            bitrate: None,
            content_length: None,
            quality: AudioQuality::Best,
            preview: false,
            expires_at_ms: Some(1_000_000),
            itag: None,
            loudness_lufs: None,
        };
        assert!(url_alive(&info, 900_000));
        assert!(!url_alive(&info, 950_000));
    }

    #[test]
    fn stream_failure_keeps_machine_codes() {
        let cases = [
            (StreamError::geo("регион"), "geo"),
            (StreamError::encrypted("drm"), "drm"),
            (StreamError::no_formats("пусто"), "no_formats"),
            (StreamError::other("сеть"), "unavailable"),
            (StreamError::new(StreamFail::Blocked, "капча"), "blocked"),
            (StreamError::preview_only("превью"), "preview_only"),
        ];
        for (err, code) in cases {
            assert_eq!(err.code(), code);
        }
    }

    #[test]
    fn range_must_cover_exactly_the_requested_span() {
        assert!(range_matches("bytes 0-1023/5000", 0, 1023));
        assert!(range_matches("bytes 2048-4095/*", 2048, 4095));
        assert!(!range_matches("bytes 0-1022/5000", 0, 1023));
        assert!(!range_matches("bytes 1024-2047/5000", 0, 1023));
        assert!(!range_matches("garbage", 0, 1023));
    }
}
