use std::future::Future;
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::api::soundcloud::client;
use crate::api::soundcloud::stream::is_preview_media_url;
use crate::api::core::quality::{bitrate_from_preset, AudioQuality};
use crate::api::core::stream::{url_expiry_ms, StreamInfo};
use crate::track_cache::http::CacheHttp;

const SC_API_V2: &str = "https://api-v2.soundcloud.com";
const FAIL_THRESHOLD: u8 = 3;
const COOLDOWN_SECS: u64 = 300;
const RESOLVE_BUDGET: Duration = Duration::from_secs(15);

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[derive(Clone, Debug, serde::Deserialize)]
pub struct TranscodingFormat {
    pub protocol: Option<String>,
    pub mime_type: Option<String>,
}

#[derive(Clone, Debug, serde::Deserialize)]
pub struct Transcoding {
    pub url: String,
    pub preset: Option<String>,
    pub snipped: Option<bool>,
    pub format: Option<TranscodingFormat>,
}

#[derive(Clone, Debug, serde::Deserialize)]
pub struct TrackMedia {
    pub transcodings: Option<Vec<Transcoding>>,
}

#[derive(Debug, serde::Deserialize)]
pub struct ResolvedTrack {
    pub media: Option<TrackMedia>,
    pub track_authorization: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
struct TranscodingResolveResponse {
    url: String,
}

struct ResolveBudget {
    left: Duration,
}

impl ResolveBudget {
    fn new() -> Self {
        Self { left: RESOLVE_BUDGET }
    }

    fn is_spent(&self) -> bool {
        self.left.is_zero()
    }

    async fn spend<T>(
        &mut self,
        step: impl Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        let spent = || format!("resolve took over {}s", RESOLVE_BUDGET.as_secs());
        if self.is_spent() {
            return Err(spent());
        }
        let started = Instant::now();
        match tokio::time::timeout(self.left, step).await {
            Ok(result) => {
                self.left = self.left.saturating_sub(started.elapsed());
                result
            }
            Err(_) => {
                self.left = Duration::ZERO;
                Err(spent())
            }
        }
    }
}

pub struct AnonClient {
    http: Arc<CacheHttp>,
    fail_count: AtomicU8,
    cooldown_until: AtomicU64,
}

impl AnonClient {
    pub fn new(http: Arc<CacheHttp>) -> Self {
        Self {
            http,
            fail_count: AtomicU8::new(0),
            cooldown_until: AtomicU64::new(0),
        }
    }

    fn log(&self, level: &str, message: impl AsRef<str>) {
        let line = format!("[SCAnon] {}", message.as_ref());
        match level {
            "ERROR" | "WARN" => log::warn!("{line}"),
            _ => log::info!("{line}"),
        }
    }

    fn in_cooldown(&self) -> bool {
        self.cooldown_until.load(Ordering::Relaxed) > now_secs()
    }

    fn note_success(&self) {
        self.fail_count.store(0, Ordering::Relaxed);
        self.cooldown_until.store(0, Ordering::Relaxed);
    }

    fn note_failure(&self) {
        let count = self.fail_count.fetch_add(1, Ordering::Relaxed) + 1;
        if count >= FAIL_THRESHOLD {
            self.cooldown_until
                .store(now_secs() + COOLDOWN_SECS, Ordering::Relaxed);
            self.fail_count.store(0, Ordering::Relaxed);
            self.log("WARN", format!("circuit open, skipping anon for {COOLDOWN_SECS}s"));
        }
    }

    // список разрешенных кандидатов без скачивания: им пользуются streaming и полный кэш
    pub async fn resolve_streams(
        &self,
        track_id: &str,
        quality: AudioQuality,
    ) -> Result<Vec<StreamInfo>, String> {
        if self.in_cooldown() {
            return Ok(Vec::new());
        }
        let result = self.do_resolve_streams(track_id, quality).await;
        match &result {
            Ok(list) if !list.is_empty() => self.note_success(),
            Err(_) => self.note_failure(),
            _ => {}
        }
        result
    }

    async fn do_resolve_streams(
        &self,
        track_id: &str,
        quality: AudioQuality,
    ) -> Result<Vec<StreamInfo>, String> {
        let mut budget = ResolveBudget::new();
        let track = match budget.spend(self.get_track_by_id(track_id)).await {
            Ok(t) => t,
            Err(e) => {
                self.log("WARN", format!("get track failed: {e}"));
                return Err(e);
            }
        };

        let mut track_auth = track.track_authorization.clone();
        let mut transcodings = track
            .media
            .as_ref()
            .and_then(|m| m.transcodings.as_ref())
            .cloned()
            .unwrap_or_default();

        if transcodings.is_empty() {
            // пустой ответ чаще протухший id, чем реально пустой трек
            let _ = client::public_client_id(true).await;
            let retry = budget.spend(self.get_track_by_id(track_id)).await?;
            track_auth = retry.track_authorization.clone();
            transcodings = retry
                .media
                .and_then(|m| m.transcodings)
                .unwrap_or_default();
            if transcodings.is_empty() {
                return Ok(Vec::new());
            }
        }

        match self
            .stream_infos_from_transcodings(&transcodings, track_auth.as_deref(), quality, &mut budget)
            .await
        {
            Ok(list) => Ok(list),
            Err(e) => {
                self.log("WARN", format!("stream failed, обновляю client id: {e}"));
                let _ = client::public_client_id(true).await;
                let retry = budget.spend(self.get_track_by_id(track_id)).await?;
                let retry_auth = retry.track_authorization.clone();
                let retry_transcodings = retry
                    .media
                    .and_then(|m| m.transcodings)
                    .unwrap_or_default();
                if retry_transcodings.is_empty() {
                    return Ok(Vec::new());
                }
                self.stream_infos_from_transcodings(
                    &retry_transcodings,
                    retry_auth.as_deref(),
                    quality,
                    &mut budget,
                )
                .await
            }
        }
    }

    async fn stream_infos_from_transcodings(
        &self,
        transcodings: &[Transcoding],
        track_auth: Option<&str>,
        quality: AudioQuality,
        budget: &mut ResolveBudget,
    ) -> Result<Vec<StreamInfo>, String> {
        let ranked = ranked_transcodings(transcodings, quality);
        if ranked.is_empty() {
            return Ok(Vec::new());
        }
        let mut infos = Vec::new();
        let mut last_err: Option<String> = None;
        let mut only_resource_gone = true;
        for (t, preview) in ranked {
            let raw_protocol = t
                .format
                .as_ref()
                .and_then(|f| f.protocol.as_deref())
                .unwrap_or("hls");
            let protocol = if raw_protocol == "progressive" {
                "progressive"
            } else {
                "hls"
            };
            let preset = t.preset.clone().unwrap_or_else(|| "?".into());
            let bitrate = bitrate_from_preset(&preset);
            let resolve = self.resolve_transcoding_url(&t.url, track_auth);
            let media_url = match budget.spend(resolve).await {
                Ok(url) => url,
                Err(e) => {
                    if !looks_like_resource_gone(&e) {
                        only_resource_gone = false;
                    }
                    last_err = Some(format!("resolve {preset} failed: {e}"));
                    if budget.is_spent() {
                        break;
                    }
                    continue;
                }
            };
            let preview = preview || is_preview_media_url(&media_url);
            let expires_at_ms = url_expiry_ms(&media_url);
            infos.push(StreamInfo {
                url: media_url,
                genre: None,
                playback_count: None,
                preset,
                protocol: protocol.into(),
                bitrate,
                content_length: None,
                quality,
                preview,
                expires_at_ms,
                itag: None,
                loudness_lufs: None,
            });
        }
        if infos.is_empty() && !only_resource_gone {
            return Err(last_err.unwrap_or_else(|| "all anon transcodings failed".into()));
        }
        Ok(infos)
    }

    // id берем из общего провайдера: он же кэширует скрейп и переживает 403
    async fn get_track_by_id(&self, track_id: &str) -> Result<ResolvedTrack, String> {
        let Some(client_id) = client::public_client_id(false).await else {
            return Err("не удалось получить client id".into());
        };
        let target = format!("{SC_API_V2}/tracks/{track_id}?client_id={client_id}");
        match self.fetch_json::<ResolvedTrack>(&target).await {
            Err(e) if stale_client_id(&e) => {
                self.log("WARN", "id не приняли, обновляю client id");
                let Some(fresh) = client::public_client_id(true).await else {
                    return Err(e);
                };
                let retry = format!("{SC_API_V2}/tracks/{track_id}?client_id={fresh}");
                self.fetch_json(&retry).await
            }
            other => other,
        }
    }

    async fn resolve_transcoding_url(
        &self,
        transcoding_url: &str,
        track_authorization: Option<&str>,
    ) -> Result<String, String> {
        let Some(client_id) = client::public_client_id(false).await else {
            return Err("не удалось получить client id".into());
        };
        let target = build_transcoding_target(transcoding_url, &client_id, track_authorization);
        match self.fetch_json::<TranscodingResolveResponse>(&target).await {
            Err(e) if stale_client_id(&e) => {
                self.log("WARN", "id не приняли, обновляю client id");
                let Some(fresh) = client::public_client_id(true).await else {
                    return Err(e);
                };
                let retry = build_transcoding_target(transcoding_url, &fresh, track_authorization);
                let response: TranscodingResolveResponse = self.fetch_json(&retry).await?;
                Ok(response.url)
            }
            Ok(r) => Ok(r.url),
            Err(e) => Err(e),
        }
    }

    async fn fetch_json<T: serde::de::DeserializeOwned>(&self, url: &str) -> Result<T, String> {
        match self.fetch_json_with(self.http.anon(), url).await {
            Err(e) if e.starts_with("HTTP 403") => {
                self.log("WARN", "403 от api-v2, пробую профиль firefox");
                self.fetch_json_with(self.http.anon_alt(), url).await
            }
            other => other,
        }
    }

    async fn fetch_json_with<T: serde::de::DeserializeOwned>(
        &self,
        client: crate::api::core::net::Client,
        url: &str,
    ) -> Result<T, String> {
        let resp = client
            .get(url)
            .header("Referer", "https://soundcloud.com/")
            .header("sec-fetch-site", "same-site")
            .header("sec-fetch-dest", "empty")
            .header("sec-fetch-mode", "cors")
            .send()
            .await
            .map_err(|e| format!("request: {e}"))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!("HTTP {status}"));
        }
        resp.json::<T>().await.map_err(|e| format!("decode: {e}"))
    }
}

fn is_preview(t: &Transcoding) -> bool {
    t.snipped.unwrap_or(false) || t.url.contains("/preview") || is_preview_media_url(&t.url)
}

fn ranked_transcodings(
    transcodings: &[Transcoding],
    quality: AudioQuality,
) -> Vec<(&Transcoding, bool)> {
    let mut candidates: Vec<(&Transcoding, bool)> = transcodings
        .iter()
        .filter(|t| {
            let protocol = t
                .format
                .as_ref()
                .and_then(|f| f.protocol.as_deref())
                .unwrap_or("");
            let mime = t
                .format
                .as_ref()
                .and_then(|f| f.mime_type.as_deref())
                .unwrap_or("");
            !protocol.contains("encrypted") && (mime.is_empty() || mime.starts_with("audio/"))
        })
        .map(|t| (t, is_preview(t)))
        .collect();

    if candidates.is_empty() {
        return Vec::new();
    }

    candidates.sort_by(|(a, a_preview), (b, b_preview)| {
        let ba = a.preset.as_deref().and_then(bitrate_from_preset);
        let bb = b.preset.as_deref().and_then(bitrate_from_preset);
        let pa = protocol_rank(a, quality);
        let pb = protocol_rank(b, quality);
        // полный трек раньше превью: превью только когда полного формата нет
        a_preview.cmp(b_preview).then_with(|| match quality {
            AudioQuality::Best => bb.cmp(&ba).then(pa.cmp(&pb)),
            AudioQuality::Low => pa.cmp(&pb).then(ba.cmp(&bb)),
            _ => quality
                .distance(ba)
                .cmp(&quality.distance(bb))
                .then(pa.cmp(&pb)),
        })
    });
    candidates
}

fn protocol_rank(t: &Transcoding, quality: AudioQuality) -> u8 {
    let protocol = t
        .format
        .as_ref()
        .and_then(|f| f.protocol.as_deref())
        .unwrap_or("");
    match (quality, protocol) {
        (AudioQuality::Low, "progressive") => 0,
        (AudioQuality::Low, "hls") => 1,
        (_, "hls") => 0,
        (_, "progressive") => 1,
        _ => 2,
    }
}

// новый client_id помогает только на 401 и 403, на 404 трек просто недоступен
fn looks_like_resource_gone(err: &str) -> bool {
    err.contains("404")
}

// новый client_id помогает только на 401 и 403, на 404 трек просто недоступен
fn stale_client_id(err: &str) -> bool {
    err.starts_with("HTTP 401") || err.starts_with("HTTP 403")
}

fn build_transcoding_target(
    transcoding_url: &str,
    client_id: &str,
    track_authorization: Option<&str>,
) -> String {
    let sep = if transcoding_url.contains('?') { "&" } else { "?" };
    let mut target = format!("{transcoding_url}{sep}client_id={client_id}");
    if let Some(auth) = track_authorization.filter(|a| !a.is_empty()) {
        target.push_str("&track_authorization=");
        target.push_str(&urlencoding::encode(auth));
    }
    target
}

#[cfg(test)]
mod tests {
    use super::{ranked_transcodings, Transcoding, TranscodingFormat};
    use crate::api::core::quality::AudioQuality;

    fn transcoding(protocol: &str, preset: &str, snipped: bool) -> Transcoding {
        Transcoding {
            url: format!("https://api-v2.soundcloud.com/media/{preset}/{protocol}"),
            preset: Some(preset.into()),
            snipped: Some(snipped),
            format: Some(TranscodingFormat {
                protocol: Some(protocol.into()),
                mime_type: Some("audio/mp4".into()),
            }),
        }
    }

    #[test]
    fn ranked_skips_encrypted_and_puts_preview_last() {
        let list = vec![
            transcoding("hls", "aac_160k", true),
            transcoding("ctr-encrypted-hls", "aac_256k", false),
            transcoding("hls", "aac_160k", false),
        ];
        let ranked = ranked_transcodings(&list, AudioQuality::Best);
        assert_eq!(ranked.len(), 2);
        assert!(!ranked[0].1);
        assert!(ranked[1].1);
    }

    #[test]
    fn preview_only_transcodings_are_kept() {
        let list = vec![transcoding("hls", "aac_160k", true)];
        let ranked = ranked_transcodings(&list, AudioQuality::Best);
        assert_eq!(ranked.len(), 1);
        assert!(ranked[0].1);
    }
}


