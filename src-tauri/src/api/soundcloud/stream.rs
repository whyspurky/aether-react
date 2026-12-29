use std::time::{Duration, Instant};
use serde_json::Value;

use crate::api::core::error::ApiError;
use crate::api::core::quality::{bitrate_from_preset, AudioQuality};
use crate::api::core::stream::{StreamError, StreamInfo};
use super::client::{fetch_retry, fetch_json_retry};
use super::{add_client_id, client_id, BASE_URL};

// весь перебор транскодингов ограничен одним бюджетом, а не таймаутом на кандидата:
// иначе 6 форматов по 8 секунд дают фронту минуту ожидания
const RESOLVE_BUDGET: Duration = Duration::from_secs(12);
const VARIANT_TIMEOUT: Duration = Duration::from_secs(8);


// sc иногда не ставит snipped в транскодинге, а превью видно только по готовой ссылке
pub(crate) fn is_preview_media_url(url: &str) -> bool {
    url.contains("/preview/")
        || url.contains("cf-preview-media")
        || url.contains("/playlist/0/30/")
}

fn with_auth(url: &str, auth: &str) -> String {
    let mut u = add_client_id(url);
    if !auth.is_empty() && !u.contains("track_authorization=") {
        u.push_str("&track_authorization=");
        u.push_str(&urlencoding::encode(auth));
    }
    u
}

async fn get_track(track_id: &str) -> Result<Value, ApiError> {
    let url = format!("{}/tracks/{}?client_id={}", BASE_URL, track_id, client_id());
    fetch_retry(&url).await
}

async fn resolve_hls_variant(t: &Value, auth: &str, left: Duration) -> Option<String> {
    let u = t.get("url").and_then(|u| u.as_str())?;
    let url_with_auth = with_auth(u, auth);

    let info = tokio::time::timeout(
        left.min(VARIANT_TIMEOUT),
        fetch_json_retry(&url_with_auth),
    ).await.ok()?.ok()?;

    let pl = info.get("url")
        .or_else(|| info.get("data").and_then(|d| d.get("url")))
        .or_else(|| info.get("urls").and_then(|a| a.get(0)).and_then(|u| u.get("url")))
        .and_then(|u| u.as_str())?;

    Some(pl.to_string())
}

async fn resolve_progressive_variant(t: &Value, auth: &str, left: Duration) -> Option<String> {
    let u = t.get("url").and_then(|u| u.as_str())?;
    let url_with_auth = with_auth(u, auth);

    let s = tokio::time::timeout(
        left.min(VARIANT_TIMEOUT),
        fetch_json_retry(&url_with_auth),
    ).await.ok()?.ok()?;

    let su = s.get("url").and_then(|u| u.as_str())?;
    if su.contains(".m3u8") {
        return None;
    }
    Some(su.to_string())
}

#[derive(Clone)]
struct Candidate {
    raw: Value,
    preset: String,
    protocol: String,
    bitrate: Option<u32>,
    encrypted: bool,
    // 30 секунд вместо трека: последний фолбэк, когда полного формата нет
    preview: bool,
}

fn candidates(data: &Value) -> Vec<Candidate> {
    let Some(transcodings) = data
        .get("media")
        .and_then(|m| m.get("transcodings"))
        .and_then(|t| t.as_array())
    else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for t in transcodings {
        let Some(url) = t.get("url").and_then(|u| u.as_str()) else {
            continue;
        };
        let format = t.get("format");
        let protocol = format
            .and_then(|f| f.get("protocol"))
            .and_then(|p| p.as_str())
            .unwrap_or("");
        let mime = format
            .and_then(|f| f.get("mime_type"))
            .and_then(|m| m.as_str())
            .unwrap_or("");
        let preset = t.get("preset").and_then(|v| v.as_str()).unwrap_or("");
        let snipped = t.get("snipped").and_then(|v| v.as_bool()).unwrap_or(false);

        // пустой mime не повод выкидывать транскодинг: часть ответов sc его не присылает
        if !mime.is_empty() && !mime.starts_with("audio/") {
            continue;
        }

        let encrypted = protocol.contains("encrypted");
        let is_progressive = protocol == "progressive";
        let is_hls = protocol == "hls" || protocol.starts_with("hls");
        if !is_progressive && !is_hls && !encrypted {
            continue;
        }

        out.push(Candidate {
            raw: t.clone(),
            preset: preset.to_string(),
            protocol: if is_progressive {
                "progressive".into()
            } else if encrypted {
                "encrypted-hls".into()
            } else {
                "hls".into()
            },
            bitrate: bitrate_from_preset(preset),
            encrypted,
            preview: snipped || url.contains("/preview") || is_preview_media_url(url),
        });
    }
    out
}

fn sort_for_quality(candidates: &mut Vec<Candidate>, quality: AudioQuality) {
    candidates.sort_by(|a, b| {
        // полный трек всегда раньше превью: превью берем только когда полного нет
        a.preview.cmp(&b.preview).then_with(|| {
            let protocol_order = protocol_rank(a, quality).cmp(&protocol_rank(b, quality));
            match quality {
                AudioQuality::Best => b.bitrate.cmp(&a.bitrate).then(protocol_order),
                AudioQuality::Low => protocol_order.then(a.bitrate.cmp(&b.bitrate)),
                _ => quality
                    .distance(a.bitrate)
                    .cmp(&quality.distance(b.bitrate))
                    .then(protocol_order),
            }
        })
    });
}

fn protocol_rank(c: &Candidate, quality: AudioQuality) -> u8 {
    match (quality, c.protocol.as_str()) {
        (AudioQuality::Low, "progressive") => 0,
        (AudioQuality::Low, "hls") => 1,
        (_, "hls") => 0,
        (_, "progressive") => 1,
        _ => 2,
    }
}

// что именно пришло от sc: по этой строке в логе видно, превью это, drm или пусто
fn transcodings_summary(data: &Value) -> String {
    let policy = data
        .get("policy")
        .and_then(|p| p.as_str())
        .unwrap_or("?");
    let Some(list) = data
        .get("media")
        .and_then(|m| m.get("transcodings"))
        .and_then(|t| t.as_array())
    else {
        return format!("policy={policy} media нет");
    };
    let mut parts = Vec::new();
    for t in list {
        let preset = t.get("preset").and_then(|v| v.as_str()).unwrap_or("?");
        let protocol = t
            .get("format")
            .and_then(|f| f.get("protocol"))
            .and_then(|p| p.as_str())
            .unwrap_or("?");
        let snipped = t.get("snipped").and_then(|v| v.as_bool()).unwrap_or(false);
        parts.push(format!(
            "{preset}/{protocol}{}",
            if snipped { "/snipped" } else { "" }
        ));
    }
    format!("policy={policy} transcodings=[{}]", parts.join(", "))
}

// ленивая лестница primary-транскодингов: каждый следующий url резолвится
// только когда предыдущий кандидат реально не подошел, без лишних запросов к api
pub struct PrimaryStreamDeck {
    quality: AudioQuality,
    genre: Option<String>,
    playback_count: Option<u64>,
    auth: String,
    plain: Vec<Candidate>,
    encrypted: Vec<Candidate>,
    plain_index: usize,
    encrypted_index: usize,
    deadline: Instant,
    yielded: usize,
    encrypted_count: usize,
}

impl PrimaryStreamDeck {
    pub async fn open(track_id: u64, quality: AudioQuality) -> Result<Self, StreamError> {
        let data = get_track(&track_id.to_string())
            .await
            .map_err(|e| StreamError::other(e.to_string()))?;
        if let Some(first) = data
            .get("errors")
            .and_then(|e| e.as_array())
            .and_then(|a| a.first())
        {
            let msg = first
                .get("error_message")
                .or_else(|| first.get("message"))
                .and_then(|m| m.as_str())
                .unwrap_or("неизвестная ошибка");
            return Err(StreamError::other(format!("ск {}", msg)));
        }
        let mut all = candidates(&data);
        let short = data.get("duration").and_then(|v| v.as_u64()) == Some(30_000);
        if short && !all.iter().any(|c| c.preview) {
            log::info!("[stream] длина 30 с и нет флага snipped: считаю превью");
            for candidate in &mut all {
                candidate.preview = true;
            }
        }
        if all.is_empty() {
            log::info!("[stream] нет форматов: {}", transcodings_summary(&data));
            let err = if data.get("policy").and_then(|p| p.as_str()) == Some("BLOCK") {
                StreamError::geo("трек недоступен в регионе (policy BLOCK)")
            } else {
                StreamError::no_formats("нет форматов для трека")
            };
            return Err(err);
        }
        let encrypted_count = all.iter().filter(|c| c.encrypted).count();
        if encrypted_count == all.len() {
            log::info!("[stream] только encrypted: {}", transcodings_summary(&data));
        }
        let mut plain = Vec::new();
        let mut encrypted = Vec::new();
        for candidate in all.drain(..) {
            if candidate.encrypted {
                encrypted.push(candidate);
            } else {
                plain.push(candidate);
            }
        }
        sort_for_quality(&mut plain, quality);
        sort_for_quality(&mut encrypted, quality);
        let genre = data
            .get("genre")
            .and_then(|g| g.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from);
        let playback_count = data.get("playback_count").and_then(|p| p.as_u64());
        let auth = data
            .get("track_authorization")
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .to_string();
        Ok(Self {
            quality,
            genre,
            playback_count,
            auth,
            plain,
            encrypted,
            plain_index: 0,
            encrypted_index: 0,
            deadline: Instant::now() + RESOLVE_BUDGET,
            yielded: 0,
            encrypted_count,
        })
    }

    fn info_for(&self, candidate: &Candidate, url: String) -> StreamInfo {
        let expires_at_ms = crate::api::core::stream::url_expiry_ms(&url);
        StreamInfo {
            url,
            genre: self.genre.clone(),
            playback_count: self.playback_count,
            preset: candidate.preset.clone(),
            protocol: candidate.protocol.clone(),
            bitrate: candidate.bitrate,
            content_length: None,
            quality: self.quality,
            preview: candidate.preview,
            expires_at_ms,
            itag: None,
            loudness_lufs: None,
        }
    }

    fn exhausted(&self) -> StreamError {
        if self.plain_count() == 0 && self.encrypted_count > 0 {
            return StreamError::encrypted("только go+ encrypted hls, локальный decrypt не поддержан");
        }
        if self.encrypted_count > 0 {
            return StreamError::other("не удалось получить поток, доступен только go+ encrypted hls");
        }
        log::info!("[stream] форматы не отдались: plain={}", self.plain_count());
        StreamError::other("не удалось получить поток")
    }

    fn plain_count(&self) -> usize {
        self.plain.len()
    }

    pub async fn next_candidate(&mut self) -> Result<Option<StreamInfo>, StreamError> {
        self.next_candidate_with(|_, _, _| false).await
    }

    // предикат пропускает остывший кандидат до похода в сеть за его url
    pub(crate) async fn next_candidate_with<F>(
        &mut self,
        mut skip: F,
    ) -> Result<Option<StreamInfo>, StreamError>
    where
        F: FnMut(&str, &str, bool) -> bool,
    {
        loop {
            let (candidate, encrypted) = if self.plain_index < self.plain.len() {
                (self.plain[self.plain_index].clone(), false)
            } else if self.encrypted_index < self.encrypted.len() {
                (self.encrypted[self.encrypted_index].clone(), true)
            } else {
                break;
            };
            if encrypted {
                self.encrypted_index += 1;
            } else {
                self.plain_index += 1;
            }
            if skip(&candidate.protocol, &candidate.preset, candidate.preview) {
                continue;
            }
            let left = self.deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                log::info!("[stream] бюджет резолва кончился на {}", candidate.preset);
                break;
            }
            let resolved = if encrypted || candidate.protocol == "hls" {
                resolve_hls_variant(&candidate.raw, &self.auth, left).await
            } else {
                resolve_progressive_variant(&candidate.raw, &self.auth, left).await
            };
            let Some(url) = resolved else {
                continue;
            };
            let mut info = self.info_for(&candidate, url);
            if !info.preview && is_preview_media_url(&info.url) {
                log::info!(
                    "[stream] {} {} отдал превью, понижаю до последнего варианта",
                    candidate.protocol,
                    candidate.preset
                );
                info.preview = true;
            }
            log::info!(
                "[stream] кандидат {} {} ({} kbps){}",
                candidate.protocol,
                candidate.preset,
                candidate.bitrate.unwrap_or(0),
                if info.preview { " preview" } else { "" }
            );
            self.yielded += 1;
            return Ok(Some(info));
        }
        if self.yielded == 0 {
            Err(self.exhausted())
        } else {
            Ok(None)
        }
    }
}

pub async fn resolve_track_stream(
    track_id: u64,
    quality: AudioQuality,
) -> Result<StreamInfo, StreamError> {
    let mut deck = PrimaryStreamDeck::open(track_id, quality).await?;
    match deck.next_candidate().await? {
        Some(info) => Ok(info),
        None => Err(StreamError::other("не удалось получить поток")),
    }
}

#[cfg(test)]
mod tests {
    use super::{candidates, is_preview_media_url, sort_for_quality};
    use crate::api::core::quality::AudioQuality;
    use serde_json::json;

    fn track(transcodings: serde_json::Value) -> serde_json::Value {
        json!({ "media": { "transcodings": transcodings } })
    }

    fn transcoding(
        protocol: &str,
        preset: &str,
        snipped: bool,
        mime: Option<&str>,
    ) -> serde_json::Value {
        json!({
            "url": format!("https://api-v2.soundcloud.com/media/{preset}/{protocol}"),
            "preset": preset,
            "snipped": snipped,
            "format": { "protocol": protocol, "mime_type": mime },
        })
    }

    #[test]
    fn candidates_keep_preview_and_mark_encrypted() {
        let data = track(json!([
            transcoding("hls", "aac_160k", false, Some("audio/mp4")),
            transcoding("hls", "aac_160k", true, Some("audio/mp4")),
            transcoding("ctr-encrypted-hls", "aac_256k", false, Some("audio/mp4")),
            transcoding("progressive", "mp3_1_0", false, None),
        ]));
        let all = candidates(&data);
        assert_eq!(all.len(), 4);
        assert_eq!(all.iter().filter(|c| c.encrypted).count(), 1);
        assert_eq!(all.iter().filter(|c| c.preview).count(), 1);
        // пустой mime не выкидывает транскодинг
        assert!(all.iter().any(|c| c.preset == "mp3_1_0" && !c.preview));
    }

    #[test]
    fn full_track_sorts_before_preview() {
        let data = track(json!([
            transcoding("hls", "aac_160k", true, Some("audio/mp4")),
            transcoding("progressive", "mp3_1_0", false, Some("audio/mpeg")),
        ]));
        let mut all = candidates(&data);
        sort_for_quality(&mut all, AudioQuality::Best);
        assert!(!all[0].preview);
        assert!(all[1].preview);
    }

    #[test]
    fn preview_markers_are_detected_in_resolved_urls() {
        assert!(is_preview_media_url("https://cf-hls-media.sndcdn.com/playlist/0/30/abc/playlist.m3u8"));
        assert!(is_preview_media_url("https://cf-preview-media.sndcdn.com/abc.mp3"));
        assert!(is_preview_media_url("https://cf-media.sndcdn.com/preview/abc.mp3"));
        assert!(!is_preview_media_url("https://cf-hls-media.sndcdn.com/playlist/0/160/abc/playlist.m3u8"));
        assert!(!is_preview_media_url("https://cf-media.sndcdn.com/abc.128.mp3?Expires=1700000000"));
    }

    #[test]
    fn preview_only_is_still_a_candidate() {
        let data = track(json!([
            transcoding("hls", "aac_160k", true, Some("audio/mp4")),
        ]));
        let all = candidates(&data);
        assert_eq!(all.len(), 1);
        assert!(all[0].preview);
    }
}
