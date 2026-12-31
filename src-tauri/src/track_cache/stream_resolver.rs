use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::api::core::quality::AudioQuality;
use crate::api::core::stream::{StreamError, StreamFail, StreamInfo};
use crate::api::soundcloud::stream::PrimaryStreamDeck;
use crate::stream_availability as availability;
use crate::track_cache::anon::AnonClient;
use crate::track_cache::http;

pub const CANDIDATE_COOLDOWN: Duration = Duration::from_secs(120);

// назначение меняет только политику выбора: транспорт и источники остаются адаптерами
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResolvePurpose {
    Streaming,
    Prefetch,
    FullCache,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ResolvePolicy {
    // превью допустимо только последним, а полный кэш его вообще не берёт без разрешения
    pub allow_preview: bool,
}

#[derive(Clone, Debug)]
pub struct ResolveRequest {
    pub track_id: u64,
    pub quality: AudioQuality,
    pub purpose: ResolvePurpose,
    pub allow_preview: bool,
}

impl ResolveRequest {
    pub fn new(
        track_id: u64,
        quality: AudioQuality,
        purpose: ResolvePurpose,
        allow_preview: bool,
    ) -> Self {
        Self {
            track_id,
            quality,
            purpose,
            allow_preview,
        }
    }

    pub fn policy(&self) -> ResolvePolicy {
        ResolvePolicy {
            allow_preview: match self.purpose {
                ResolvePurpose::FullCache => self.allow_preview,
                _ => true,
            },
        }
    }
}

pub type ResolveError = StreamError;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CandidateOrigin {
    Primary,
    Anon,
    YtDlp,
}

impl CandidateOrigin {
    // подпись источника для прогресса и метаданных кэша
    pub fn label(self) -> &'static str {
        match self {
            CandidateOrigin::Primary => "api",
            CandidateOrigin::Anon => "anon",
            CandidateOrigin::YtDlp => "yt-dlp",
        }
    }

    // подпись для постоянного кэша доступности: стабильна между версиями
    pub fn cache_label(self) -> &'static str {
        match self {
            CandidateOrigin::Primary => "primary",
            CandidateOrigin::Anon => "anon",
            CandidateOrigin::YtDlp => "ytdlp",
        }
    }
}

// ключ кандидата не включает подписанный url: после renew это тот же формат
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct CandidateKey {
    pub origin: CandidateOrigin,
    pub preset: String,
    pub protocol: String,
    pub preview: bool,
}

pub fn candidate_key(origin: CandidateOrigin, info: &StreamInfo) -> CandidateKey {
    CandidateKey {
        origin,
        preset: info.preset.clone(),
        protocol: info.protocol.clone(),
        preview: info.preview,
    }
}

struct LadderCandidate {
    info: StreamInfo,
    key: CandidateKey,
}

#[derive(Clone, Debug)]
pub struct ResolvedStream {
    pub info: StreamInfo,
    pub token: RenewToken,
}

impl ResolvedStream {
    pub fn origin(&self) -> CandidateOrigin {
        match &self.token {
            RenewToken::Soundcloud { candidate, .. } => candidate.origin,
            RenewToken::Ytmusic { .. } => CandidateOrigin::YtDlp,
        }
    }
}

// продление просит ровно тот же формат: другой url или itag это уже другой файл
#[derive(Clone, Debug)]
pub enum RenewToken {
    Soundcloud {
        track_id: u64,
        quality: AudioQuality,
        candidate: CandidateKey,
    },
    Ytmusic {
        video_id: String,
        quality: AudioQuality,
        itag: Option<u32>,
        // кто дал url: innertube или yt-dlp, для кэша доступности
        origin: &'static str,
    },
}

impl RenewToken {
    pub fn soundcloud_track(&self) -> Option<u64> {
        match self {
            RenewToken::Soundcloud { track_id, .. } => Some(*track_id),
            RenewToken::Ytmusic { .. } => None,
        }
    }

    pub fn cache_origin(&self) -> &'static str {
        match self {
            RenewToken::Soundcloud { candidate, .. } => candidate.origin.cache_label(),
            RenewToken::Ytmusic { origin, .. } => origin,
        }
    }
}

// ошибка подготовки или скачивания кандидата: одна классификация для всех путей
pub fn classify_media_failure(message: &str) -> StreamError {
    let lower = message.to_ascii_lowercase();
    if lower.contains("encrypted hls") {
        StreamError::encrypted(message.to_string())
    } else if lower.contains("policy block") || lower.contains("недоступен в регионе") {
        StreamError::geo(message.to_string())
    } else {
        StreamError::other(message.to_string())
    }
}

type FailedKey = (u64, AudioQuality, u64, CandidateKey);

fn failed() -> &'static Mutex<HashMap<FailedKey, (Instant, StreamError)>> {
    static FAILED: OnceLock<Mutex<HashMap<FailedKey, (Instant, StreamError)>>> = OnceLock::new();
    FAILED.get_or_init(|| Mutex::new(HashMap::new()))
}

// сохранённая ошибка нужна следующей попытке: иначе после префетча она
// превращается в общий unavailable и фронт не узнаёт drm
fn cooling_failure(track_id: u64, quality: AudioQuality, key: &CandidateKey) -> Option<StreamError> {
    let Ok(mut map) = failed().lock() else {
        return None;
    };
    let now = Instant::now();
    map.retain(|_, (at, _)| now.duration_since(*at) < CANDIDATE_COOLDOWN);
    map.get(&(track_id, quality, crate::api::core::http::net_generation(), key.clone()))
        .map(|(_, error)| error.clone())
}

pub fn clear_cached_failures() {
    if let Ok(mut map) = failed().lock() {
        map.clear();
    }
}

fn remember_cooled_failure(last: &mut Option<StreamError>, error: StreamError) {
    let current_hard = last
        .as_ref()
        .is_some_and(|current| current.fail != StreamFail::Unavailable);
    let new_hard = error.fail != StreamFail::Unavailable;
    if last.is_none() || (new_hard && !current_hard) {
        *last = Some(error);
    }
}

pub fn mark_candidate_failed(
    track_id: u64,
    quality: AudioQuality,
    key: &CandidateKey,
    error: StreamError,
    started_at: i64,
) {
    if let Ok(mut map) = failed().lock() {
        map.insert(
            (track_id, quality, crate::api::core::http::net_generation(), key.clone()),
            (Instant::now(), error.clone()),
        );
    }
    // живой отказ важнее постоянной записи: старая подсказка становится сомнительной
    availability::mark_suspect(
        "soundcloud",
        track_id,
        quality.label(),
        started_at,
        &error.message,
    );
    log::info!(
        "[stream] кандидат {:?} {} {} помечен битым на {} с",
        key.origin,
        key.protocol,
        key.preset,
        CANDIDATE_COOLDOWN.as_secs()
    );
}

fn fallback_final_class(error: &StreamError) -> Option<StreamError> {
    let lower = error.message.to_ascii_lowercase();
    if lower.contains("drm protected") || lower.contains("encrypted hls") {
        Some(StreamError::encrypted(error.message.clone()))
    } else if lower.contains("policy block") || lower.contains("недоступен в регионе") {
        Some(StreamError::geo(error.message.clone()))
    } else {
        None
    }
}

// транзиентный сбой резервной ступени не подтверждает фатальный класс primary:
// иначе сеть на минуту запишет трек как drm/geo в постоянный кэш
fn final_soundcloud_error(
    primary: Option<StreamError>,
    fallback: Option<StreamError>,
) -> StreamError {
    match fallback {
        Some(fallback) => match fallback_final_class(&fallback) {
            Some(fatal) => match primary.filter(|error| error.fail != StreamFail::Unavailable) {
                Some(primary) => primary,
                None => fatal,
            },
            None => StreamError::other(fallback.message),
        },
        None => primary.unwrap_or_else(|| {
            StreamError::other("все кандидаты soundcloud недоступны или недавно падали")
        }),
    }
}

fn anon_client() -> &'static AnonClient {
    static ANON: OnceLock<AnonClient> = OnceLock::new();
    ANON.get_or_init(|| AnonClient::new(http::shared()))
}

struct LadderState {
    primary: Option<PrimaryStreamDeck>,
    primary_opened: bool,
    primary_fail: Option<StreamError>,
    anon_loaded: bool,
    anon: Vec<StreamInfo>,
    anon_index: usize,
    ytdlp_tried: bool,
    // yt music: innertube, затем yt-dlp; после ошибки скачивания идем на следующую ступень
    ytmusic_innertube_tried: bool,
    ytmusic_ytdlp_tried: bool,
    ytmusic_innertube_fail: Option<StreamError>,
    ytmusic_ytdlp_fail: Option<StreamError>,
    // превью придерживаем до конца: полный формат из anon лучше 30 секунд из primary
    deferred_preview: Vec<LadderCandidate>,
    last_failure: Option<StreamError>,
    fallback_fail: Option<StreamError>,
    // постоянную подсказку применяем один раз на лестницу
    hint_applied: bool,
}

impl LadderState {
    fn new() -> Self {
        Self {
            primary: None,
            primary_opened: false,
            primary_fail: None,
            anon_loaded: false,
            anon: Vec::new(),
            anon_index: 0,
            ytdlp_tried: false,
            ytmusic_innertube_tried: false,
            ytmusic_ytdlp_tried: false,
            ytmusic_innertube_fail: None,
            ytmusic_ytdlp_fail: None,
            deferred_preview: Vec::new(),
            last_failure: None,
            fallback_fail: None,
            hint_applied: false,
        }
    }
}

pub struct StreamResolver {
    track_id: u64,
    quality: AudioQuality,
    policy: ResolvePolicy,
    started_at: i64,
    // подсказка о прошлом резолве читается один раз при создании лестницы
    hint: Option<availability::StreamRecord>,
    // Some значит источник yt music с отдельным video id
    ytmusic_video_id: Option<String>,
    state: tokio::sync::Mutex<LadderState>,
}

impl StreamResolver {
    pub fn new(request: ResolveRequest) -> Self {
        Self::create(request, None)
    }

    pub fn ytmusic(request: ResolveRequest, video_id: impl Into<String>) -> Self {
        Self::create(request, Some(video_id.into()))
    }

    fn create(request: ResolveRequest, ytmusic_video_id: Option<String>) -> Self {
        let policy = request.policy();
        let source = if ytmusic_video_id.is_some() {
            "ytmusic"
        } else {
            "soundcloud"
        };
        let hint = availability::lookup_stream(source, request.track_id, request.quality.label());
        Self {
            track_id: request.track_id,
            quality: request.quality,
            policy,
            started_at: availability::started_at_ms(),
            hint,
            ytmusic_video_id,
            state: tokio::sync::Mutex::new(LadderState::new()),
        }
    }

    pub async fn next(&self) -> Result<ResolvedStream, ResolveError> {
        let mut state = self.state.lock().await;
        if !state.hint_applied {
            state.hint_applied = true;
            if let Some(hint) = &self.hint {
                if hint.status == "unavailable" {
                    if let Some(fail) = availability::fail_of_class(hint.error_class.as_deref()) {
                        let message = hint
                            .last_error
                            .clone()
                            .unwrap_or_else(|| "трек недавно не отдавался".to_string());
                        log::info!(
                            "[stream] {}: пропускаю резолв по кэшу доступности ({})",
                            self.track_id,
                            hint.error_class.as_deref().unwrap_or("?")
                        );
                        return Err(StreamError::new(fail, message));
                    }
                }
                if self.ytmusic_video_id.is_none()
                    && hint.status == "ok"
                    && hint.origin.as_deref() == Some("ytdlp")
                {
                    // в прошлый раз помог только yt-dlp: не тратим время на primary и anon
                    state.ytdlp_tried = true;
                    match crate::api::ytmusic::ytdlp::resolve_soundcloud(self.track_id, self.quality)
                        .await
                    {
                        Ok(info) => {
                            let key = candidate_key(CandidateOrigin::YtDlp, &info);
                            if let Some(error) = cooling_failure(self.track_id, self.quality, &key) {
                                remember_cooled_failure(&mut state.last_failure, error);
                            } else {
                                let candidate = LadderCandidate { info, key };
                                if candidate.info.preview {
                                    state.deferred_preview.push(candidate);
                                } else {
                                    return Ok(ResolvedStream {
                                        info: candidate.info,
                                        token: RenewToken::Soundcloud {
                                            track_id: self.track_id,
                                            quality: self.quality,
                                            candidate: candidate.key,
                                        },
                                    });
                                }
                            }
                        }
                        Err(err) => {
                            log::info!(
                                "[stream] {}: подсказка yt-dlp не сработала: {err}",
                                self.track_id
                            );
                            availability::mark_suspect(
                                "soundcloud",
                                self.track_id,
                                self.quality.label(),
                                self.started_at,
                                &err.message,
                            );
                        }
                    }
                }
            }
        }
        if let Some(video_id) = self.ytmusic_video_id.as_deref() {
            return match next_ytmusic(&mut state, self.track_id, video_id, self.quality).await {
                Ok(resolved) => Ok(resolved),
                Err(err) => {
                    availability::record_unavailable(
                        "ytmusic",
                        self.track_id,
                        self.quality.label(),
                        self.started_at,
                        &err,
                    );
                    Err(err)
                }
            };
        }
        let candidate =
            next_soundcloud(&mut state, self.track_id, self.quality, self.policy).await;
        match candidate {
            Ok(candidate) => Ok(ResolvedStream {
                info: candidate.info,
                token: RenewToken::Soundcloud {
                    track_id: self.track_id,
                    quality: self.quality,
                    candidate: candidate.key,
                },
            }),
            Err(err) => {
                // окончательный класс сохраняем для следующих запусков; сеть не запоминаем
                availability::record_unavailable(
                    "soundcloud",
                    self.track_id,
                    self.quality.label(),
                    self.started_at,
                    &err,
                );
                Err(err)
            }
        }
    }

    // упавший кандидат уходит в общий кулдаун, а причина остаётся следующему вызову
    pub async fn mark_failed(&self, token: &RenewToken, error: ResolveError) {
        let mut ytmusic_origin = None;
        match token {
            RenewToken::Soundcloud { candidate, .. } => mark_candidate_failed(
                self.track_id,
                self.quality,
                candidate,
                error.clone(),
                self.started_at,
            ),
            RenewToken::Ytmusic {
                video_id,
                quality,
                origin,
                ..
            } => {
                // url мог протухнуть: следующий шаг лестницы получает свежую ссылку
                crate::api::ytmusic::player::invalidate(video_id, *quality);
                crate::api::ytmusic::ytdlp::invalidate(video_id, *quality);
                availability::mark_suspect(
                    "ytmusic",
                    self.track_id,
                    self.quality.label(),
                    self.started_at,
                    &error.message,
                );
                ytmusic_origin = Some(*origin);
            }
        }
        let mut state = self.state.lock().await;
        match ytmusic_origin {
            Some("ytdlp") => state.ytmusic_ytdlp_fail = Some(error.clone()),
            Some(_) => state.ytmusic_innertube_fail = Some(error.clone()),
            None => {}
        }
        state.last_failure = Some(error);
    }
}

// yt music: innertube, затем yt-dlp; повторы после ошибки скачивания идут по той же
// лестнице, что и soundcloud
async fn next_ytmusic(
    state: &mut LadderState,
    track_id: u64,
    video_id: &str,
    quality: AudioQuality,
) -> Result<ResolvedStream, ResolveError> {
    if !state.ytmusic_innertube_tried {
        state.ytmusic_innertube_tried = true;
        match crate::api::ytmusic::player::resolve_stream(video_id, quality).await {
            Ok(info) => return Ok(ytmusic_resolved(info, video_id, quality, "innertube")),
            Err(err) => {
                log::info!("[stream] {track_id}: innertube не дал поток ({err}), пробую yt-dlp");
                state.ytmusic_innertube_fail = Some(err);
            }
        }
    }
    if !state.ytmusic_ytdlp_tried {
        state.ytmusic_ytdlp_tried = true;
        match crate::api::ytmusic::ytdlp::resolve(video_id, quality).await {
            Ok(info) => return Ok(ytmusic_resolved(info, video_id, quality, "ytdlp")),
            Err(err) => {
                log::info!("[stream] {track_id}: yt-dlp не дал поток: {err}");
                state.ytmusic_ytdlp_fail = Some(err);
            }
        }
    }
    Err(final_soundcloud_error(
        state.ytmusic_innertube_fail.take(),
        state.ytmusic_ytdlp_fail.take(),
    ))
}

fn ytmusic_resolved(
    info: StreamInfo,
    video_id: &str,
    quality: AudioQuality,
    origin: &'static str,
) -> ResolvedStream {
    let itag = info.itag;
    ResolvedStream {
        info,
        token: RenewToken::Ytmusic {
            video_id: video_id.to_string(),
            quality,
            itag,
            origin,
        },
    }
}

// лестница primary → anon → yt-dlp; полные кандидаты раньше превью
async fn next_soundcloud(
    state: &mut LadderState,
    track_id: u64,
    quality: AudioQuality,
    policy: ResolvePolicy,
) -> Result<LadderCandidate, ResolveError> {
    loop {
        if !state.primary_opened {
            state.primary_opened = true;
            match PrimaryStreamDeck::open(track_id, quality).await {
                Ok(deck) => state.primary = Some(deck),
                Err(err) => {
                    log::info!("[stream] primary не открылся: {err}");
                    state.primary_fail = Some(err);
                }
            }
        }
        if let Some(deck) = state.primary.as_mut() {
            let mut skipped_failure: Option<StreamError> = None;
            let next = deck
                .next_candidate_with(|protocol, preset, preview| {
                    let key = CandidateKey {
                        origin: CandidateOrigin::Primary,
                        preset: preset.to_string(),
                        protocol: protocol.to_string(),
                        preview,
                    };
                    match cooling_failure(track_id, quality, &key) {
                        Some(error) => {
                            log::info!("[stream] пропускаю недавно упавший {protocol} {preset}");
                            skipped_failure = Some(error);
                            true
                        }
                        None => false,
                    }
                })
                .await;
            if let Some(error) = skipped_failure {
                remember_cooled_failure(&mut state.last_failure, error);
            }
            match next {
                Ok(Some(info)) => {
                    let key = candidate_key(CandidateOrigin::Primary, &info);
                    if let Some(error) = cooling_failure(track_id, quality, &key) {
                        log::info!(
                            "[stream] пропускаю недавно упавший {} {}",
                            key.protocol,
                            key.preset
                        );
                        remember_cooled_failure(&mut state.last_failure, error);
                        continue;
                    }
                    let candidate = LadderCandidate { info, key };
                    if candidate.info.preview {
                        state.deferred_preview.push(candidate);
                        continue;
                    }
                    return Ok(candidate);
                }
                Ok(None) => state.primary = None,
                Err(err) => {
                    state.primary = None;
                    if state.primary_fail.is_none() {
                        state.primary_fail = Some(err);
                    }
                }
            }
        }
        if !state.anon_loaded {
            state.anon_loaded = true;
            match anon_client()
                .resolve_streams(&track_id.to_string(), quality)
                .await
            {
                Ok(list) => state.anon = list,
                Err(err) => {
                    log::info!("[stream] anon не дал кандидатов: {err}");
                    state.fallback_fail = Some(StreamError::other(err));
                }
            }
        }
        if state.anon_index < state.anon.len() {
            let info = state.anon[state.anon_index].clone();
            state.anon_index += 1;
            let key = candidate_key(CandidateOrigin::Anon, &info);
            if let Some(error) = cooling_failure(track_id, quality, &key) {
                remember_cooled_failure(&mut state.last_failure, error);
                continue;
            }
            let candidate = LadderCandidate { info, key };
            if candidate.info.preview {
                state.deferred_preview.push(candidate);
                continue;
            }
            return Ok(candidate);
        }
        // последний шанс до превью: yt-dlp умеет отдать полный поток, когда api молчит
        if !state.ytdlp_tried {
            state.ytdlp_tried = true;
            match crate::api::ytmusic::ytdlp::resolve_soundcloud(track_id, quality).await {
                Ok(info) => {
                    let key = candidate_key(CandidateOrigin::YtDlp, &info);
                    match cooling_failure(track_id, quality, &key) {
                        Some(error) => remember_cooled_failure(&mut state.last_failure, error),
                        None => {
                            let candidate = LadderCandidate { info, key };
                            if candidate.info.preview {
                                state.deferred_preview.push(candidate);
                            } else {
                                log::info!(
                                    "[stream] yt-dlp дал запасной поток для {}",
                                    track_id
                                );
                                return Ok(candidate);
                            }
                        }
                    }
                }
                Err(err) => {
                    log::info!("[stream] yt-dlp фолбэк не дал поток: {err}");
                    state.fallback_fail = Some(err);
                }
            }
        }
        if !state.deferred_preview.is_empty() {
            if policy.allow_preview {
                return Ok(state.deferred_preview.remove(0));
            }
            return Err(StreamError::preview_only(format!(
                "только 30-секундное превью, полный трек недоступен (трек {track_id})"
            )));
        }
        let primary = state.last_failure.take().or_else(|| state.primary_fail.take());
        let err = final_soundcloud_error(primary, state.fallback_fail.take());
        return Err(err);
    }
}

// продление подписанного url просит тот же формат, а не первый из лестницы:
// иначе у ranged-потока могла бы смениться длина файла посреди чтения
pub async fn renew(token: &RenewToken) -> Result<StreamInfo, ResolveError> {
    match token {
        RenewToken::Soundcloud {
            track_id,
            quality,
            candidate,
        } => refresh_candidate(*track_id, *quality, candidate).await,
        RenewToken::Ytmusic {
            video_id,
            quality,
            itag,
            ..
        } => {
            crate::api::ytmusic::player::invalidate(video_id, *quality);
            crate::api::ytmusic::ytdlp::invalidate(video_id, *quality);
            // тот же формат, но другой клиент: иначе придет та же ссылка
            match crate::api::ytmusic::player::resolve_stream_pinned(video_id, *quality, *itag)
                .await
            {
                Ok(info) => Ok(info),
                Err(_) => crate::api::ytmusic::ytdlp::resolve(video_id, *quality).await,
            }
        }
    }
}

async fn refresh_candidate(
    track_id: u64,
    quality: AudioQuality,
    wanted: &CandidateKey,
) -> Result<StreamInfo, StreamError> {
    match wanted.origin {
        CandidateOrigin::Primary => {
            let mut deck = PrimaryStreamDeck::open(track_id, quality).await?;
            while let Some(info) = deck.next_candidate().await? {
                if candidate_key(CandidateOrigin::Primary, &info) == *wanted {
                    return Ok(info);
                }
            }
        }
        CandidateOrigin::Anon => {
            let list = anon_client()
                .resolve_streams(&track_id.to_string(), quality)
                .await
                .map_err(StreamError::other)?;
            if let Some(info) = list
                .into_iter()
                .find(|info| candidate_key(CandidateOrigin::Anon, info) == *wanted)
            {
                return Ok(info);
            }
        }
        CandidateOrigin::YtDlp => {
            crate::api::ytmusic::ytdlp::invalidate(&format!("sc:{track_id}"), quality);
            let info = crate::api::ytmusic::ytdlp::resolve_soundcloud(track_id, quality).await?;
            if candidate_key(CandidateOrigin::YtDlp, &info) == *wanted {
                return Ok(info);
            }
        }
    }
    Err(StreamError::other("кандидат больше не резолвится"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(origin_protocol: &str, preset: &str, preview: bool) -> StreamInfo {
        StreamInfo {
            url: "https://cdn.example/audio".into(),
            genre: None,
            playback_count: None,
            preset: preset.into(),
            protocol: origin_protocol.into(),
            bitrate: Some(160),
            content_length: None,
            quality: AudioQuality::Best,
            preview,
            expires_at_ms: None,
            itag: None,
            loudness_lufs: None,
        }
    }

    #[tokio::test]
    async fn fatal_availability_hint_skips_network() {
        let dir = std::env::temp_dir().join(format!(
            "aether-resolver-availability-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::db::Db::open(&dir).unwrap();
        crate::stream_availability::init(&db);
        let track_id = u64::MAX - 4242;
        crate::stream_availability::record_unavailable(
            "soundcloud",
            track_id,
            "best",
            crate::stream_availability::started_at_ms(),
            &StreamError::encrypted("encrypted hls is not supported"),
        );
        let resolver = StreamResolver::new(ResolveRequest::new(
            track_id,
            AudioQuality::Best,
            ResolvePurpose::Streaming,
            true,
        ));
        let started = Instant::now();
        let error = resolver
            .next()
            .await
            .expect_err("окончательный отказ из кэша должен вернуться сразу");
        assert_eq!(error.fail, StreamFail::Encrypted);
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "сеть не должна подниматься: {:?}",
            started.elapsed()
        );
        drop(db);
    }

    #[test]
    fn candidate_key_keeps_origin_protocol_preset_and_preview() {
        let primary = candidate_key(CandidateOrigin::Primary, &info("hls", "aac_160k", false));
        let anon = candidate_key(CandidateOrigin::Anon, &info("hls", "aac_160k", false));
        let fallback = candidate_key(
            CandidateOrigin::YtDlp,
            &info("progressive", "mp3_ytdlp", false),
        );
        let preview = candidate_key(CandidateOrigin::Primary, &info("hls", "aac_160k", true));
        assert_ne!(primary, anon);
        assert_ne!(primary, fallback);
        assert_ne!(primary, preview);
    }

    #[test]
    fn failed_candidate_cools_down_only_for_same_track_and_quality() {
        let track_id = u64::MAX - 7;
        let key = candidate_key(CandidateOrigin::Primary, &info("hls", "aac_160k", false));
        assert!(cooling_failure(track_id, AudioQuality::Medium, &key).is_none());
        mark_candidate_failed(
            track_id,
            AudioQuality::Medium,
            &key,
            StreamError::encrypted("encrypted hls is not supported"),
            crate::stream_availability::started_at_ms(),
        );
        let error = cooling_failure(track_id, AudioQuality::Medium, &key).expect("ошибка сохранена");
        assert_eq!(error.fail, StreamFail::Encrypted);
        assert_eq!(error.message, "encrypted hls is not supported");
        assert!(cooling_failure(track_id, AudioQuality::Best, &key).is_none());
        assert!(cooling_failure(track_id - 1, AudioQuality::Medium, &key).is_none());
    }

    #[test]
    fn cooled_fatal_failure_is_not_replaced_by_unavailable() {
        let mut last = None;
        remember_cooled_failure(&mut last, StreamError::other("network"));
        remember_cooled_failure(
            &mut last,
            StreamError::encrypted("encrypted hls is not supported"),
        );
        assert_eq!(
            last.as_ref().map(|error| error.fail),
            Some(StreamFail::Encrypted)
        );
        remember_cooled_failure(&mut last, StreamError::other("later network"));
        assert_eq!(
            last.as_ref().map(|error| error.fail),
            Some(StreamFail::Encrypted)
        );
    }

    #[test]
    fn purpose_changes_only_the_preview_policy() {
        let streaming = ResolveRequest::new(
            1,
            AudioQuality::Low,
            ResolvePurpose::Streaming,
            false,
        );
        assert!(streaming.policy().allow_preview);

        let full_cache = ResolveRequest::new(
            1,
            AudioQuality::Low,
            ResolvePurpose::FullCache,
            false,
        );
        assert!(!full_cache.policy().allow_preview);

        let allowed = ResolveRequest::new(1, AudioQuality::Best, ResolvePurpose::FullCache, true);
        assert!(allowed.policy().allow_preview);

        let prefetch = ResolveRequest::new(
            1,
            AudioQuality::Best,
            ResolvePurpose::Prefetch,
            false,
        );
        assert!(prefetch.policy().allow_preview);
    }

    #[test]
    fn transient_fallback_does_not_turn_primary_drm_into_persistent_fact() {
        let primary = Some(StreamError::encrypted("encrypted hls is not supported"));
        let network = Some(StreamError::other("yt-dlp: http 503"));
        let result = final_soundcloud_error(primary, network);
        assert_eq!(result.fail, StreamFail::Unavailable);

        let confirmed = final_soundcloud_error(
            Some(StreamError::encrypted("encrypted hls is not supported")),
            Some(StreamError::other("This video is DRM protected")),
        );
        assert_eq!(confirmed.fail, StreamFail::Encrypted);

        let only_fallback = final_soundcloud_error(None, Some(StreamError::other("This video is DRM protected")));
        assert_eq!(only_fallback.fail, StreamFail::Encrypted);
    }

    #[tokio::test]
    async fn ytmusic_fatal_availability_hint_skips_network() {
        let dir = std::env::temp_dir().join(format!(
            "aether-resolver-ytmusic-availability-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::db::Db::open(&dir).unwrap();
        crate::stream_availability::init(&db);
        let video_id = "aether-missing-video";
        let track_id = crate::api::core::source::yt_track_id(video_id);
        crate::stream_availability::record_unavailable(
            "ytmusic",
            track_id,
            "best",
            crate::stream_availability::started_at_ms(),
            &StreamError::geo("трек недоступен в регионе"),
        );
        let resolver = StreamResolver::ytmusic(
            ResolveRequest::new(track_id, AudioQuality::Best, ResolvePurpose::Streaming, true),
            video_id,
        );
        let started = Instant::now();
        let error = resolver
            .next()
            .await
            .expect_err("фатальный отказ ytmusic из кэша должен вернуться сразу");
        assert_eq!(error.fail, StreamFail::Geo);
        assert!(started.elapsed() < Duration::from_secs(1));
        drop(db);
    }

    #[tokio::test]
    async fn ytmusic_live_failure_marks_availability_suspect() {
        let dir = std::env::temp_dir().join(format!(
            "aether-resolver-ytmusic-suspect-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::db::Db::open(&dir).unwrap();
        crate::stream_availability::init(&db);
        let video_id = "aether-suspect-video";
        let track_id = crate::api::core::source::yt_track_id(video_id);
        let quality = AudioQuality::Medium;
        crate::stream_availability::record_ok(
            "ytmusic",
            track_id,
            quality.label(),
            "innertube",
            "progressive",
            "aac_140k",
        );
        let resolver = StreamResolver::ytmusic(
            ResolveRequest::new(track_id, quality, ResolvePurpose::FullCache, false),
            video_id,
        );
        let before =
            crate::stream_availability::lookup_stream("ytmusic", track_id, quality.label())
                .expect("запись ytmusic ok должна быть видна");
        assert_eq!(before.status, "ok");
        let token = RenewToken::Ytmusic {
            video_id: video_id.to_string(),
            quality,
            itag: Some(140),
            origin: "innertube",
        };
        assert_eq!(token.cache_origin(), "innertube");
        resolver
            .mark_failed(&token, StreamError::other("http 403"))
            .await;
        assert!(
            crate::stream_availability::lookup_stream("ytmusic", track_id, quality.label())
                .is_none(),
            "живой отказ ytmusic должен снять ok-подсказку"
        );
        drop(db);
    }

    #[test]
    fn media_failure_classification_is_shared() {
        assert_eq!(
            classify_media_failure("encrypted hls is not supported").fail,
            StreamFail::Encrypted
        );
        assert_eq!(
            classify_media_failure("трек недоступен в регионе (policy BLOCK)").fail,
            StreamFail::Geo
        );
        let network = classify_media_failure("http 503");
        assert_eq!(network.fail, StreamFail::Unavailable);
        assert_eq!(network.code(), "unavailable");
    }
}
