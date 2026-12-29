// прямые аудио-потоки youtube music. visionos, ios_producer и android_vr отдают
// подписанные url без расшифровки. tv и embedded отдают signatureCipher: им нужен
// signatureTimestamp в запросе и solver из deobf, который считает подпись и n.
// если не вышло ни то ни другое, кэш уходит в yt-dlp.
//
// порядок и выбор формата как в sonora: клиенты пробуются по одному, url отдается
// без пробы, живой ли он (первый ranged-запрос делает загрузчик, и по 403
// перевыпускает url), из streamingData читается только adaptiveFormats, aac
// приоритетнее, потолок битрейта зависит от качества

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;

use crate::api::core::quality::AudioQuality;
use crate::api::core::stream::{StreamError, StreamFail, StreamInfo};
use super::client::{post_player, PlayerClient};

const URL_TTL: Duration = Duration::from_secs(60 * 60);
// уровень, от которого ютуб мерит loudnessDb
const REFERENCE_LUFS: f32 = -14.0;
// клиент, который трижды не дал поток, уходит в кулдаун: youtube ломает их по одному
const CLIENT_FAILS: u8 = 3;
const CLIENT_COOLDOWN: Duration = Duration::from_secs(300);
// свежая неудача: ждущие параллельные вызовы получают ее без нового запроса
const FAILED_TTL: Duration = Duration::from_secs(5);
const INFLIGHT_MAX: usize = 200;

static LAST_GOOD: OnceLock<Mutex<Option<PlayerClient>>> = OnceLock::new();

#[derive(Default)]
struct ClientState {
    fails: u8,
    until: Option<Instant>,
}

static PROFILE_STATE: OnceLock<Mutex<HashMap<PlayerClient, ClientState>>> = OnceLock::new();
// один резолв на пару видео+качество: кэш, чанковый поток и префетч иначе шлют
// три player-запроса за одну секунду
static INFLIGHT: OnceLock<Mutex<HashMap<(String, String), Arc<AsyncMutex<()>>>>> = OnceLock::new();
static FAILED_AT: OnceLock<Mutex<HashMap<(String, String), Instant>>> = OnceLock::new();

fn profile_state() -> &'static Mutex<HashMap<PlayerClient, ClientState>> {
    PROFILE_STATE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn last_good() -> Option<PlayerClient> {
    LAST_GOOD
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|guard| *guard)
}

// порядок начинается с последнего рабочего клиента
fn order() -> Vec<PlayerClient> {
    let authed = super::auth::cookie_header().is_some();
    let mut clients = super::client::clients(authed);
    if let Some(last) = last_good() {
        if let Some(index) = clients.iter().position(|client| *client == last) {
            clients.remove(index);
            clients.insert(0, last);
        }
    }
    clients
}

fn cooling(client: PlayerClient) -> bool {
    let Ok(mut guard) = profile_state().lock() else {
        return false;
    };
    let Some(state) = guard.get_mut(&client) else {
        return false;
    };
    match state.until {
        Some(until) if until > Instant::now() => true,
        Some(_) => {
            // окно истекло: клиент снова в игре
            state.until = None;
            false
        }
        None => false,
    }
}

fn note_success(client: PlayerClient) {
    if let Ok(mut guard) = LAST_GOOD.get_or_init(|| Mutex::new(None)).lock() {
        *guard = Some(client);
    }
    if let Ok(mut state) = profile_state().lock() {
        state.remove(&client);
    }
}

fn note_failure(client: PlayerClient) {
    let Ok(mut state) = profile_state().lock() else {
        return;
    };
    let entry = state.entry(client).or_default();
    // истекшее окно не должно блокировать новый кулдаун
    if entry.until.is_some_and(|until| until <= Instant::now()) {
        entry.until = None;
    }
    entry.fails = entry.fails.saturating_add(1);
    if entry.fails >= CLIENT_FAILS && entry.until.is_none() {
        entry.fails = 0;
        entry.until = Some(Instant::now() + CLIENT_COOLDOWN);
        log::warn!(
            "[ytmusic] {} в кулдауне {} с: player не дает поток",
            client.name(),
            CLIENT_COOLDOWN.as_secs()
        );
    }
}

fn inflight() -> &'static Mutex<HashMap<(String, String), Arc<AsyncMutex<()>>>> {
    INFLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_for(key: &(String, String)) -> Arc<AsyncMutex<()>> {
    let Ok(mut guard) = inflight().lock() else {
        return Arc::new(AsyncMutex::new(()));
    };
    if guard.len() > INFLIGHT_MAX {
        // живые записи держат вторую ссылку, мертвые можно выбросить
        guard.retain(|_, lock| Arc::strong_count(lock) > 1);
    }
    guard
        .entry(key.clone())
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone()
}

fn failed_at() -> &'static Mutex<HashMap<(String, String), Instant>> {
    FAILED_AT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn failed_recently(key: &(String, String)) -> Option<Instant> {
    let mut guard = failed_at().lock().ok()?;
    let at = *guard.get(key)?;
    if at.elapsed() > FAILED_TTL {
        guard.remove(key);
        return None;
    }
    Some(at)
}

fn note_failed(key: &(String, String)) {
    if let Ok(mut guard) = failed_at().lock() {
        guard.insert(key.clone(), Instant::now());
    }
}

fn clear_failed(key: &(String, String)) {
    if let Ok(mut guard) = failed_at().lock() {
        guard.remove(key);
    }
}

struct CachedUrl {
    info: StreamInfo,
    at: Instant,
}

static URLS: OnceLock<Mutex<HashMap<(String, String), CachedUrl>>> = OnceLock::new();

fn urls() -> &'static Mutex<HashMap<(String, String), CachedUrl>> {
    URLS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached_url(video_id: &str, quality: AudioQuality) -> Option<StreamInfo> {
    let key = (video_id.to_string(), format!("{quality:?}"));
    let mut guard = urls().lock().ok()?;
    let cached = guard.get(&key)?;
    // подписанный url живет меньше часа: протухший не отдаем, иначе плеер
    // получит 403 и будет ждать восстановления
    if cached.at.elapsed() > URL_TTL
        || !crate::api::core::stream::url_alive(&cached.info, crate::api::core::stream::now_ms())
    {
        guard.remove(&key);
        return None;
    }
    Some(cached.info.clone())
}

fn store_url(video_id: &str, quality: AudioQuality, info: &StreamInfo) {
    let Ok(mut guard) = urls().lock() else {
        return;
    };
    guard.retain(|_, cached| cached.at.elapsed() <= URL_TTL);
    guard.insert(
        (video_id.to_string(), format!("{quality:?}")),
        CachedUrl {
            info: info.clone(),
            at: Instant::now(),
        },
    );
}

pub fn invalidate(video_id: &str, quality: AudioQuality) {
    if let Ok(mut guard) = urls().lock() {
        guard.remove(&(video_id.to_string(), format!("{quality:?}")));
    }
    // url отказал: плеер мог смениться, следующий резолв возьмет свежий solver
    super::deobf::invalidate();
}

// сменилась сессия youtube: старые url, отказы клиентов и кулдауны к ней
// не относятся, иначе вход не меняет ничего до истечения окон
pub fn reset_state() {
    if let Ok(mut guard) = urls().lock() {
        guard.clear();
    }
    if let Ok(mut guard) = failed_at().lock() {
        guard.clear();
    }
    if let Ok(mut guard) = profile_state().lock() {
        guard.clear();
    }
    if let Ok(mut guard) = LAST_GOOD.get_or_init(|| Mutex::new(None)).lock() {
        *guard = None;
    }
}

struct Format {
    itag: u32,
    mime: String,
    bitrate: u32,
    content_length: Option<u64>,
    url: Option<String>,
    // зашифрованный url: адрес, s и sp. раскрывается solver'ом в resolve_with_client
    cipher: Option<String>,
    // громкость, которую назвал сам ютуб: усиление без замера файла
    loudness_db: Option<f32>,
}

fn is_m4a(format: &Format) -> bool {
    format.mime.contains("mp4")
}

fn formats(value: &Value) -> Vec<Format> {
    let mut out = Vec::new();
    let Some(items) = value
        .get("streamingData")
        .and_then(|data| data.get("adaptiveFormats"))
        .and_then(|value| value.as_array())
    else {
        return out;
    };
    for item in items {
        let Some(mime) = item.get("mimeType").and_then(|value| value.as_str()) else {
            continue;
        };
        if !mime.starts_with("audio/") {
            continue;
        }
        out.push(Format {
            itag: item.get("itag").and_then(|value| value.as_u64()).unwrap_or(0) as u32,
            mime: mime.to_string(),
            bitrate: item.get("bitrate").and_then(|value| value.as_u64()).unwrap_or(0) as u32,
            content_length: item
                .get("contentLength")
                .and_then(|value| value.as_str())
                .and_then(|value| value.parse::<u64>().ok())
                .or_else(|| item.get("contentLength").and_then(|value| value.as_u64())),
            loudness_db: item
                .get("loudnessDb")
                .and_then(|value| value.as_f64())
                .map(|db| db as f32),
            url: item
                .get("url")
                .and_then(|value| value.as_str())
                .map(String::from),
            cipher: item
                .get("signatureCipher")
                .or_else(|| item.get("cipher"))
                .and_then(|value| value.as_str())
                .map(String::from),
        });
    }
    out
}

// потолок битрейта по качеству, как в sonora: high это лучший aac, который есть
// у аккаунта, medium и low ограничены сверху
fn ceiling(quality: AudioQuality) -> Option<u32> {
    match quality {
        AudioQuality::Best | AudioQuality::High => None,
        AudioQuality::Medium => Some(160_000),
        AudioQuality::Low => Some(64_000),
    }
}

// выбор формата как в sonora: только aac, потом самый высокий битрейт не выше
// потолка; если в потолок не влезло ничего, берем самый низкий из тех, что выше
fn choose<'a>(formats: &'a [Format], quality: AudioQuality, pin: Option<u32>) -> Option<&'a Format> {
    // webm/opus из youtube не разбирается symphonia, поэтому играем только m4a.
    // если m4a нет, пусть трек уходит в yt-dlp, а не падает на декодере
    let aac: Vec<&Format> = formats
        .iter()
        .filter(|format| format.url.is_some() && is_m4a(format))
        .collect();
    if aac.is_empty() {
        return None;
    }
    // продление url просит ровно тот же формат: другой itag это другой файл
    if let Some(pin) = pin {
        if let Some(found) = aac.iter().copied().find(|format| format.itag == pin) {
            return Some(found);
        }
    }
    let Some(ceiling) = ceiling(quality) else {
        return aac.into_iter().max_by_key(|format| format.bitrate);
    };
    let within: Vec<&Format> = aac
        .iter()
        .copied()
        .filter(|format| format.bitrate <= ceiling)
        .collect();
    if let Some(best) = within.into_iter().max_by_key(|format| format.bitrate) {
        return Some(best);
    }
    aac.into_iter().min_by_key(|format| format.bitrate)
}

// сколько рекламы ютуб вставил перед потоком: только явные поля в миллисекундах,
// иначе секунды и миллисекунды складываются дважды
fn ad_wait(value: &Value) -> Option<Duration> {
    let mut total = 0u64;
    for key in ["adPlacements", "adSlots"] {
        let Some(items) = value.get(key) else {
            continue;
        };
        total += durations(items);
    }
    (total > 0).then(|| Duration::from_millis(total))
}

fn durations(value: &Value) -> u64 {
    match value {
        Value::Object(map) => map
            .iter()
            .map(|(key, item)| {
                let lower = key.to_ascii_lowercase();
                match item {
                    Value::Number(number) if lower == "durationms" || lower == "durationmillis" => {
                        number.as_u64().unwrap_or(0)
                    }
                    _ => durations(item),
                }
            })
            .sum(),
        Value::Array(items) => items.iter().map(durations).sum(),
        _ => 0,
    }
}

fn preset(mime: &str, bitrate_kbps: u32) -> String {
    let codec = if mime.contains("mp4") {
        "aac"
    } else if mime.contains("webm") {
        "opus"
    } else {
        "mp3"
    };
    format!("{codec}_{bitrate_kbps}k")
}

pub async fn resolve_stream(
    video_id: &str,
    quality: AudioQuality,
) -> Result<StreamInfo, StreamError> {
    resolve_stream_with(video_id, quality, None).await
}

// продление url: просим тот же формат и начинаем с другого клиента, иначе
// получим ту же ссылку, которую хост только что отверг
pub async fn resolve_stream_pinned(
    video_id: &str,
    quality: AudioQuality,
    itag: Option<u32>,
) -> Result<StreamInfo, StreamError> {
    resolve_stream_with(video_id, quality, itag).await
}

async fn resolve_stream_with(
    video_id: &str,
    quality: AudioQuality,
    pin: Option<u32>,
) -> Result<StreamInfo, StreamError> {
    let started = Instant::now();
    // продление не смотрит в кэш: оттуда вернулась бы та же отвергнутая ссылка
    if pin.is_none() {
        if let Some(info) = cached_url(video_id, quality) {
            log::debug!("[ytmusic] {video_id}: url из кэша за {:?}", started.elapsed());
            return Ok(info);
        }
    }
    // один резолв на пару видео+качество: остальные вызовы ждут и берут кэш
    let key = (video_id.to_string(), format!("{quality:?}"));
    let lock = lock_for(&key);
    let _guard = lock.lock().await;

    if pin.is_none() {
        if let Some(info) = cached_url(video_id, quality) {
            log::debug!(
                "[ytmusic] {video_id}: url из кэша после ожидания за {:?}",
                started.elapsed()
            );
            return Ok(info);
        }
        if let Some(at) = failed_recently(&key) {
            log::debug!("[ytmusic] {video_id}: неудача {:?} назад, не повторяю", at.elapsed());
            return Err(StreamError::other("innertube только что не дал поток"));
        }
    }

    let result = resolve_uncached(video_id, quality, started, pin).await;
    match &result {
        Ok(_) => clear_failed(&key),
        Err(_) => note_failed(&key),
    }
    result
}

// через сколько молчащий клиент получает напарника: первый обычно отвечает за
// 200-400 мс, и ждать его минутами нельзя
const HEDGE_STEP: Duration = Duration::from_millis(250);
// tv и embedded держат поток под рекламой: дольше этого рекламу не ждем, клиент
// считается неподходящим и уступает следующему
const AD_LIMIT: Duration = Duration::from_secs(8);

async fn resolve_uncached(
    video_id: &str,
    quality: AudioQuality,
    started: Instant,
    pin: Option<u32>,
) -> Result<StreamInfo, StreamError> {
    // клиенты отдают прямые url без расшифровки и без po token
    let mut candidates: Vec<PlayerClient> = order()
        .into_iter()
        .filter(|client| !cooling(*client))
        .collect();
    // если все в кулдауне, все равно пробуем: иначе трек не сыграет до истечения окна
    if candidates.is_empty() {
        candidates = order();
    }
    // продление: клиент, чей url только что отвергли, идет последним
    if pin.is_some() {
        if let Some(last) = last_good() {
            if let Some(index) = candidates.iter().position(|client| *client == last) {
                candidates.remove(index);
                candidates.push(last);
            }
        }
    }
    if candidates.is_empty() {
        return Err(StreamError::other("нет клиентов player"));
    }

    // хедж: первый клиент уходит сразу, остальные по одному через HEDGE_STEP, и
    // берется тот, кто ответил первым. худший путь это не три запроса подряд
    let mut set: tokio::task::JoinSet<(PlayerClient, Result<StreamInfo, StreamError>)> =
        tokio::task::JoinSet::new();
    let mut next = 0usize;
    let mut errors: Vec<String> = Vec::new();
    launch(&mut set, &candidates, &mut next, video_id, quality, pin);

    loop {
        let step = tokio::time::sleep(HEDGE_STEP);
        tokio::select! {
            joined = set.join_next() => match joined {
                Some(Ok((client, Ok(info)))) => {
                    note_success(client);
                    set.abort_all();
                    // быстрый клиент ответил: youtube в ходу, греем solver в фоне
                    if !client.ciphered() {
                        super::deobf::warm_in_background();
                    }
                    log::debug!(
                        "[ytmusic] {video_id}: {} дал url за {:?}, itag {:?}, {:?} lufs",
                        client.name(),
                        started.elapsed(),
                        info.itag,
                        info.loudness_lufs
                    );
                    return Ok(info);
                }
                Some(Ok((client, Err(err)))) => {
                    // капча-заглушка одинаково режет всех: перебор бесполезен
                    if matches!(err.fail, crate::api::core::stream::StreamFail::Blocked) {
                        set.abort_all();
                        log::warn!("[ytmusic] {video_id}: сеть заблокирована, клиенты не помогут");
                        return Err(err);
                    }
                    note_failure(client);
                    log::info!("[ytmusic] {} не дал поток: {}", client.name(), err.message);
                    errors.push(format!("{}: {}", client.name(), err.message));
                    // клиент отказал быстро: следующий идет сразу, без таймера
                    launch(&mut set, &candidates, &mut next, video_id, quality, pin);
                }
                Some(Err(err)) => log::warn!("[ytmusic] клиент упал: {err}"),
                None => {
                    if next < candidates.len() {
                        launch(&mut set, &candidates, &mut next, video_id, quality, pin);
                        continue;
                    }
                    break;
                }
            },
            _ = step, if next < candidates.len() => {
                launch(&mut set, &candidates, &mut next, video_id, quality, pin);
            }
        }
    }

    if errors.is_empty() {
        return Err(StreamError::other("нет клиентов player"));
    }
    // все клиенты отказали: visitor мог протухнуть, в следующий раз берем новый
    super::client::invalidate_visitor();
    Err(StreamError::other(errors.join("; ")))
}

// ошибка запроса к player: капча-заглушка это отдельный вид, остальные это сеть
fn player_error(err: crate::api::core::error::ApiError) -> StreamError {
    match err {
        crate::api::core::error::ApiError::Blocked => {
            StreamError::new(StreamFail::Blocked, "youtube требует капчу: сеть заблокирована")
        }
        other => StreamError::other(format!("youtube: {other}")),
    }
}

fn launch(
    set: &mut tokio::task::JoinSet<(PlayerClient, Result<StreamInfo, StreamError>)>,
    candidates: &[PlayerClient],
    next: &mut usize,
    video_id: &str,
    quality: AudioQuality,
    pin: Option<u32>,
) {
    let Some(client) = candidates.get(*next).copied() else {
        return;
    };
    *next += 1;
    let id = video_id.to_string();
    set.spawn(async move { (client, resolve_with_client(&id, quality, client, pin).await) });
}

async fn resolve_with_client(
    video_id: &str,
    quality: AudioQuality,
    client: PlayerClient,
    pin: Option<u32>,
) -> Result<StreamInfo, StreamError> {
    // tv и embedded отвечают только signatureCipher, и им нужен signatureTimestamp
    // в запросе: без него ютуб не отдает шифрованные форматы
    let solver = match client.ciphered() {
        true => Some(
            super::deobf::solver()
                .await
                .map_err(|err| StreamError::other(err))?,
        ),
        false => None,
    };
    let sts = solver.as_ref().map(|solver| solver.sts());
    // embedded отдает поток охотнее, если принести флаги и visitor со страницы
    // встраивания этого трека
    let page = match client {
        PlayerClient::TvEmbedded => super::client::embed_page(video_id).await,
        _ => None,
    };
    let page_visitor = page.as_ref().and_then(|page| page.visitor.as_deref());
    let host_flags = page.as_ref().and_then(|page| page.flags.as_deref());
    let mut value = post_player(video_id, client, page_visitor, sts, host_flags)
        .await
        .map_err(player_error)?;

    // youtube иногда просит войти и сам выдает visitor, с которым тот же запрос проходит
    if value
        .pointer("/playabilityStatus/status")
        .and_then(|value| value.as_str())
        == Some("LOGIN_REQUIRED")
    {
        if let Some(issued) = value
            .pointer("/responseContext/visitorData")
            .and_then(|value| value.as_str())
            .map(str::to_string)
        {
            log::debug!(
                "[ytmusic] {} просит вход, повторяю с выданным visitor",
                client.name()
            );
            value = post_player(video_id, client, Some(&issued), sts, host_flags)
                .await
                .map_err(player_error)?;
        }
    }

    let status = value
        .get("playabilityStatus")
        .and_then(|value| value.get("status"))
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let reason = value
        .get("playabilityStatus")
        .and_then(|value| value.get("reason"))
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let has_streams = value.get("streamingData").is_some();

    if status != "OK" && !has_streams {
        let reason_lower = reason.to_lowercase();
        if reason_lower.contains("country") {
            return Err(StreamError::geo(reason));
        }
        if status == "LOGIN_REQUIRED"
            || reason_lower.contains("bot")
            || reason_lower.contains("sign in")
        {
            return Err(StreamError::other(format!(
                "youtube просит подтвердить вход: {reason}"
            )));
        }
        return Err(StreamError::other(if reason.is_empty() {
            format!("youtube: {status}")
        } else {
            reason.to_string()
        }));
    }

    let mut formats = formats(&value);
    if formats.is_empty() {
        return Err(StreamError::no_formats("youtube не отдал форматы"));
    }
    // шифрованные форматы раскрывает solver: он же посчитал signatureTimestamp
    if formats
        .iter()
        .any(|format| format.url.is_none() && format.cipher.is_some())
    {
        let Some(solver) = solver.as_ref() else {
            return Err(StreamError::encrypted(
                "youtube отдал только зашифрованные url: нужен solver",
            ));
        };
        for format in formats.iter_mut().filter(|format| format.url.is_none()) {
            let Some(cipher) = format.cipher.clone() else {
                continue;
            };
            match super::deobf::decipher(&cipher, solver).await {
                Ok(url) => format.url = Some(url),
                Err(err) => log::debug!("[ytmusic] {}: шифр не раскрылся: {err}", client.name()),
            }
        }
    }
    if formats.iter().all(|format| format.url.is_none()) {
        return Err(StreamError::encrypted(
            "youtube отдал только зашифрованные url: нужен yt-dlp",
        ));
    }

    // tv и embedded держат поток под рекламой: пока она не отыграла, первые байты
    // не придут. короткую ждем как ждет плеер, длинную не ждем вовсе
    if client.ciphered() {
        if let Some(wait) = ad_wait(&value) {
            if wait > AD_LIMIT {
                return Err(StreamError::other(format!(
                    "клиент {} держит поток под рекламой {} с",
                    client.name(),
                    wait.as_secs()
                )));
            }
            log::debug!("[ytmusic] {} ждет рекламу {wait:?}", client.name());
            tokio::time::sleep(wait).await;
        }
    }

    let Some(format) = choose(&formats, quality, pin) else {
        return Err(StreamError::no_formats("нет подходящего m4a формата"));
    };
    let Some(url) = format.url.clone() else {
        return Err(StreamError::other("youtube не отдал url формата"));
    };
    // пробу url здесь не делаем: она стоит лишний круг до хоста на каждый трек,
    // а живой ли поток, видно по первому ranged-запросу загрузчика, который по
    // отказу перевыпускает url
    let bitrate_kbps = format.bitrate / 1000;
    let expires_at_ms = crate::api::core::stream::url_expiry_ms(&url);
    // ютуб мерит громкость от -14 LUFS, как и наш таргет: переводим сразу,
    // чтобы усиление стояло до первого сэмпла и замер файла не понадобился
    let loudness_lufs = format.loudness_db.map(|db| REFERENCE_LUFS + db);
    let info = StreamInfo {
        url,
        genre: None,
        playback_count: None,
        preset: preset(&format.mime, bitrate_kbps),
        protocol: "progressive".into(),
        bitrate: Some(bitrate_kbps),
        content_length: format.content_length,
        quality,
        preview: false,
        expires_at_ms,
        itag: Some(format.itag).filter(|itag| *itag > 0),
        loudness_lufs,
    };
    store_url(video_id, quality, &info);
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample() -> Value {
        json!({
            "playabilityStatus": { "status": "OK" },
            "streamingData": { "adaptiveFormats": [
                { "itag": 251, "mimeType": "audio/webm; codecs=\"opus\"", "bitrate": 160000, "url": "https://a/160" },
                { "itag": 140, "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"", "bitrate": 128000, "url": "https://a/128" },
                { "itag": 249, "mimeType": "audio/webm; codecs=\"opus\"", "bitrate": 70000, "url": "https://a/70" }
            ] }
        })
    }

    // премиум отдает еще и 256k aac (141): best и high берут его, medium нет
    fn with_premium() -> Value {
        json!({
            "playabilityStatus": { "status": "OK" },
            "streamingData": { "adaptiveFormats": [
                { "itag": 141, "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"", "bitrate": 256000, "url": "https://a/256" },
                { "itag": 140, "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"", "bitrate": 128000, "url": "https://a/128" },
                { "itag": 251, "mimeType": "audio/webm; codecs=\"opus\"", "bitrate": 160000, "url": "https://a/160" }
            ] }
        })
    }

    #[test]
    fn best_prefers_m4a() {
        let formats = formats(&sample());
        let picked = choose(&formats, AudioQuality::Best, None).unwrap();
        assert_eq!(picked.url.as_deref(), Some("https://a/128"));
    }

    #[test]
    fn best_and_high_take_256k_when_the_account_has_it() {
        let formats = formats(&with_premium());
        assert_eq!(
            choose(&formats, AudioQuality::Best, None).unwrap().url.as_deref(),
            Some("https://a/256")
        );
        // high это лучший aac, который есть у аккаунта
        assert_eq!(
            choose(&formats, AudioQuality::High, None).unwrap().url.as_deref(),
            Some("https://a/256")
        );
    }

    #[test]
    fn medium_is_capped_and_low_falls_back_to_the_lowest() {
        let formats = formats(&with_premium());
        // потолок 160: 256 не влезает, 128 влезает
        assert_eq!(
            choose(&formats, AudioQuality::Medium, None).unwrap().url.as_deref(),
            Some("https://a/128")
        );
        // в потолок 64 не влезает ничего: берем самый низкий из тех, что выше
        assert_eq!(
            choose(&formats, AudioQuality::Low, None).unwrap().url.as_deref(),
            Some("https://a/128")
        );
    }

    #[test]
    fn encrypted_only_is_reported() {
        let value = json!({
            "playabilityStatus": { "status": "OK" },
            "streamingData": { "adaptiveFormats": [
                { "mimeType": "audio/mp4", "bitrate": 128000, "signatureCipher": "s=..." }
            ] }
        });
        let formats = formats(&value);
        assert!(formats.iter().all(|format| format.url.is_none()));
    }

    #[test]
    fn webm_only_is_not_playable() {
        let value = json!({
            "playabilityStatus": { "status": "OK" },
            "streamingData": { "adaptiveFormats": [
                { "mimeType": "audio/webm; codecs=\"opus\"", "bitrate": 148000, "url": "https://a/148" }
            ] }
        });
        let formats = formats(&value);
        assert!(choose(&formats, AudioQuality::Best, None).is_none());
    }
}
