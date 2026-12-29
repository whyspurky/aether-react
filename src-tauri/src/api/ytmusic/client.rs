// innertube клиент youtube music: контекст web-remix и post-запросы.
// контекст (версия клиента, visitor data) берется со страницы music.youtube.com,
// чтобы версия не протухала вместе с зашитой константой

use std::sync::{OnceLock, RwLock};

use serde_json::{json, Value};

use crate::api::core::error::ApiError;
use crate::api::core::http::http;
use crate::api::core::http::truncate;
use crate::api::core::net::Policy;
use super::auth;

pub const MUSIC_ORIGIN: &str = "https://music.youtube.com";
pub const YOUTUBE_ORIGIN: &str = "https://www.youtube.com";
const WEB_CLIENT_NAME: &str = "67";
const FALLBACK_VERSION: &str = "1.20241201.01.00";
const WEB_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

#[derive(Clone, Debug)]
pub struct WebContext {
    pub version: String,
    pub visitor: Option<String>,
}

static WEB: OnceLock<RwLock<Option<WebContext>>> = OnceLock::new();
static WEB_FAIL: OnceLock<RwLock<Option<std::time::Instant>>> = OnceLock::new();
static WEB_FETCH: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
const WEB_FAIL_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(15);
static VISITOR: OnceLock<RwLock<Option<(String, std::time::Instant)>>> = OnceLock::new();
static VISITOR_FAIL: OnceLock<RwLock<Option<std::time::Instant>>> = OnceLock::new();
static VISITOR_FETCH: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

// visitor привязан к ip и протухает: старый дает login_required на живом треке
const VISITOR_TTL: std::time::Duration = std::time::Duration::from_secs(5 * 60 * 60);
// провайдер может резать sw.js_data: тогда отказ помним минуту, иначе каждый
// resolve платил бы свой таймаут
const VISITOR_FAIL_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(60);

fn cached_visitor() -> Option<String> {
    let guard = VISITOR.get_or_init(|| RwLock::new(None)).read().ok()?;
    let (visitor, at) = guard.as_ref()?;
    if at.elapsed() >= VISITOR_TTL {
        return None;
    }
    Some(visitor.clone())
}

fn store_visitor(visitor: &str) {
    if let Ok(mut guard) = VISITOR.get_or_init(|| RwLock::new(None)).write() {
        *guard = Some((visitor.to_string(), std::time::Instant::now()));
    }
    if let Ok(mut fail) = VISITOR_FAIL.get_or_init(|| RwLock::new(None)).write() {
        *fail = None;
    }
}

fn visitor_cooling() -> bool {
    VISITOR_FAIL
        .get_or_init(|| RwLock::new(None))
        .read()
        .ok()
        .and_then(|value| *value)
        .is_some_and(|at| at.elapsed() < VISITOR_FAIL_COOLDOWN)
}

fn note_visitor_failure() {
    if let Ok(mut guard) = VISITOR_FAIL.get_or_init(|| RwLock::new(None)).write() {
        *guard = Some(std::time::Instant::now());
    }
}

// player отказал всем клиентам: следующий запрос должен взять новый visitor
pub fn invalidate_visitor() {
    if let Ok(mut guard) = VISITOR.get_or_init(|| RwLock::new(None)).write() {
        *guard = None;
    }
}

// сменился маршрут: контекст и visitor привязаны к прежнему ip
pub fn reset_state() {
    invalidate_visitor();
    for slot in [&WEB_FAIL, &VISITOR_FAIL] {
        if let Ok(mut guard) = slot.get_or_init(|| RwLock::new(None)).write() {
            *guard = None;
        }
    }
    if let Ok(mut guard) = WEB.get_or_init(|| RwLock::new(None)).write() {
        *guard = None;
    }
}

// прогреваем visitor до первого трека: иначе первый player-запрос платит лишний
// круг за sw.js_data, а он нужен на каждый гостевой запрос
pub async fn warm() {
    match visitor().await {
        Some(_) => log::debug!("[ytmusic] visitor прогрет"),
        None => log::debug!("[ytmusic] visitor не выдался, прогрева нет"),
    }
}

// visitor для player выдается отдельно от веб-клиента: тот же клиент, что просит
// поток, должен назвать и свой visitor, иначе youtube отвечает login_required.
// одновременные resolve делят один запрос: prefetch и play идут параллельно
async fn visitor() -> Option<String> {
    if let Some(cached) = cached_visitor() {
        return Some(cached);
    }
    if visitor_cooling() {
        return None;
    }
    let lock = VISITOR_FETCH.get_or_init(|| tokio::sync::Mutex::new(()));
    let _guard = lock.lock().await;
    if let Some(cached) = cached_visitor() {
        return Some(cached);
    }
    let fetched = fetch_visitor().await;
    if fetched.is_none() {
        note_visitor_failure();
    }
    fetched
}

async fn fetch_visitor() -> Option<String> {
    let resp = http()
        .get("https://www.youtube.com/sw.js_data")
        .header("User-Agent", PlayerClient::VisionOs.user_agent())
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.text().await.ok()?;
    let re = regex::Regex::new(r#""(Cg[A-Za-z0-9%_+=-]{20,})""#).ok()?;
    let found = re.captures(&body)?.get(1)?.as_str().to_string();
    store_visitor(&found);
    Some(found)
}

fn cached() -> Option<WebContext> {
    WEB.get_or_init(|| RwLock::new(None))
        .read()
        .ok()
        .and_then(|value| value.clone())
}

fn store(context: &WebContext) {
    if let Ok(mut guard) = WEB.get_or_init(|| RwLock::new(None)).write() {
        *guard = Some(context.clone());
    }
}

fn extract_quoted(html: &str, key: &str) -> Option<String> {
    let marker = format!("\"{key}\":\"");
    let start = html.find(&marker)? + marker.len();
    let end = start + html[start..].find('"')?;
    Some(html[start..end].to_string())
}

// None значит страница не открылась: зашитую версию не кешируем навсегда,
// иначе один сбой сети оставлял сессию со старой версией клиента
async fn fetch_context() -> Option<WebContext> {
    let resp = http()
        .get(MUSIC_ORIGIN)
        .redirect(Policy::limited(5))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let html = resp.text().await.ok()?;
    let version = extract_quoted(&html, "INNERTUBE_CLIENT_VERSION")?;
    Some(WebContext {
        version,
        visitor: extract_quoted(&html, "VISITOR_DATA"),
    })
}

fn fallback_context() -> WebContext {
    WebContext {
        version: FALLBACK_VERSION.to_string(),
        visitor: None,
    }
}

fn web_cooling() -> bool {
    WEB_FAIL
        .get_or_init(|| RwLock::new(None))
        .read()
        .ok()
        .and_then(|value| *value)
        .is_some_and(|at| at.elapsed() < WEB_FAIL_COOLDOWN)
}

pub async fn web_context() -> WebContext {
    if let Some(context) = cached() {
        return context;
    }
    if web_cooling() {
        return fallback_context();
    }
    // главную качает только первый запрос, остальные ждут его результат
    let lock = WEB_FETCH.get_or_init(|| tokio::sync::Mutex::new(()));
    let _guard = lock.lock().await;
    if let Some(context) = cached() {
        return context;
    }
    if web_cooling() {
        return fallback_context();
    }
    match fetch_context().await {
        Some(context) => {
            store(&context);
            if let Ok(mut fail) = WEB_FAIL.get_or_init(|| RwLock::new(None)).write() {
                *fail = None;
            }
            context
        }
        None => {
            if let Ok(mut fail) = WEB_FAIL.get_or_init(|| RwLock::new(None)).write() {
                *fail = Some(std::time::Instant::now());
            }
            fallback_context()
        }
    }
}

async fn post(
    url: &str,
    origin: &str,
    client_name: &str,
    client_version: &str,
    visitor: Option<&str>,
    user_agent: Option<&str>,
    use_auth: bool,
    body: Value,
) -> Result<Value, ApiError> {
    let cookie = if use_auth { auth::cookie_header() } else { None };
    let authed = cookie.is_some();
    let mut request = http()
        .post(url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("Origin", origin)
        .header("Referer", format!("{origin}/"))
        .header("X-YouTube-Client-Name", client_name)
        .header("X-YouTube-Client-Version", client_version);

    // android_vr проверяет, что ua похож на vr-клиент, а не на браузер
    if let Some(user_agent) = user_agent {
        request = request.header("User-Agent", user_agent);
    }

    // с авторизацией youtube ждет sapisidhash и authuser, а не visitor
    if !authed {
        if let Some(visitor) = visitor.filter(|value| !value.is_empty()) {
            request = request.header("X-Goog-Visitor-Id", visitor);
        }
    }
    if let Some(cookie) = cookie {
        request = request.header("Cookie", cookie);
    }
    if authed {
        if let Some(auth_header) = auth::authorization(origin) {
            request = request
                .header("Authorization", auth_header)
                .header("X-Origin", origin)
                .header("X-Goog-AuthUser", "0");
        }
    }

    let resp = request
        .json(&body)
        .send()
        .await
        .map_err(|e| ApiError::Network(e.to_string()))?;

    let status = resp.status().as_u16();
    let hint = crate::api::core::retry::retry_after(
        resp.headers().get("retry-after").and_then(|value| value.to_str().ok()),
    );
    let text = resp.text().await.map_err(|e| ApiError::Network(e.to_string()))?;
    // капча-заглушка вместо json: сеть заблокирована, другой клиент не поможет
    if text.contains("<title>Sorry...") || text.contains("/sorry/") {
        log::warn!("[ytmusic] {} -> {status}: капча-заглушка", truncate(url, 120));
        return Err(ApiError::Blocked);
    }
    if status == 401 || status == 403 {
        log::warn!("[ytmusic] {} -> {status}: {}", truncate(url, 120), truncate(&text, 300));
        return Err(ApiError::Unauthorized);
    }
    if status == 404 {
        return Err(ApiError::NotFound);
    }
    if status == 429 {
        return Err(ApiError::RateLimited(hint));
    }
    if status >= 500 {
        return Err(ApiError::Server(status));
    }
    if status >= 400 {
        return Err(ApiError::Other(format!("http {status} {}", truncate(&text, 200))));
    }
    serde_json::from_str::<Value>(&text).map_err(|e| ApiError::Parse(e.to_string()))
}

// запрос к music.youtube.com с контекстом web-remix
pub async fn post_web(endpoint: &str, body: Value) -> Result<Value, ApiError> {
    let context = web_context().await;
    let mut body = body;
    if let Some(object) = body.as_object_mut() {
        let mut client = json!({
            "clientName": "WEB_REMIX",
            "clientVersion": context.version,
            "hl": "en",
            "gl": "US",
            "userAgent": WEB_USER_AGENT,
            "osName": "Windows",
            "osVersion": "10.0",
            "platform": "DESKTOP",
            "clientFormFactor": "UNKNOWN_FORM_FACTOR",
            "browserName": "Chrome",
            "browserVersion": "125.0.0.0",
            "originalUrl": "https://music.youtube.com",
        });
        // с авторизацией youtube не ждет visitor в контексте
        if auth::cookie_header().is_none() {
            if let Some(visitor) = &context.visitor {
                client["visitorData"] = json!(visitor);
            }
        }
        object.insert("context".into(), json!({ "client": client }));
        object.insert("isAudioOnly".into(), json!(true));
    }
    let url = format!("{MUSIC_ORIGIN}/youtubei/v1/{endpoint}?prettyPrint=false");
    post(
        &url,
        MUSIC_ORIGIN,
        WEB_CLIENT_NAME,
        &context.version,
        context.visitor.as_deref(),
        None,
        true,
        body,
    )
    .await
}

// клиенты player по очереди. visionos и ios_producer отдают прямые url без
// расшифровки подписи, android_vr это тот же прямой url третьим, tv-embedded
// отдает только зашифрованный, tv с cookie проходит возрастной фильтр.
// ios-клиент (не producer) не берем: youtube помечает его ссылки c=IOS и
// отказывает им, то есть попытка гарантированно тратит время
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PlayerClient {
    VisionOs,
    IosProducer,
    AndroidVr,
    TvEmbedded,
    Tv,
}

// порядок попыток: последний удачный клиент всегда первый
const CLIENTS: [PlayerClient; 5] = [
    PlayerClient::VisionOs,
    PlayerClient::IosProducer,
    PlayerClient::AndroidVr,
    PlayerClient::TvEmbedded,
    PlayerClient::Tv,
];

impl PlayerClient {
    pub fn name(self) -> &'static str {
        match self {
            Self::VisionOs => "VISIONOS",
            Self::IosProducer => "IOS_PRODUCER",
            Self::AndroidVr => "ANDROID_VR",
            Self::TvEmbedded => "TVHTML5_SIMPLY_EMBEDDED_PLAYER",
            Self::Tv => "TVHTML5",
        }
    }

    fn version(self) -> &'static str {
        match self {
            Self::VisionOs => "1.02",
            Self::IosProducer => "0.147.945",
            Self::AndroidVr => "1.61.48",
            Self::TvEmbedded => "2.0",
            Self::Tv => "7.20250312.16.00",
        }
    }

    fn id(self) -> u32 {
        match self {
            Self::VisionOs => 101,
            Self::IosProducer => 92,
            Self::AndroidVr => 28,
            Self::TvEmbedded => 85,
            Self::Tv => 7,
        }
    }

    pub fn user_agent(self) -> &'static str {
        match self {
            Self::VisionOs => {
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15"
            }
            Self::IosProducer => {
                "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)"
            }
            Self::AndroidVr => {
                "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12; en_US; Quest 3; Build/SQ3A.220605.009.A1) gzip"
            }
            Self::TvEmbedded => {
                "Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 85.0.4183.93/6.0 TV Safari/537.36"
            }
            Self::Tv => {
                "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/25.lts.30.1034943-gold (unlike Gecko), Unknown_TV_Unknown_0/Unknown (Unknown, Unknown)"
            }
        }
    }

    // tv умеет ходить с cookie и проходит age gate, гостевые клиенты с cookie
    // получают 400 invalid argument
    fn authed(self) -> bool {
        matches!(self, Self::Tv)
    }

    // эти клиенты отвечают только signatureCipher: им нужен signatureTimestamp
    // в запросе и solver для расшифровки
    pub fn ciphered(self) -> bool {
        matches!(self, Self::Tv | Self::TvEmbedded)
    }

    fn context(self) -> Value {
        match self {
            Self::VisionOs => json!({
                "clientName": "VISIONOS",
                "clientVersion": "1.02",
                "deviceMake": "Apple",
                "deviceModel": "RealityDevice17,1",
                "osName": "visionOS",
                "osVersion": "26.5.23O471",
                "hl": "en",
                "gl": "US",
                "userAgent": self.user_agent(),
            }),
            Self::IosProducer => json!({
                "clientName": "IOS_PRODUCER",
                "clientVersion": "0.147.945",
                "deviceMake": "Apple",
                "deviceModel": "iPhone16,2",
                "osName": "iPhone",
                "osVersion": "18.3.2.22D82",
                "hl": "en",
                "gl": "US",
                "userAgent": self.user_agent(),
            }),
            Self::AndroidVr => json!({
                "clientName": "ANDROID_VR",
                "clientVersion": "1.61.48",
                "deviceMake": "Oculus",
                "deviceModel": "Quest 3",
                "androidSdkVersion": 32,
                "osName": "Android",
                "osVersion": "12",
                "hl": "en",
                "gl": "US",
                "userAgent": self.user_agent(),
            }),
            Self::TvEmbedded => json!({
                "clientName": "TVHTML5_SIMPLY_EMBEDDED_PLAYER",
                "clientVersion": "2.0",
                "hl": "en",
                "gl": "US",
                "userAgent": self.user_agent(),
            }),
            Self::Tv => json!({
                "clientName": "TVHTML5",
                "clientVersion": "7.20250312.16.00",
                "hl": "en",
                "gl": "US",
                "userAgent": self.user_agent(),
            }),
        }
    }
}

// клиенты player в порядке попыток: tv только с cookie, он единственный
// проходит возрастной фильтр
pub fn clients(authed: bool) -> Vec<PlayerClient> {
    CLIENTS
        .iter()
        .copied()
        .filter(|client| authed || !client.authed())
        .collect()
}

fn cpn() -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut value = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    (0..16)
        .map(|_| {
            let index = (value % ALPHABET.len() as u128) as usize;
            value /= ALPHABET.len() as u128;
            ALPHABET[index] as char
        })
        .collect()
}

// что дает страница /embed/ трека: флаги хоста и visitor, который ютуб выдал
// именно этому встраиванию. без них embedded-клиент чаще отказывает
pub struct EmbedPage {
    pub flags: Option<String>,
    pub visitor: Option<String>,
}

// достаем флаги и visitor со страницы встраивания: обычный get, без плеера
pub async fn embed_page(video_id: &str) -> Option<EmbedPage> {
    let url = format!("{YOUTUBE_ORIGIN}/embed/{video_id}?html5=1");
    let body = http()
        .get(&url)
        .header("User-Agent", PlayerClient::TvEmbedded.user_agent())
        .header("Referer", "https://www.youtube.com/")
        .send()
        .await
        .ok()?
        .text()
        .await
        .ok()?;
    let flags = extract_quoted(&body, "encryptedHostFlags");
    let visitor = extract_quoted(&body, "VISITOR_DATA");
    if flags.is_none() && visitor.is_none() {
        return None;
    }
    Some(EmbedPage { flags, visitor })
}

// player отдельно: свой клиент и origin. клиенты с прямыми url идут первыми,
// web-remix с po token сюда не добавлен
pub async fn post_player(
    video_id: &str,
    client: PlayerClient,
    visitor_override: Option<&str>,
    sts: Option<u32>,
    host_flags: Option<&str>,
) -> Result<Value, ApiError> {
    let mut client_context = client.context();
    // с авторизацией youtube ждет sapisidhash, а не visitor
    let use_auth = client.authed() && auth::cookie_header().is_some();
    let mut visitor_value = visitor_override.map(str::to_string);
    if visitor_value.is_none() && !use_auth {
        visitor_value = visitor().await;
    }
    if let Some(visitor) = &visitor_value {
        client_context["visitorData"] = json!(visitor);
    }
    let mut context = json!({ "client": client_context });
    // embedded-клиенту нужен адрес, с которого его встроили
    if matches!(client, PlayerClient::TvEmbedded) {
        context["thirdParty"] = json!({ "embedUrl": "https://www.youtube.com/" });
    }
    let mut body = json!({
        "context": context,
        "videoId": video_id,
        "contentCheckOk": true,
        "racyCheckOk": true,
        "cpn": cpn(),
        "playbackContext": {
            "contentPlaybackContext": { "html5Preference": "HTML5_PREF_WANTS" }
        },
    });
    // tv-клиенты без этого не отдают шифрованные форматы
    if let Some(sts) = sts {
        body["signatureTimestamp"] = json!(sts);
    }
    // embedded без флагов со страницы встраивания чаще получает отказ
    if let Some(flags) = host_flags {
        body["encryptedHostFlags"] = json!(flags);
    }
    let url = format!("{YOUTUBE_ORIGIN}/youtubei/v1/player?prettyPrint=false");
    let name = client.id().to_string();
    post(
        &url,
        YOUTUBE_ORIGIN,
        &name,
        client.version(),
        visitor_value.as_deref(),
        Some(client.user_agent()),
        use_auth,
        body,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quoted_value_is_read_from_ytcfg() {
        let html = r#"{"INNERTUBE_CLIENT_VERSION":"1.2024","VISITOR_DATA":"Cgtabc"}"#;
        assert_eq!(extract_quoted(html, "INNERTUBE_CLIENT_VERSION").as_deref(), Some("1.2024"));
        assert_eq!(extract_quoted(html, "VISITOR_DATA").as_deref(), Some("Cgtabc"));
        assert_eq!(extract_quoted(html, "MISSING"), None);
    }
}
