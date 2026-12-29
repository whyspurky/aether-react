use std::collections::BTreeSet;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures::StreamExt;
use serde::Serialize;

use crate::api::core::quality::AudioQuality;
use crate::api::core::{dns, http};
use crate::api::soundcloud::stream::resolve_track_stream;
use crate::api::soundcloud::{client_id, BASE_URL};

const PROXY_TIMEOUT: Duration = Duration::from_secs(3);
const HTTP_TIMEOUT: Duration = Duration::from_secs(6);
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(14);
const PROBE_TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Serialize)]
pub struct DiagStep {
    pub id: &'static str,
    pub label: &'static str,
    pub status: &'static str,
    pub detail: String,
    pub time_ms: u64,
}

#[derive(Serialize)]
pub struct NetReport {
    pub at_ms: u64,
    pub verdict_status: &'static str,
    pub verdict: String,
    pub route: String,
    pub steps: Vec<DiagStep>,
}

// отчёт копируется пользователем: прячем ключ и подписанные ссылки из текста ошибок
fn sanitize(text: &str) -> String {
    let mut value = text.replace(['\r', '\n'], " ");
    if let Ok(re) = regex::Regex::new(r#"(?i)(client_id=)[^&\s)"']+"#) {
        value = re.replace_all(&value, "$1***").into_owned();
    }
    if let Ok(re) = regex::Regex::new(r#"https?://[^\s)"']+"#) {
        value = re.replace_all(&value, "<url>").into_owned();
    }
    let value = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if value.chars().count() > 220 {
        format!("{}…", value.chars().take(220).collect::<String>())
    } else {
        value
    }
}

fn classify_error(reason: &str) -> String {
    let clean = sanitize(reason);
    let lower = clean.to_lowercase();
    if lower.contains("timed out") || lower.contains("timeout") {
        "таймаут соединения".into()
    } else if lower.contains("dns") || lower.contains("resolve") || lower.contains("lookup") {
        "не удалось разрешить имя".into()
    } else if lower.contains("certificate") || lower.contains("tls") {
        "ошибка tls".into()
    } else if lower.is_empty() {
        "неизвестная сетевая ошибка".into()
    } else {
        clean
    }
}

fn mask_id(id: &str) -> String {
    let chars: Vec<char> = id.chars().collect();
    if chars.len() <= 6 {
        return "•".repeat(chars.len().max(1));
    }
    let head: String = chars[..3].iter().collect();
    let tail: String = chars[chars.len() - 3..].iter().collect();
    format!("{head}…{tail}")
}

fn make_step(
    id: &'static str,
    label: &'static str,
    status: &'static str,
    detail: String,
    start: Instant,
) -> DiagStep {
    DiagStep {
        id,
        label,
        status,
        detail,
        time_ms: start.elapsed().as_millis() as u64,
    }
}

async fn check_dns() -> DiagStep {
    let start = Instant::now();
    let host = "api-v2.soundcloud.com";

    // два резолвера независимы: ждём оба одновременно, а не суммируем таймауты
    let (doh_ip, system) = tokio::join!(
        async {
            match dns::shared() {
                Some(resolver) => {
                    tokio::time::timeout(Duration::from_secs(7), resolver.lookup_ipv4(host))
                        .await
                        .ok()
                        .flatten()
                }
                None => None,
            }
        },
        tokio::time::timeout(Duration::from_secs(4), tokio::net::lookup_host((host, 443)))
    );
    let system_ips: Vec<String> = match system {
        Ok(Ok(addrs)) => addrs
            .map(|addr| addr.ip().to_string())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect(),
        _ => Vec::new(),
    };

    let (status, detail) = match doh_ip {
        Some(ip) => {
            let doh = ip.to_string();
            if system_ips.is_empty() {
                (
                    "warn",
                    format!("doh: {doh}; системный dns не ответил, приложение использует doh"),
                )
            } else if system_ips.iter().any(|item| item == &doh) {
                ("ok", format!("{host} разрешается в {doh} (doh и системный dns совпали)"))
            } else {
                let list = system_ips.iter().take(3).cloned().collect::<Vec<_>>().join(", ");
                (
                    "warn",
                    format!("doh: {doh}; системный dns: {list}; ответы отличаются, приложение использует doh"),
                )
            }
        }
        None if system_ips.is_empty() => (
            "fail",
            format!("не удалось разрешить {host}: doh и системный dns не ответили"),
        ),
        None => {
            let list = system_ips.iter().take(3).cloned().collect::<Vec<_>>().join(", ");
            (
                "warn",
                format!("doh недоступен, запросы уйдут через системный dns: {list}"),
            )
        }
    };

    make_step("dns", "dns", status, detail, start)
}

struct ProxyCheck {
    step: DiagStep,
    route: String,
    uses_proxy: bool,
}

async fn check_proxy() -> ProxyCheck {
    let start = Instant::now();
    let explicit = http::get_proxy_status();
    // показываем фактически примененный маршрут, а не только наличие системного прокси:
    // в режиме off приложение идет напрямую, даже если windows прокси настроен
    let source = if crate::bypass::is_bypass_active() {
        "встроенный обход"
    } else if explicit.is_some() {
        "свой прокси"
    } else {
        "системный прокси"
    };
    let (proxy, source) = match http::effective_proxy() {
        Some(config) => (Some(config), source),
        None => (None, ""),
    };

    let Some(config) = proxy else {
        return ProxyCheck {
            step: make_step(
                "proxy",
                "прокси",
                "ok",
                "прокси не задан, используется прямое подключение".into(),
                start,
            ),
            route: "напрямую, без прокси".into(),
            uses_proxy: false,
        };
    };

    let host = config.host.trim().to_string();
    let kind = if config.kind.is_empty() { "socks5" } else { config.kind.as_str() };
    let builtin = host == "127.0.0.1" && crate::bypass::port() == Some(config.port);
    let source = if builtin { "встроенный обход" } else { source };
    let mut route = format!("{source}: {kind} {host}:{}", config.port);
    if builtin {
        let snapshot = crate::bypass::route::snapshot();
        if snapshot.is_empty() {
            route.push_str("; маршруты ещё не построены");
        } else {
            let parts: Vec<String> = snapshot
                .iter()
                .map(|r| format!("{}: {} через {} ({})", r.group, r.strategy, r.ip, r.ms_label()))
                .collect();
            route.push_str("; ");
            route.push_str(&parts.join(", "));
        }
    }
    if host.is_empty() || config.port == 0 {
        return ProxyCheck {
            step: make_step(
                "proxy",
                "прокси",
                "fail",
                format!("{route}; пустой хост или порт"),
                start,
            ),
            route,
            uses_proxy: true,
        };
    }

    let connect = tokio::time::timeout(
        PROXY_TIMEOUT,
        tokio::net::TcpStream::connect((host.as_str(), config.port)),
    )
    .await;
    let (status, detail) = match connect {
        Ok(Ok(_)) => (
            "ok",
            format!("{route}; tcp-соединение принято за {} мс", start.elapsed().as_millis()),
        ),
        Ok(Err(err)) => (
            "fail",
            format!("{route}; не отвечает: {}", classify_error(&err.to_string())),
        ),
        Err(_) => (
            "fail",
            format!("{route}; не ответил за {} с", PROXY_TIMEOUT.as_secs()),
        ),
    };

    ProxyCheck {
        step: make_step("proxy", "прокси", status, detail, start),
        route,
        uses_proxy: true,
    }
}

async fn check_api() -> DiagStep {
    let start = Instant::now();
    let result = tokio::time::timeout(HTTP_TIMEOUT, http::http().get(BASE_URL).send()).await;
    let (status, detail) = match result {
        Err(_) => (
            "fail",
            format!("api-v2.soundcloud.com не ответил за {} с", HTTP_TIMEOUT.as_secs()),
        ),
        Ok(Err(err)) => (
            "fail",
            format!("api-v2.soundcloud.com недоступен: {}", classify_error(&err.to_string())),
        ),
        Ok(Ok(resp)) => {
            let code = resp.status().as_u16();
            match code {
                500..=599 => ("fail", format!("api отвечает http {code}: сбой сервера или прокси")),
                403 => ("warn", "api отвечает http 403: запрос дошёл, но доступ ограничен".into()),
                429 => ("warn", "api отвечает http 429: слишком много запросов".into()),
                _ => ("ok", format!("api отвечает http {code}")),
            }
        }
    };
    make_step("api", "api", status, detail, start)
}

async fn check_client_id() -> (DiagStep, Vec<u64>) {
    let start = Instant::now();
    let token = client_id();
    let source = if crate::api::soundcloud::client::auth_client_id().is_some() {
        "ключ сессии входа"
    } else if crate::api::soundcloud::custom_client_id().is_some() {
        "свой ключ из настроек"
    } else {
        "встроенный ключ"
    };
    let masked = mask_id(&token);
    let url = format!(
        "{BASE_URL}/search/tracks?client_id={}&q={}&limit=5",
        urlencoding::encode(&token),
        urlencoding::encode("ambient")
    );

    let mut final_status: u16 = 0;
    let mut final_body: Option<String> = None;
    let mut transport_error: Option<String> = None;

    for (attempt, client) in [http::http(), http::http_alt()].into_iter().enumerate() {
        let request = client
            .get(&url)
            .header("Accept", "application/json")
            .send();
        match tokio::time::timeout(HTTP_TIMEOUT, request).await {
            Err(_) => {
                transport_error = Some(format!("запрос не прошёл за {} с", HTTP_TIMEOUT.as_secs()));
                break;
            }
            Ok(Err(err)) => {
                transport_error = Some(format!("запрос не прошёл: {}", classify_error(&err.to_string())));
                break;
            }
            Ok(Ok(resp)) => {
                let code = resp.status().as_u16();
                if code == 403 && attempt == 0 {
                    continue;
                }
                final_status = code;
                if code == 200 {
                    match tokio::time::timeout(Duration::from_secs(4), resp.text()).await {
                        Ok(Ok(body)) => final_body = Some(body),
                        Ok(Err(err)) => {
                            transport_error = Some(format!(
                                "ответ не прочитан: {}",
                                classify_error(&err.to_string())
                            ));
                        }
                        Err(_) => transport_error = Some("таймаут чтения ответа".into()),
                    }
                }
                break;
            }
        }
    }

    if let Some(reason) = transport_error {
        return (
            make_step("client_id", "client_id", "fail", reason, start),
            Vec::new(),
        );
    }

    let (status, detail, candidates) = match final_status {
        200 => {
            let ids: Vec<u64> = final_body
                .as_deref()
                .and_then(|body| serde_json::from_str::<serde_json::Value>(body).ok())
                .and_then(|data| {
                    data.get("collection")
                        .and_then(|collection| collection.as_array())
                        .map(|items| {
                            items
                                .iter()
                                .filter(|item| item.get("streamable").and_then(|v| v.as_bool()) != Some(false))
                                .filter_map(|item| item.get("id").and_then(|v| v.as_u64()))
                                .take(3)
                                .collect::<Vec<_>>()
                        })
                })
                .unwrap_or_default();
            if ids.is_empty() {
                (
                    "warn",
                    format!("ключ принят (http 200, {source}, {masked}), но проверочный поиск не вернул треков"),
                    ids,
                )
            } else {
                (
                    "ok",
                    format!("ключ принят (http 200, {source}, {masked})"),
                    ids,
                )
            }
        }
        401 | 403 => (
            "fail",
            format!("soundcloud отклонил ключ (http {final_status}, {source}, {masked}); обнови вход или задай другой client_id"),
            Vec::new(),
        ),
        429 => (
            "warn",
            format!("soundcloud ограничил запросы (http 429, {source}, {masked}); проверь позже"),
            Vec::new(),
        ),
        code => (
            "fail",
            format!("soundcloud ответил http {code} на проверку ключа ({source}, {masked})"),
            Vec::new(),
        ),
    };

    (make_step("client_id", "client_id", status, detail, start), candidates)
}

async fn probe_stream(url: &str) -> Result<(u16, usize), String> {
    let resp = http::http()
        .get(url)
        .header("Range", "bytes=0-1023")
        .header("Accept", "*/*")
        .send()
        .await
        .map_err(|err| classify_error(&err.to_string()))?;
    let status = resp.status().as_u16();
    if status != 200 && status != 206 {
        return Err(format!("поток ответил http {status}"));
    }
    let mut stream = resp.bytes_stream();
    let mut got = 0usize;
    while got == 0 {
        match stream.next().await {
            Some(Ok(chunk)) => got += chunk.len(),
            Some(Err(err)) => return Err(format!("обрыв чтения: {}", classify_error(&err.to_string()))),
            None => break,
        }
    }
    if got == 0 {
        return Err("поток вернул пустой ответ".into());
    }
    Ok((status, got))
}

async fn check_stream(candidates: &[u64]) -> DiagStep {
    let start = Instant::now();
    if candidates.is_empty() {
        return make_step(
            "stream",
            "поток",
            "skip",
            "нет трека-образца: поиск не дал id для проверки потока".into(),
            start,
        );
    }

    let mut last_error = String::new();
    for id in candidates.iter().take(3) {
        let resolved = tokio::time::timeout(
            RESOLVE_TIMEOUT,
            resolve_track_stream(*id, AudioQuality::Best),
        )
        .await;
        let info = match resolved {
            Err(_) => {
                last_error = format!("трек {id}: резолв завис дольше {} с", RESOLVE_TIMEOUT.as_secs());
                continue;
            }
            Ok(Err(err)) => {
                last_error = format!("трек {id}: {}", sanitize(&err.to_string()));
                continue;
            }
            Ok(Ok(info)) => info,
        };

        let probe = tokio::time::timeout(PROBE_TIMEOUT, probe_stream(&info.url)).await;
        match probe {
            Err(_) => {
                last_error = format!(
                    "трек {id}: поток найден ({}, {}), но не ответил за {} с",
                    info.protocol,
                    info.preset,
                    PROBE_TIMEOUT.as_secs()
                );
            }
            Ok(Err(err)) => {
                last_error = format!(
                    "трек {id}: поток найден ({}, {}), но не читается: {err}",
                    info.protocol, info.preset
                );
            }
            Ok(Ok((status, bytes))) => {
                let bitrate = info
                    .bitrate
                    .map(|value| format!(", {value} кбит/с"))
                    .unwrap_or_default();
                let preview = if info.preview { " (preview)" } else { "" };
                return make_step(
                    "stream",
                    "поток",
                    "ok",
                    format!(
                        "трек {id}: {}{bitrate}, {}, http {status}, получено {bytes} байт{preview}",
                        info.protocol, info.preset
                    ),
                    start,
                );
            }
        }
    }

    make_step(
        "stream",
        "поток",
        "fail",
        if last_error.is_empty() {
            "не удалось получить поток ни для одного трека-образца".into()
        } else {
            last_error
        },
        start,
    )
}

fn make_verdict(steps: &[DiagStep], uses_proxy: bool) -> (&'static str, String) {
    if let Some(step) = steps.iter().find(|step| step.status == "fail") {
        let text = match step.id {
            "dns" => "не удаётся разрешить адрес soundcloud: проверь интернет и dns".to_string(),
            "proxy" => "прокси не отвечает: проверь адрес, порт и что клиент прокси запущен".to_string(),
            "api" if uses_proxy => "api soundcloud недоступен через прокси: попробуй другой сервер или режим сети".to_string(),
            "api" => "api soundcloud недоступен напрямую: похоже на блокировку провайдера, включи прокси или zapret".to_string(),
            "client_id" => "api отвечает, но client_id не принят: обнови вход или задай рабочий ключ в настройках".to_string(),
            "stream" if uses_proxy => "api и ключ работают, но поток не открывается: проверь прокси, сеть или другой трек".to_string(),
            "stream" => "api и ключ работают, но поток не открывается: похоже на блокировку cdn, включи прокси или zapret".to_string(),
            _ => "подключение не работает: смотри подробности шагов".to_string(),
        };
        return ("fail", text);
    }

    let warnings: Vec<&DiagStep> = steps
        .iter()
        .filter(|step| step.status == "warn" || step.status == "skip")
        .collect();
    if !warnings.is_empty() {
        let labels = warnings
            .iter()
            .map(|step| step.label)
            .collect::<Vec<_>>()
            .join(", ");
        return ("warn", format!("подключение работает с замечаниями: {labels}"));
    }

    ("ok", "подключение в порядке: dns, api, ключ и поток отвечают".into())
}

#[tauri::command]
pub async fn net_diagnostics() -> NetReport {
    // независимые пробы идут вместе, поток проверяем после выбора кандидата
    let (dns_step, proxy, api_step, (client_step, candidates)) = tokio::join!(
        check_dns(),
        check_proxy(),
        check_api(),
        check_client_id(),
    );
    let uses_proxy = proxy.uses_proxy;
    let route = proxy.route.clone();
    let stream_step = check_stream(&candidates).await;
    let steps = vec![dns_step, proxy.step, api_step, client_step, stream_step];

    let (verdict_status, verdict) = make_verdict(&steps, uses_proxy);
    let at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    NetReport {
        at_ms,
        verdict_status,
        verdict,
        route,
        steps,
    }
}

#[cfg(test)]
mod tests {
    use super::{mask_id, sanitize};

    #[test]
    fn mask_keeps_only_edges() {
        assert_eq!(mask_id("abcdefgh"), "abc…fgh");
        assert_eq!(mask_id("abc"), "•••");
    }

    #[test]
    fn sanitize_hides_keys_and_urls() {
        let clean = sanitize("error for https://api.example/x?client_id=secret123&q=a\nsecond");
        assert!(!clean.contains("secret123"));
        assert!(!clean.contains("api.example"));
        assert!(!clean.contains('\n'));
    }
}
