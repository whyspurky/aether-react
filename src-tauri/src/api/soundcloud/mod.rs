use std::sync::{OnceLock, RwLock};

pub mod client;
pub mod recommend;
pub mod stream;
pub mod tracks;

pub use tracks::*;

pub const BASE_URL: &str = "https://api-v2.soundcloud.com";

pub(crate) const DEFAULT_CLIENT_ID: &str = "QhVEWrrJKvW4uSU5u5EoI0FTXYUGzy5k";

static CLIENT_ID: OnceLock<RwLock<Option<String>>> = OnceLock::new();

// id веб-клиента лежит в hydrate данных главной страницы
pub(crate) fn extract_client_id_from_hydration(html: &str) -> Option<String> {
    let pattern = r#""hydratable"\s*:\s*"apiClient"\s*,\s*"data"\s*:\s*\{\s*"id"\s*:\s*"([^"]+)""#;
    let re = regex::Regex::new(pattern).ok()?;
    re.captures(html)
        .and_then(|captures| captures.get(1))
        .map(|value| value.as_str().to_string())
}

// страховка на случай смены hydration: id также лежит в js-бандлах главной.
// берем последние скрипты страницы, как это делает веб-клиент и yt-dlp
pub(crate) fn client_id_script_urls(html: &str) -> Vec<String> {
    let pattern = r#"src=["'](https://a-v2\.sndcdn\.com/assets/[^"']+\.js)["']"#;
    let Ok(re) = regex::Regex::new(pattern) else {
        return Vec::new();
    };
    let mut urls: Vec<String> = re
        .captures_iter(html)
        .filter_map(|captures| captures.get(1).map(|value| value.as_str().to_string()))
        .collect();
    urls.reverse();
    urls.truncate(5);
    urls
}

// в бандле id выглядит как client_id:"32 символа" или client_id = "..."
pub(crate) fn extract_client_id_from_js(js: &str) -> Option<String> {
    let re = regex::Regex::new(r#"client_id\s*[:=]\s*["']([a-zA-Z0-9]{32})["']"#).ok()?;
    re.captures(js)
        .and_then(|captures| captures.get(1))
        .map(|value| value.as_str().to_string())
}

// приоритет: id из сессии входа, потом свой из настроек, потом встроенный
// токен выдан веб-клиенту, поэтому парный id надежнее любого другого
pub fn client_id() -> String {
    if let Some(paired) = client::auth_client_id() {
        return paired;
    }
    custom_client_id().unwrap_or_else(|| DEFAULT_CLIENT_ID.to_string())
}

// свой ключ из настроек: его уважаем как первый вариант для анонимных запросов
pub(crate) fn custom_client_id() -> Option<String> {
    let lock = CLIENT_ID.get_or_init(|| RwLock::new(None));
    lock.read().ok().and_then(|id| id.clone())
}

pub fn set_client_id(id: Option<String>) {
    let lock = CLIENT_ID.get_or_init(|| RwLock::new(None));
    let value = id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if let Ok(mut guard) = lock.write() {
        *guard = value;
    }
}

pub fn add_client_id(url: &str) -> String {
    if url.contains("client_id=") {
        url.to_string()
    } else {
        let sep = if url.contains('?') { '&' } else { '?' };
        format!("{}{}client_id={}", url, sep, client_id())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // состояние id глобальное, поэтому приоритеты проверяем одним тестом без гонки
    #[test]
    fn client_id_priority_and_hydration() {
        set_client_id(Some("  abc123  ".into()));
        assert_eq!(client_id(), "abc123");
        assert!(add_client_id("https://api/tracks").ends_with("client_id=abc123"));
        assert!(add_client_id("https://api/tracks?q=1").ends_with("&client_id=abc123"));
        // уже подставленный ключ второй раз не добавляем
        assert_eq!(add_client_id("https://api/tracks?client_id=x"), "https://api/tracks?client_id=x");

        // парный id из сессии входа важнее пользовательского
        client::set_auth(Some("token".into()), Some("paired".into()));
        assert_eq!(client_id(), "paired");
        assert_eq!(add_client_id("https://api/tracks"), "https://api/tracks?client_id=paired");

        // без токена парный id не применяем
        client::set_auth(None, Some("paired".into()));
        assert_eq!(client_id(), "abc123");
        client::set_auth(None, None);

        set_client_id(Some("   ".into()));
        assert_eq!(client_id(), DEFAULT_CLIENT_ID);

        set_client_id(None);
        assert_eq!(client_id(), DEFAULT_CLIENT_ID);

        let html = r#"{"hydratable":"apiClient","data":{"id":"hydrated123"}}"#;
        assert_eq!(extract_client_id_from_hydration(html), Some("hydrated123".into()));
        assert_eq!(extract_client_id_from_hydration("<html></html>"), None);

        let page = r#"<script src="https://a-v2.sndcdn.com/assets/0-first.js"></script>
            <script src="https://cdn.example/other.js"></script>
            <script src='https://a-v2.sndcdn.com/assets/1-second.js'></script>"#;
        assert_eq!(
            client_id_script_urls(page),
            vec![
                "https://a-v2.sndcdn.com/assets/1-second.js".to_string(),
                "https://a-v2.sndcdn.com/assets/0-first.js".to_string(),
            ]
        );
        assert_eq!(
            extract_client_id_from_js(r#"e.client_id="abcdefghijklmnopqrstuvwxyz012345";"#),
            Some("abcdefghijklmnopqrstuvwxyz012345".into())
        );
        assert_eq!(
            extract_client_id_from_js(r#"client_id: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'"#),
            Some("ABCDEFGHIJKLMNOPQRSTUVWXYZ012345".into())
        );
        assert_eq!(extract_client_id_from_js(r#"client_id:"short""#), None);
        assert_eq!(extract_client_id_from_js("const x = 1"), None);

        // auth тоже глобальное состояние: проверяем в этом же тесте без гонки
        client::set_auth(Some("token".into()), Some("paired".into()));
        assert_eq!(client::auth_token().as_deref(), Some("token"));
        assert!(client::auth_alive());
        let generation = client::auth_generation();
        client::mark_auth_dead();
        assert_eq!(client::auth_token(), None);
        assert!(!client::auth_alive());
        assert!(client::auth_generation() > generation);
        // парный id остается: запросы продолжат идти с ним, но без oauth
        assert_eq!(client::auth_client_id().as_deref(), Some("paired"));
        client::set_auth(Some("token2".into()), Some("paired2".into()));
        assert_eq!(client::auth_token().as_deref(), Some("token2"));
        assert!(client::auth_alive());
        client::set_auth(None, None);
        assert!(!client::has_session());
    }
}
