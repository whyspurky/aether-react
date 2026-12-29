use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Semaphore;

use crate::api::core::models::{parse_items, Track};
use super::client::fetch_retry;
use super::{client_id, BASE_URL};

const REC_LIMIT_MAX: usize = 60;
const SEEDS_MAX: usize = 8;
const EXCLUDE_MAX: usize = 400;
const HEARD_MAX: usize = 400;
const DISLIKED_MAX: usize = 120;
const GENRES_MAX: usize = 4;
const MIN_REC_MS: u64 = 60_000;
const MAX_REC_MS: u64 = 900_000;
const INFLIGHT: usize = 4;
const MAX_SOURCES: usize = 18;
const CACHE_TTL: Duration = Duration::from_secs(600);
const CACHE_MAX: usize = 96;

// сколько треков одного артиста в выдаче и в одном бакете
const PER_ARTIST_MAX: usize = 2;
const PER_ARTIST_BUCKET_MAX: usize = 1;

// лимиты подзапросов
const RELATED_TRACKS_LIMIT: usize = 25;
const ARTIST_TOP_LIMIT: usize = 10;
const HOP_TOP_LIMIT: usize = 8;
const RELATED_ARTIST_LIMIT: usize = 8;
const RELATED_ARTISTS_TAKE: usize = 3;
const FAR_ARTISTS_TAKE: usize = 2;
const GENRE_SEARCH_LIMIT: usize = 12;
const SEED_TRACKS_TAKE: usize = 5;
const SEED_ARTISTS_TAKE: usize = 4;

// веса источников: чем ближе источник к сиду, тем больше вклад
const BASE_TRACK_RELATED: f64 = 6.0;
const BASE_ARTIST_TOP: f64 = 6.0;
const BASE_HOP1: f64 = 4.0;
const BASE_HOP2: f64 = 2.0;
const BASE_GENRE: f64 = 2.5;

// co-occurrence: сколько разных сидов указали на один и тот же трек
const COOC_W: f64 = 4.0;
const COOC_MIN: usize = 2;

const AFFINITY_SEED: f64 = 3.0;
const AFFINITY_HOP1: f64 = 1.5;
const AFFINITY_HOP2: f64 = 0.6;
const GENRE_W: f64 = 0.8;
const PLAYS_W: f64 = 0.8;
const DEEP_CUT_W: f64 = 0.35;
const DEEP_CUT_MAX_PLAYS: u64 = 5_000;
const NOVEL_W: f64 = 1.2;
const FRESH_YEAR_W: f64 = 0.8;
const RECENT_YEAR_W: f64 = 0.4;
const SNIP_PENALTY: f64 = 1.0;
const JITTER_W: f64 = 0.35;
const SAME_RECORDING_MS: u64 = 3_000;

// словарь холодного старта: широкие жанровые запросы, а не список имен.
// нужен только когда у профиля нет ни одного сида
const COLD_GENRES: &[&str] = &[
    "phonk", "rap", "house", "electronic", "lo-fi", "hyperpop", "drill", "indie",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Hop {
    Seed,
    One,
    Two,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Bucket {
    Wave,
    SameArtist,
    Adjacent,
    SameVibe,
    Fresh,
    Other,
}

impl Bucket {
    const ORDER: [Bucket; 6] = [
        Bucket::Wave,
        Bucket::SameArtist,
        Bucket::Adjacent,
        Bucket::SameVibe,
        Bucket::Fresh,
        Bucket::Other,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Discovery {
    Familiar,
    Balanced,
    Fresh,
}

impl Discovery {
    fn parse(value: Option<&str>) -> Self {
        match value.unwrap_or("") {
            "familiar" => Self::Familiar,
            "fresh" => Self::Fresh,
            _ => Self::Balanced,
        }
    }

    // новизна это не множитель скора, а доли бакетов: сколько места
    // отдано незнакомым артистам
    fn shares(self) -> [(Bucket, f64); 6] {
        match self {
            Self::Familiar => [
                (Bucket::Wave, 0.34),
                (Bucket::SameArtist, 0.30),
                (Bucket::Adjacent, 0.06),
                (Bucket::SameVibe, 0.20),
                (Bucket::Fresh, 0.02),
                (Bucket::Other, 0.08),
            ],
            Self::Fresh => [
                (Bucket::Wave, 0.24),
                (Bucket::SameArtist, 0.06),
                (Bucket::Adjacent, 0.26),
                (Bucket::SameVibe, 0.20),
                (Bucket::Fresh, 0.18),
                (Bucket::Other, 0.06),
            ],
            Self::Balanced => [
                (Bucket::Wave, 0.30),
                (Bucket::SameArtist, 0.16),
                (Bucket::Adjacent, 0.12),
                (Bucket::SameVibe, 0.22),
                (Bucket::Fresh, 0.12),
                (Bucket::Other, 0.08),
            ],
        }
    }

    fn novelty(self) -> f64 {
        match self {
            Self::Familiar => 0.4,
            Self::Balanced => 1.0,
            Self::Fresh => 1.6,
        }
    }
}

fn unit_weight() -> f64 {
    1.0
}

#[derive(Debug, Clone, Deserialize)]
pub struct WeightedId {
    pub id: u64,
    #[serde(default = "unit_weight")]
    pub w: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WeightedName {
    pub name: String,
    #[serde(default = "unit_weight")]
    pub w: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecRequest {
    #[serde(default)]
    intent: String,
    #[serde(default)]
    limit: Option<u32>,
    #[serde(default)]
    discovery: Option<String>,
    // стиль волны: жанр из вкуса, сужает подбор до одной темы
    #[serde(default)]
    style: Option<String>,
    #[serde(default)]
    seed_artists: Vec<WeightedId>,
    #[serde(default)]
    seed_tracks: Vec<WeightedId>,
    #[serde(default)]
    genres: Vec<WeightedName>,
    #[serde(default)]
    exclude: Vec<u64>,
    #[serde(default)]
    disliked_artists: Vec<u64>,
    #[serde(default)]
    heard_artists: Vec<u64>,
    // отношение дизлайков к реакциям в текущей сессии волны: 0..1
    #[serde(default)]
    neg_rate: Option<f64>,
    #[serde(default)]
    salt: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecSection {
    pub id: Bucket,
    pub track_ids: Vec<u64>,
}

// ответ фронту: плоский список в порядке бакетов плюс разбивка для секций
#[derive(Debug, Serialize)]
pub struct Recommendations {
    pub collection: Vec<Track>,
    pub sections: Vec<RecSection>,
    pub sources: HashMap<&'static str, usize>,
    pub requested: usize,
}

impl Recommendations {
    fn empty(limit: usize) -> Self {
        Self {
            collection: Vec::new(),
            sections: Vec::new(),
            sources: HashMap::new(),
            requested: limit,
        }
    }
}

#[derive(Debug, Clone)]
enum Source {
    TrackRelated { track: u64, weight: f64 },
    ArtistTop { artist: u64, weight: f64, hop: Hop },
    // артисты рядом с сидом: их toptracks
    ArtistGraph { artist: u64, weight: f64 },
    // второй круг графа, заметно дальше от вкуса
    ArtistGraphFar { artist: u64, weight: f64 },
    GenreSearch { genre: String, weight: f64 },
}

impl Source {
    fn kind(&self) -> &'static str {
        match self {
            Source::TrackRelated { .. } => "track_related",
            Source::ArtistTop { .. } => "artist_top",
            Source::ArtistGraph { .. } => "artist_graph",
            Source::ArtistGraphFar { .. } => "artist_graph_far",
            Source::GenreSearch { .. } => "genre_search",
        }
    }
}

struct Fetched {
    kind: &'static str,
    base: f64,
    seed_weight: f64,
    // ключ сида: по нему считается co-occurrence, у расширений графа его нет
    seed_key: Option<String>,
    items: Vec<Value>,
    // артисты, найденные по графу, с их дистанцией от сида
    discovered: Vec<(u64, Hop)>,
}

impl Fetched {
    fn miss(kind: &'static str) -> Self {
        Self {
            kind,
            base: 0.0,
            seed_weight: 0.0,
            seed_key: None,
            items: Vec::new(),
            discovered: Vec::new(),
        }
    }
}

struct Agg {
    track: Value,
    artist: u64,
    id: u64,
    source_score: f64,
    cooc: HashSet<String>,
}

#[derive(Clone)]
struct Candidate {
    track: Value,
    artist: u64,
    id: u64,
    score: f64,
    bucket: Bucket,
}

struct Ctx {
    seed_artists: HashSet<u64>,
    related: HashMap<u64, Hop>,
    genres: Vec<(String, f64)>,
    heard: HashSet<u64>,
    discovery: Discovery,
    neg_rate: f64,
    year: i32,
    salt: u64,
}

static SOURCE_CACHE: OnceLock<Mutex<HashMap<String, (Instant, Value)>>> = OnceLock::new();
static REC_SEM: OnceLock<Semaphore> = OnceLock::new();

fn cache() -> &'static Mutex<HashMap<String, (Instant, Value)>> {
    SOURCE_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_get(url: &str) -> Option<Value> {
    let mut guard = cache().lock().ok()?;
    let expired = guard
        .get(url)
        .map(|(at, _)| at.elapsed() > CACHE_TTL)
        .unwrap_or(true);
    if expired {
        // просроченная запись держит полные треки, поэтому удаляем сразу
        guard.remove(url);
        return None;
    }
    guard.get(url).map(|(_, value)| value.clone())
}

fn cache_put(url: &str, value: Value) {
    let Ok(mut guard) = cache().lock() else { return };
    // shortcut: при переполнении чистим кэш целиком, рекомендации восстановятся запросом
    if guard.len() >= CACHE_MAX {
        guard.clear();
    }
    guard.insert(url.to_string(), (Instant::now(), value));
}

// один общий лимит на все источники: главная не должна выстреливать десятком запросов
async fn cached_json(url: &str) -> Option<Value> {
    if let Some(value) = cache_get(url) {
        return Some(value);
    }
    let _permit = REC_SEM
        .get_or_init(|| Semaphore::new(INFLIGHT))
        .acquire()
        .await;
    match fetch_retry(url).await {
        Ok(value) => {
            cache_put(url, value.clone());
            Some(value)
        }
        Err(_) => None,
    }
}

fn collection_of(data: &Value) -> Vec<Value> {
    let raw = match data.as_array() {
        Some(items) => items.clone(),
        None => data
            .get("collection")
            .and_then(|items| items.as_array())
            .cloned()
            .unwrap_or_default(),
    };
    raw.into_iter()
        .filter(|item| item.get("id").is_some() && item.get("user").is_some())
        .collect()
}

fn user_ids_of(data: &Value) -> Vec<u64> {
    let raw = match data.as_array() {
        Some(items) => items.clone(),
        None => data
            .get("collection")
            .and_then(|items| items.as_array())
            .cloned()
            .unwrap_or_default(),
    };
    raw.iter().filter_map(|item| item["id"].as_u64()).collect()
}

async fn artist_toptracks(artist: u64, limit: usize) -> Option<Vec<Value>> {
    let url = format!(
        "{}/users/{}/toptracks?client_id={}&limit={}&linked_partitioning=1",
        BASE_URL,
        artist,
        client_id(),
        limit
    );
    cached_json(&url).await.map(|data| collection_of(&data))
}

async fn related_artists(artist: u64) -> Option<Vec<u64>> {
    let url = format!(
        "{}/users/{}/related?client_id={}&limit={}&linked_partitioning=1",
        BASE_URL,
        artist,
        client_id(),
        RELATED_ARTIST_LIMIT
    );
    cached_json(&url)
        .await
        .map(|data| user_ids_of(&data).into_iter().filter(|uid| *uid != artist).collect())
}

async fn fetch_source(src: Source) -> Fetched {
    let kind = src.kind();
    match src {
        Source::TrackRelated { track, weight } => {
            let url = format!(
                "{}/tracks/{}/related?client_id={}&limit={}&linked_partitioning=1",
                BASE_URL,
                track,
                client_id(),
                RELATED_TRACKS_LIMIT
            );
            match cached_json(&url).await {
                Some(data) => Fetched {
                    kind,
                    base: BASE_TRACK_RELATED,
                    seed_weight: weight,
                    seed_key: Some(format!("t{track}")),
                    items: collection_of(&data),
                    discovered: Vec::new(),
                },
                None => Fetched::miss(kind),
            }
        }
        Source::ArtistTop { artist, weight, hop } => {
            let base = match hop {
                Hop::Seed => BASE_ARTIST_TOP,
                Hop::One => BASE_HOP1,
                Hop::Two => BASE_HOP2,
            };
            let seed_key = match hop {
                Hop::Seed => Some(format!("a{artist}")),
                _ => None,
            };
            let items = artist_toptracks(artist, ARTIST_TOP_LIMIT).await.unwrap_or_default();
            Fetched { kind, base, seed_weight: weight, seed_key, items, discovered: Vec::new() }
        }
        Source::ArtistGraph { artist, weight } => {
            let Some(near) = related_artists(artist).await else {
                return Fetched::miss(kind);
            };
            let near: Vec<u64> = near.into_iter().take(RELATED_ARTISTS_TAKE).collect();
            let tops: Vec<Option<Vec<Value>>> = stream::iter(near.iter().copied())
                .map(|uid| async move { artist_toptracks(uid, HOP_TOP_LIMIT).await })
                .buffered(RELATED_ARTISTS_TAKE)
                .collect()
                .await;
            let mut items = Vec::new();
            for page in tops.into_iter().flatten() {
                items.extend(page);
            }
            Fetched {
                kind,
                base: BASE_HOP1,
                seed_weight: weight,
                seed_key: None,
                items,
                discovered: near.into_iter().map(|uid| (uid, Hop::One)).collect(),
            }
        }
        Source::ArtistGraphFar { artist, weight } => {
            let Some(near) = related_artists(artist).await else {
                return Fetched::miss(kind);
            };
            let near: Vec<u64> = near.into_iter().take(RELATED_ARTISTS_TAKE).collect();
            let mut items = Vec::new();
            let mut far_ids: Vec<u64> = Vec::new();
            for uid in near.iter().take(1) {
                let Some(far) = related_artists(*uid).await else { continue };
                let found: Vec<u64> = far
                    .into_iter()
                    .filter(|id| !near.contains(id))
                    .take(FAR_ARTISTS_TAKE)
                    .collect();
                let tops: Vec<Option<Vec<Value>>> = stream::iter(found.iter().copied())
                    .map(|fid| async move { artist_toptracks(fid, HOP_TOP_LIMIT).await })
                    .buffered(FAR_ARTISTS_TAKE)
                    .collect()
                    .await;
                for (fid, page) in found.into_iter().zip(tops) {
                    if let Some(tops) = page {
                        items.extend(tops);
                    }
                    far_ids.push(fid);
                }
            }
            Fetched {
                kind,
                base: BASE_HOP2,
                seed_weight: weight,
                seed_key: None,
                items,
                discovered: far_ids.into_iter().map(|uid| (uid, Hop::Two)).collect(),
            }
        }
        Source::GenreSearch { genre, weight } => {
            let url = format!(
                "{}/search/tracks?client_id={}&q={}&limit={}&offset=0",
                BASE_URL,
                client_id(),
                urlencoding::encode(&genre),
                GENRE_SEARCH_LIMIT
            );
            match cached_json(&url).await {
                Some(data) => Fetched {
                    kind,
                    base: BASE_GENRE,
                    seed_weight: weight,
                    // жанровый запрос слишком широкий, чтобы считаться подтверждением
                    seed_key: None,
                    items: collection_of(&data),
                    discovered: Vec::new(),
                },
                None => Fetched::miss(kind),
            }
        }
    }
}

fn is_playable(track: &Value) -> bool {
    let Some(id) = track["id"].as_u64() else {
        return false;
    };
    if id == 0 {
        return false;
    }
    let duration = track["duration"].as_u64().unwrap_or(0);
    if !(MIN_REC_MS..MAX_REC_MS).contains(&duration) {
        return false;
    }
    if track["user"]["id"].as_u64().unwrap_or(0) == 0 {
        return false;
    }
    if track["streamable"].as_bool() == Some(false) {
        return false;
    }
    if track["policy"].as_str() == Some("BLOCK") {
        return false;
    }
    track["title"].as_str().map_or(false, |title| !title.is_empty())
}

// версии и фиты вырезаем, иначе один и тот же трек приходит по три раза
fn title_key(title: &str) -> String {
    let lower = title.to_lowercase();
    let mut stripped = String::with_capacity(lower.len());
    let mut depth = 0i32;
    for ch in lower.chars() {
        match ch {
            '(' | '[' => {
                depth += 1;
                continue;
            }
            ')' | ']' => {
                depth = (depth - 1).max(0);
                continue;
            }
            _ => {}
        }
        if depth > 0 {
            continue;
        }
        stripped.push(ch);
    }
    let mut cleaned = stripped;
    for tag in [
        "feat", "ft", "prod", "remix", "slowed", "sped up", "reverb", "instrumental", "live",
        "remaster",
    ] {
        cleaned = cleaned.replace(tag, " ");
    }
    cleaned
        .chars()
        .map(|ch| if ch.is_alphanumeric() { ch } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn rand01(id: u64, salt: u64) -> f64 {
    let mut z = id.wrapping_add(salt).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^= z >> 31;
    (z as f64) / (u64::MAX as f64)
}

fn jitter(id: u64, salt: u64) -> f64 {
    rand01(id, salt) * JITTER_W
}

fn current_year() -> i32 {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    1970 + (secs / 31_556_952) as i32
}

fn genre_match(track: &Value, genres: &[(String, f64)]) -> f64 {
    if genres.is_empty() {
        return 0.0;
    }
    let genre = track["genre"].as_str().unwrap_or("").to_lowercase();
    if genre.is_empty() {
        return 0.0;
    }
    genres
        .iter()
        .filter(|(name, _)| genre == *name || genre.contains(name.as_str()))
        .map(|(_, weight)| *weight)
        .fold(0.0, f64::max)
}

fn score(track: &Value, agg: &Agg, ctx: &Ctx) -> f64 {
    let artist = agg.artist;
    let mut value = agg.source_score;

    // главный сигнал похожести: сколько разных сидов указали на этот трек
    let cooc = agg.cooc.len() as f64;
    if cooc > 0.0 {
        value += COOC_W * (1.0 - 0.5f64.powf(cooc));
    }

    if ctx.seed_artists.contains(&artist) {
        value += AFFINITY_SEED;
    } else if let Some(hop) = ctx.related.get(&artist) {
        value += match hop {
            Hop::One => AFFINITY_HOP1,
            _ => AFFINITY_HOP2,
        };
    }

    value += GENRE_W * genre_match(track, &ctx.genres);

    let plays = track["playback_count"].as_u64().unwrap_or(0);
    value += PLAYS_W * (((plays + 1) as f64).log10() / 6.0).clamp(0.0, 1.0);
    if plays < DEEP_CUT_MAX_PLAYS {
        value += DEEP_CUT_W;
    }

    if !ctx.heard.contains(&artist) && !ctx.seed_artists.contains(&artist) {
        value += NOVEL_W * ctx.discovery.novelty() * (1.0 - ctx.neg_rate);
    }

    if let Some(year) = track["created_at"]
        .as_str()
        .and_then(|value| value.get(0..4))
        .and_then(|year| year.parse::<i32>().ok())
    {
        value += if year >= ctx.year {
            FRESH_YEAR_W
        } else if year == ctx.year - 1 {
            RECENT_YEAR_W
        } else {
            0.0
        };
    }

    if track["policy"].as_str() == Some("SNIP") {
        value -= SNIP_PENALTY;
    }

    value + jitter(agg.id, ctx.salt)
}

fn bucket_of(agg: &Agg, ctx: &Ctx) -> Bucket {
    if agg.cooc.len() >= COOC_MIN {
        return Bucket::Wave;
    }
    if ctx.seed_artists.contains(&agg.artist) {
        return Bucket::SameArtist;
    }
    if ctx.related.contains_key(&agg.artist) {
        return Bucket::Adjacent;
    }
    // в режиме новизны незнакомый артист важнее жанрового совпадения
    if ctx.discovery == Discovery::Fresh && !ctx.heard.contains(&agg.artist) {
        return Bucket::Fresh;
    }
    if genre_match(&agg.track, &ctx.genres) > 0.0 {
        return Bucket::SameVibe;
    }
    if !ctx.heard.contains(&agg.artist) {
        return Bucket::Fresh;
    }
    Bucket::Other
}

fn normalize(req: &mut RecRequest) {
    req.seed_artists.truncate(SEEDS_MAX);
    req.seed_tracks.truncate(SEEDS_MAX);
    req.genres.truncate(GENRES_MAX);
    req.exclude.truncate(EXCLUDE_MAX);
    req.disliked_artists.truncate(DISLIKED_MAX);
    req.heard_artists.truncate(HEARD_MAX);
    for seed in req.seed_artists.iter_mut().chain(req.seed_tracks.iter_mut()) {
        seed.w = seed.w.clamp(0.05, 1.0);
    }
    for genre in req.genres.iter_mut() {
        genre.name = genre.name.trim().to_lowercase();
        genre.w = genre.w.clamp(0.05, 1.0);
    }
    req.genres.retain(|genre| !genre.name.is_empty());

    // выбранный стиль заменяет весь жанровый набор: волна играет одну тему
    if let Some(style) = req.style.as_ref().map(|value| value.trim().to_lowercase()) {
        if !style.is_empty() {
            req.genres = vec![WeightedName { name: style, w: 1.0 }];
        }
    }
}

fn plan_sources(req: &RecRequest) -> Vec<Source> {
    let mut sources = Vec::new();

    match req.intent.as_str() {
        "related" => {
            // радио от трека: сид-трек идет первым и с полным весом
            for seed in req.seed_tracks.iter().take(3) {
                sources.push(Source::TrackRelated { track: seed.id, weight: seed.w });
            }
            for seed in req.seed_artists.iter().take(2) {
                sources.push(Source::ArtistTop { artist: seed.id, weight: seed.w, hop: Hop::Seed });
            }
            for seed in req.seed_artists.iter().take(2) {
                sources.push(Source::ArtistGraph { artist: seed.id, weight: seed.w });
            }
        }
        "popular" => {
            // популярное строится из окружения вкуса, а не из списка имен
            for seed in req.seed_tracks.iter().take(4) {
                sources.push(Source::TrackRelated { track: seed.id, weight: seed.w });
            }
            for seed in req.seed_artists.iter().take(3) {
                sources.push(Source::ArtistTop { artist: seed.id, weight: seed.w, hop: Hop::Seed });
            }
            for seed in req.seed_artists.iter().take(2) {
                sources.push(Source::ArtistGraph { artist: seed.id, weight: seed.w });
                sources.push(Source::ArtistGraphFar { artist: seed.id, weight: seed.w });
            }
            if sources.is_empty() {
                for genre in COLD_GENRES.iter().take(4) {
                    sources.push(Source::GenreSearch { genre: (*genre).to_string(), weight: 1.0 });
                }
            }
        }
        _ => {
            // волна: без истории и избранного строить нечего, фронт в этом случае
            // карточку не показывает
            if req.seed_artists.is_empty() && req.seed_tracks.is_empty() {
                return Vec::new();
            }
            for seed in req.seed_tracks.iter().take(SEED_TRACKS_TAKE) {
                sources.push(Source::TrackRelated { track: seed.id, weight: seed.w });
            }
            for seed in req.seed_artists.iter().take(SEED_ARTISTS_TAKE) {
                sources.push(Source::ArtistTop { artist: seed.id, weight: seed.w, hop: Hop::Seed });
            }
            for seed in req.seed_artists.iter().take(2) {
                sources.push(Source::ArtistGraph { artist: seed.id, weight: seed.w });
            }
            for genre in req.genres.iter().take(2) {
                sources.push(Source::GenreSearch { genre: genre.name.clone(), weight: genre.w });
            }
        }
    }

    sources.truncate(MAX_SOURCES);
    sources
}

fn aggregate(fetched: Vec<Fetched>, exclude: &HashSet<u64>, disliked: &HashSet<u64>) -> (Vec<Agg>, HashMap<u64, Hop>, HashMap<&'static str, usize>) {
    let mut map: HashMap<u64, Agg> = HashMap::new();
    let mut related: HashMap<u64, Hop> = HashMap::new();
    let mut counts: HashMap<&'static str, usize> = HashMap::new();

    for batch in fetched {
        counts.insert(batch.kind, batch.items.len());
        for (artist, hop) in batch.discovered {
            related
                .entry(artist)
                .and_modify(|current| {
                    if hop < *current {
                        *current = hop;
                    }
                })
                .or_insert(hop);
        }
        for item in batch.items {
            let Some(id) = item["id"].as_u64() else { continue };
            let artist = item["user"]["id"].as_u64().unwrap_or(0);
            if id == 0 || artist == 0 || exclude.contains(&id) || disliked.contains(&artist) {
                continue;
            }
            let entry = map.entry(id).or_insert_with(|| Agg {
                track: item,
                artist,
                id,
                source_score: 0.0,
                cooc: HashSet::new(),
            });
            let contribution = batch.base * batch.seed_weight;
            if contribution > entry.source_score {
                entry.source_score = contribution;
            }
            if let Some(key) = &batch.seed_key {
                entry.cooc.insert(key.clone());
            }
        }
    }

    (map.into_values().collect(), related, counts)
}

fn rank(pool: Vec<Agg>, ctx: &Ctx) -> HashMap<Bucket, Vec<Candidate>> {
    let mut grouped: HashMap<Bucket, Vec<Candidate>> = HashMap::new();
    for agg in pool {
        if !is_playable(&agg.track) {
            continue;
        }
        let value = score(&agg.track, &agg, ctx);
        let bucket = bucket_of(&agg, ctx);
        grouped.entry(bucket).or_default().push(Candidate {
            track: agg.track,
            artist: agg.artist,
            id: agg.id,
            score: value,
            bucket,
        });
    }
    for list in grouped.values_mut() {
        list.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    }
    grouped
}

// тот же артист и то же название с близкой длительностью считаем одним треком
fn dedupe_recordings(ranked: &mut HashMap<Bucket, Vec<Candidate>>) {
    let mut kept: HashMap<(u64, String), Vec<u64>> = HashMap::new();
    let mut dropped: HashSet<u64> = HashSet::new();

    // идем от лучшего скора к худшему, чтобы в дедупе оставался сильнейший вариант
    let mut flat: Vec<(f64, Bucket, usize)> = ranked
        .iter()
        .flat_map(|(bucket, list)| {
            list.iter()
                .enumerate()
                .map(move |(index, candidate)| (candidate.score, *bucket, index))
        })
        .collect();
    flat.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));

    for (_, bucket, index) in flat {
        let candidate = &ranked[&bucket][index];
        let key = (
            candidate.artist,
            title_key(candidate.track["title"].as_str().unwrap_or("")),
        );
        let duration = candidate.track["duration"].as_u64().unwrap_or(0);
        let entry = kept.entry(key).or_default();
        if entry
            .iter()
            .any(|other| other.abs_diff(duration) <= SAME_RECORDING_MS)
        {
            dropped.insert(candidate.id);
        } else {
            entry.push(duration);
        }
    }

    if dropped.is_empty() {
        return;
    }
    for list in ranked.values_mut() {
        list.retain(|candidate| !dropped.contains(&candidate.id));
    }
}

fn allocate(
    mut ranked: HashMap<Bucket, Vec<Candidate>>,
    limit: usize,
    discovery: Discovery,
) -> Vec<Candidate> {
    let mut out: Vec<Candidate> = Vec::with_capacity(limit);
    let mut per_artist: HashMap<u64, usize> = HashMap::new();
    let mut per_bucket: HashMap<(Bucket, u64), usize> = HashMap::new();
    let mut rest: Vec<Candidate> = Vec::new();

    for (bucket, share) in discovery.shares() {
        let target = ((limit as f64) * share).round() as usize;
        let Some(list) = ranked.remove(&bucket) else { continue };
        let mut taken = 0;
        for candidate in list {
            if out.len() >= limit {
                rest.push(candidate);
                continue;
            }
            if taken >= target {
                rest.push(candidate);
                continue;
            }
            let used = per_artist.get(&candidate.artist).copied().unwrap_or(0);
            let in_bucket = per_bucket
                .get(&(bucket, candidate.artist))
                .copied()
                .unwrap_or(0);
            if used >= PER_ARTIST_MAX || in_bucket >= PER_ARTIST_BUCKET_MAX {
                rest.push(candidate);
                continue;
            }
            *per_artist.entry(candidate.artist).or_insert(0) += 1;
            *per_bucket.entry((bucket, candidate.artist)).or_insert(0) += 1;
            taken += 1;
            out.push(candidate);
        }
    }

    // бакеты с нулевой долей и остатки добивают выдачу, чтобы список не был короче лимита
    for list in ranked.into_values() {
        rest.extend(list);
    }
    rest.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    for candidate in rest {
        if out.len() >= limit {
            break;
        }
        out.push(candidate);
    }

    out
}

#[tauri::command]
pub async fn get_recommendations(request: RecRequest) -> Result<Recommendations, String> {
    let mut req = request;
    let limit = req.limit.unwrap_or(20).clamp(1, REC_LIMIT_MAX as u32) as usize;
    normalize(&mut req);

    let sources = plan_sources(&req);
    if sources.is_empty() {
        return Ok(Recommendations::empty(limit));
    }

    let exclude: HashSet<u64> = req.exclude.iter().copied().collect();
    let disliked: HashSet<u64> = req.disliked_artists.iter().copied().collect();

    let fetched: Vec<Fetched> = stream::iter(
        sources
            .into_iter()
            .map(|source| async move { fetch_source(source).await }),
    )
    .buffered(INFLIGHT)
    .collect()
    .await;

    let (pool, related, counts) = aggregate(fetched, &exclude, &disliked);
    if pool.is_empty() {
        return Err("рекомендации: soundcloud не ответил".into());
    }

    // настроение сессии: чем больше дизлайков подряд, тем меньше новизны
    let neg_rate = req.neg_rate.unwrap_or(0.0).clamp(0.0, 1.0);

    let ctx = Ctx {
        seed_artists: req.seed_artists.iter().map(|seed| seed.id).collect(),
        related,
        genres: req
            .genres
            .iter()
            .map(|genre| (genre.name.clone(), genre.w))
            .collect(),
        heard: req.heard_artists.iter().copied().collect(),
        discovery: Discovery::parse(req.discovery.as_deref()),
        neg_rate,
        year: current_year(),
        salt: req.salt,
    };

    let mut ranked = rank(pool, &ctx);
    dedupe_recordings(&mut ranked);
    let picked = allocate(ranked, limit, ctx.discovery);

    let mut collection: Vec<Track> = Vec::with_capacity(picked.len());
    let mut sections: Vec<RecSection> = Vec::new();
    for bucket in Bucket::ORDER {
        let values: Vec<Value> = picked
            .iter()
            .filter(|candidate| candidate.bucket == bucket)
            .map(|candidate| candidate.track.clone())
            .collect();
        if values.is_empty() {
            continue;
        }
        let (tracks, skipped) = parse_items::<Track>(Value::Array(values));
        if skipped > 0 {
            log::warn!("[recs] пропущено {skipped} треков без нужных полей");
        }
        if tracks.is_empty() {
            continue;
        }
        sections.push(RecSection {
            id: bucket,
            track_ids: tracks.iter().map(|track| track.id).collect(),
        });
        collection.extend(tracks);
    }

    Ok(Recommendations { collection, sections, sources: counts, requested: limit })
}

// ---- миксы для вас ----

const MIX_MAX: usize = 5;
const MIX_MIN_TRACKS: usize = 4;
const MIX_LIMIT_DEFAULT: usize = 20;
// riff раздает 28 артистов по бакетам и берет 4 сида на микс
const MIX_ARTISTS_MAX: usize = 28;
const MIX_SEED_ARTISTS: usize = 40;
const MIX_BUCKET_SEEDS: usize = 6;
const MIX_SEEDS_PER_MIX: usize = 4;
const MIX_TRACKS_PER_ARTIST: usize = 2;
const MIX_SUBTITLE_ARTISTS: usize = 3;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MixRequest {
    #[serde(default)]
    seed_artists: Vec<WeightedId>,
    #[serde(default)]
    exclude: Vec<u64>,
    #[serde(default)]
    disliked_artists: Vec<u64>,
    // локальная дата вида 2026-12-12: миксы меняются раз в день и стабильны внутри дня
    #[serde(default)]
    day: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Debug, Serialize)]
pub struct Mix {
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub collection: Vec<Track>,
}

#[derive(Debug, Serialize)]
pub struct Mixes {
    pub mixes: Vec<Mix>,
    pub day: String,
}

fn hash_str(value: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in value.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

// раскладка riff: артисты сортируются по весу с дневным джиттером и раздаются по
// бакетам по кругу, поэтому каждый микс это срез всего вкуса, а не отдельная тема
fn plan_buckets(seeds: &[WeightedId], day_salt: u64) -> Vec<Vec<u64>> {
    let mut ranked: Vec<(f64, u64)> = seeds
        .iter()
        .map(|seed| (seed.w * (0.65 + rand01(seed.id, day_salt) * 0.7), seed.id))
        .collect();
    ranked.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    ranked.truncate(MIX_ARTISTS_MAX);
    if ranked.is_empty() {
        return Vec::new();
    }

    let count = if ranked.len() >= 4 {
        (ranked.len() / 2).min(MIX_MAX)
    } else {
        ranked.len()
    };

    let mut buckets: Vec<Vec<u64>> = vec![Vec::new(); count];
    for (rank, (_, artist)) in ranked.into_iter().enumerate() {
        buckets[rank % count].push(artist);
    }
    buckets
}

// взвешенная выборка без повторов: riff берет 4 сида из 6 кандидатов микса
fn pick_seeds(
    candidates: &[u64],
    weights: &HashMap<u64, f64>,
    take: usize,
    salt: u64,
) -> Vec<u64> {
    let mut pool: Vec<(u64, f64)> = candidates
        .iter()
        .take(MIX_BUCKET_SEEDS)
        .map(|id| (*id, weights.get(id).copied().unwrap_or(1.0)))
        .collect();
    let mut out: Vec<u64> = Vec::with_capacity(take);

    while out.len() < take && !pool.is_empty() {
        let total: f64 = pool.iter().map(|(_, weight)| *weight).sum();
        if total <= 0.0 {
            break;
        }
        let mut point = rand01(out.len() as u64, salt) * total;
        let mut index = pool.len() - 1;
        for (position, (_, weight)) in pool.iter().enumerate() {
            point -= *weight;
            if point <= 0.0 {
                index = position;
                break;
            }
        }
        out.push(pool.remove(index).0);
    }
    out
}

fn build_mix(
    artists: &[u64],
    pool: &HashMap<u64, Vec<Value>>,
    exclude: &HashSet<u64>,
    used_ids: &HashSet<u64>,
    used_keys: &HashSet<(u64, String)>,
    limit: usize,
    salt: u64,
) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for artist in artists {
        let Some(list) = pool.get(artist) else { continue };
        // порядок внутри артиста меняется раз в день, но стабилен в течение дня
        let mut ranked: Vec<(f64, &Value)> = list
            .iter()
            .map(|track| (jitter(track["id"].as_u64().unwrap_or(0), salt), track))
            .collect();
        ranked.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));

        let mut taken = 0;
        for (_, track) in ranked {
            if taken >= MIX_TRACKS_PER_ARTIST || out.len() >= limit {
                break;
            }
            let Some(id) = track["id"].as_u64() else { continue };
            if exclude.contains(&id) || used_ids.contains(&id) || !is_playable(track) {
                continue;
            }
            let artist_id = track["user"]["id"].as_u64().unwrap_or(0);
            let key = (
                artist_id,
                title_key(track["title"].as_str().unwrap_or("")),
            );
            if used_keys.contains(&key) {
                continue;
            }
            // версии одного трека внутри микса тоже схлопываем
            let duplicate = out.iter().any(|other| {
                other["user"]["id"].as_u64() == Some(artist_id)
                    && title_key(other["title"].as_str().unwrap_or("")) == key.1
            });
            if duplicate {
                continue;
            }
            out.push(track.clone());
            taken += 1;
        }
    }
    out
}

fn subtitle_of(tracks: &[Value], limit: usize) -> String {
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for track in tracks {
        let name = track["user"]["username"].as_str().unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let entry = counts.entry(name.to_string()).or_insert(0);
        if *entry == 0 {
            order.push(name.to_string());
        }
        *entry += 1;
    }
    let mut names: Vec<(String, usize)> = order
        .into_iter()
        .map(|name| {
            let count = counts.get(&name).copied().unwrap_or(0);
            (name, count)
        })
        .collect();
    names.sort_by(|a, b| b.1.cmp(&a.1));
    names
        .into_iter()
        .take(limit)
        .map(|(name, _)| name)
        .collect::<Vec<_>>()
        .join(", ")
}

#[tauri::command]
pub async fn get_mixes(request: MixRequest) -> Result<Mixes, String> {
    let mut req = request;
    let limit = req
        .limit
        .unwrap_or(MIX_LIMIT_DEFAULT as u32)
        .clamp(MIX_MIN_TRACKS as u32, REC_LIMIT_MAX as u32) as usize;
    req.seed_artists.truncate(MIX_SEED_ARTISTS);
    req.exclude.truncate(EXCLUDE_MAX);
    req.disliked_artists.truncate(DISLIKED_MAX);
    for seed in req.seed_artists.iter_mut() {
        seed.w = seed.w.clamp(0.05, 1.0);
    }

    let day = req.day.clone().unwrap_or_else(|| "1970-01-01".to_string());
    if req.seed_artists.is_empty() {
        return Ok(Mixes { mixes: Vec::new(), day });
    }
    let day_salt = hash_str(&day);

    let weights: HashMap<u64, f64> = req
        .seed_artists
        .iter()
        .map(|seed| (seed.id, seed.w))
        .collect();
    let buckets = plan_buckets(&req.seed_artists, day_salt);
    if buckets.is_empty() {
        return Ok(Mixes { mixes: Vec::new(), day });
    }

    let disliked: HashSet<u64> = req.disliked_artists.iter().copied().collect();
    let exclude: HashSet<u64> = req.exclude.iter().copied().collect();
    let mut used_ids: HashSet<u64> = HashSet::new();
    let mut used_keys: HashSet<(u64, String)> = HashSet::new();
    let mut mixes: Vec<Mix> = Vec::new();

    // все bucket независимы: топы артистов идут одним ограниченным потоком,
    // затем сборка миксов берёт готовые ответы из кэша
    let bucket_seeds: Vec<Vec<u64>> = buckets
        .iter()
        .map(|bucket| pick_seeds(bucket, &weights, MIX_SEEDS_PER_MIX, day_salt))
        .collect();
    let unique: HashSet<u64> = bucket_seeds.iter().flatten().copied().collect();
    let _ = stream::iter(unique)
        .map(|id| async move { artist_toptracks(id, ARTIST_TOP_LIMIT).await })
        .buffer_unordered(INFLIGHT)
        .collect::<Vec<_>>()
        .await;

    for seeds in bucket_seeds {
        let fetched: Vec<(u64, Option<Vec<Value>>)> = stream::iter(
            seeds
                .into_iter()
                .map(|id| async move { (id, artist_toptracks(id, ARTIST_TOP_LIMIT).await) }),
        )
        .buffered(INFLIGHT)
        .collect()
        .await;

        let mut pool: HashMap<u64, Vec<Value>> = HashMap::new();
        for (id, tracks) in fetched {
            if disliked.contains(&id) {
                continue;
            }
            let Some(tracks) = tracks else { continue };
            // в toptracks иногда прилетают чужие треки, оставляем только свои
            let kept: Vec<Value> = tracks
                .into_iter()
                .filter(|track| track["user"]["id"].as_u64() == Some(id))
                .collect();
            if !kept.is_empty() {
                pool.insert(id, kept);
            }
        }

        // порядок артистов внутри микса тоже меняется раз в день
        let mut artists: Vec<u64> = pool.keys().copied().collect();
        artists.sort_by(|a, b| {
            rand01(*a, day_salt)
                .partial_cmp(&rand01(*b, day_salt))
                .unwrap_or(std::cmp::Ordering::Equal)
        });

        let picked = build_mix(
            &artists,
            &pool,
            &exclude,
            &used_ids,
            &used_keys,
            limit,
            day_salt,
        );
        if picked.len() < MIX_MIN_TRACKS {
            continue;
        }
        let (collection, skipped) = parse_items::<Track>(Value::Array(picked.clone()));
        if skipped > 0 {
            log::warn!("[mixes] пропущено {skipped} треков без нужных полей");
        }
        if collection.len() < MIX_MIN_TRACKS {
            continue;
        }

        for track in &picked {
            used_ids.insert(track["id"].as_u64().unwrap_or(0));
            used_keys.insert((
                track["user"]["id"].as_u64().unwrap_or(0),
                title_key(track["title"].as_str().unwrap_or("")),
            ));
        }

        let number = mixes.len() + 1;
        mixes.push(Mix {
            id: format!("mix-{day}-{number}"),
            title: format!("Микс {number}"),
            subtitle: subtitle_of(&picked, MIX_SUBTITLE_ARTISTS),
            collection,
        });
        if mixes.len() >= MIX_MAX {
            break;
        }
    }

    Ok(Mixes { mixes, day })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn track(id: u64, artist: u64, duration: u64) -> Value {
        json!({
            "id": id,
            "title": format!("трек {id}"),
            "duration": duration,
            "permalink_url": format!("https://soundcloud.com/x/{id}"),
            "streamable": true,
            "policy": "ALLOW",
            "playback_count": 1000,
            "user": { "id": artist, "username": format!("a{artist}") },
        })
    }

    fn request() -> RecRequest {
        RecRequest {
            intent: "wave".into(),
            limit: Some(10),
            discovery: None,
            style: None,
            seed_artists: vec![WeightedId { id: 1, w: 1.0 }],
            seed_tracks: vec![],
            genres: vec![WeightedName { name: "phonk".into(), w: 1.0 }],
            exclude: vec![],
            disliked_artists: vec![],
            heard_artists: vec![],
            neg_rate: None,
            salt: 0,
        }
    }

    fn ctx_of() -> Ctx {
        Ctx {
            seed_artists: [1u64].into_iter().collect(),
            related: HashMap::new(),
            genres: vec![("phonk".into(), 1.0)],
            heard: HashSet::new(),
            discovery: Discovery::Balanced,
            neg_rate: 0.0,
            year: current_year(),
            salt: 0,
        }
    }

    fn agg(id: u64, artist: u64, cooc: &[&str]) -> Agg {
        Agg {
            track: track(id, artist, 120_000),
            artist,
            id,
            source_score: 6.0,
            cooc: cooc.iter().map(|key| key.to_string()).collect(),
        }
    }

    #[test]
    fn rejects_short_long_blocked_and_streamless() {
        assert!(!is_playable(&track(1, 1, 10_000)));
        assert!(!is_playable(&track(1, 1, 2_000_000)));
        assert!(!is_playable(&json!({ "id": 1, "title": "x", "duration": 120_000, "user": { "id": 2 }, "policy": "BLOCK" })));
        assert!(!is_playable(&json!({ "id": 1, "title": "x", "duration": 120_000, "user": { "id": 2 }, "streamable": false })));
        assert!(is_playable(&track(1, 1, 120_000)));
    }

    #[test]
    fn cooc_beats_single_source() {
        let ctx = ctx_of();
        let twice = agg(10, 99, &["t1", "t2"]);
        let once = agg(11, 99, &["t1"]);
        assert!(score(&twice.track, &twice, &ctx) > score(&once.track, &once, &ctx));
    }

    #[test]
    fn seed_artist_beats_stranger() {
        let ctx = ctx_of();
        let own = agg(10, 1, &[]);
        let stranger = agg(11, 99, &[]);
        assert!(score(&own.track, &own, &ctx) > score(&stranger.track, &stranger, &ctx));
    }

    #[test]
    fn bucket_priority_prefers_cooc_then_seed_then_hop() {
        let mut ctx = ctx_of();
        ctx.related.insert(7, Hop::One);
        assert_eq!(bucket_of(&agg(1, 99, &["t1", "t2"]), &ctx), Bucket::Wave);
        assert_eq!(bucket_of(&agg(2, 1, &[]), &ctx), Bucket::SameArtist);
        assert_eq!(bucket_of(&agg(3, 7, &[]), &ctx), Bucket::Adjacent);
        assert_eq!(bucket_of(&agg(4, 55, &[]), &ctx), Bucket::Fresh);
    }

    #[test]
    fn discovery_shares_sum_to_one() {
        for discovery in [Discovery::Familiar, Discovery::Balanced, Discovery::Fresh] {
            let total: f64 = discovery.shares().iter().map(|(_, share)| share).sum();
            assert!((total - 1.0).abs() < 1e-9, "{discovery:?} {total}");
        }
    }

    #[test]
    fn title_key_strips_versions_and_features() {
        assert_eq!(title_key("Track (Slowed + Reverb)"), title_key("Track"));
        assert_eq!(title_key("Track [Remix]"), title_key("Track"));
        assert_eq!(title_key("Track (feat. Someone)"), title_key("Track"));
        assert_ne!(title_key("Track A"), title_key("Track B"));
    }

    #[test]
    fn wave_without_seeds_has_no_sources() {
        let mut req = request();
        req.seed_artists.clear();
        req.seed_tracks.clear();
        assert!(plan_sources(&req).is_empty());
    }

    #[test]
    fn popular_cold_start_uses_genre_vocabulary() {
        let mut req = request();
        req.intent = "popular".into();
        req.seed_artists.clear();
        req.seed_tracks.clear();
        let sources = plan_sources(&req);
        assert!(!sources.is_empty());
        assert!(sources.iter().all(|source| source.kind() == "genre_search"));
    }

    #[test]
    fn popular_with_seeds_uses_taste_graph() {
        let mut req = request();
        req.intent = "popular".into();
        let sources = plan_sources(&req);
        assert!(sources.iter().any(|source| source.kind() == "artist_graph"));
        assert!(!sources.iter().any(|source| source.kind() == "genre_search"));
    }

    #[test]
    fn allocate_respects_artist_cap() {
        let mut ranked: HashMap<Bucket, Vec<Candidate>> = HashMap::new();
        let list: Vec<Candidate> = (1..=6)
            .map(|id| Candidate {
                track: track(id, 1, 120_000),
                artist: 1,
                id,
                score: 10.0 - id as f64,
                bucket: Bucket::SameArtist,
            })
            .collect();
        ranked.insert(Bucket::SameArtist, list);
        let out = allocate(ranked, 5, Discovery::Balanced);
        let same_artist = out.iter().filter(|c| c.artist == 1).count();
        assert!(same_artist <= PER_ARTIST_MAX);
    }

    #[test]
    fn collection_keeps_only_tracks_with_artist() {
        let data = json!({ "collection": [ track(7, 3, 120_000), { "id": 9 } ] });
        assert_eq!(collection_of(&data).len(), 1);
    }

    #[test]
    fn buckets_follow_riff_layout() {
        let seeds: Vec<WeightedId> = (1..=12).map(|id| WeightedId { id, w: 1.0 }).collect();
        let buckets = plan_buckets(&seeds, 7);
        assert_eq!(buckets.len(), MIX_MAX);
        let total: usize = buckets.iter().map(|bucket| bucket.len()).sum();
        assert_eq!(total, 12);
        // каждый артист попадает ровно в один бакет
        let mut seen: HashSet<u64> = HashSet::new();
        for bucket in &buckets {
            for artist in bucket {
                assert!(seen.insert(*artist));
            }
        }
    }

    #[test]
    fn buckets_count_scales_with_taste() {
        let four: Vec<WeightedId> = (1..=4).map(|id| WeightedId { id, w: 1.0 }).collect();
        assert_eq!(plan_buckets(&four, 7).len(), 2);

        let one = vec![WeightedId { id: 1, w: 1.0 }];
        assert_eq!(plan_buckets(&one, 7).len(), 1);
        assert!(plan_buckets(&[], 7).is_empty());
    }

    #[test]
    fn pick_seeds_takes_without_repeats() {
        let candidates: Vec<u64> = (1..=6).collect();
        let weights: HashMap<u64, f64> = candidates.iter().map(|id| (*id, 1.0)).collect();
        let picked = pick_seeds(&candidates, &weights, 4, 11);
        assert_eq!(picked.len(), 4);
        let unique: HashSet<u64> = picked.iter().copied().collect();
        assert_eq!(unique.len(), 4);
    }

    #[test]
    fn subtitle_lists_frequent_artists() {
        let tracks = vec![
            json!({ "user": { "username": "a" } }),
            json!({ "user": { "username": "b" } }),
            json!({ "user": { "username": "a" } }),
            json!({ "user": { "username": "c" } }),
        ];
        assert_eq!(subtitle_of(&tracks, 2), "a, b");
    }

    #[test]
    fn build_mix_caps_per_artist_and_skips_excluded() {
        let mut pool: HashMap<u64, Vec<Value>> = HashMap::new();
        pool.insert(
            1,
            (1..=5).map(|id| track(id, 1, 120_000)).collect(),
        );
        let mut exclude: HashSet<u64> = HashSet::new();
        exclude.insert(1);
        let picked = build_mix(
            &[1],
            &pool,
            &exclude,
            &HashSet::new(),
            &HashSet::new(),
            16,
            0,
        );
        assert!(picked.len() <= MIX_TRACKS_PER_ARTIST);
        assert!(!picked.iter().any(|track| track["id"] == json!(1)));
    }

    #[test]
    fn rec_section_uses_frontend_field_name() {
        let section = RecSection {
            id: Bucket::SameVibe,
            track_ids: vec![7, 9],
        };
        assert_eq!(
            serde_json::to_value(section).unwrap(),
            json!({ "id": "same_vibe", "trackIds": [7, 9] })
        );
    }
}
