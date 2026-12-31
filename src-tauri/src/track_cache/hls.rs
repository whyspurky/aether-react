use std::time::{Duration, Instant};

use bytes::{Bytes, BytesMut};
use futures::StreamExt;
use tokio::task::JoinSet;
use url::Url;
use crate::api::core::net::{Client, Response};
use crate::api::core::quality::AudioQuality;

const HLS_PREFETCH_SEGMENTS: usize = 3;
// попыток на один сегмент, включая первую
const SEGMENT_ATTEMPTS: u32 = 3;
// зависший сегмент не должен держать чанковый поток до таймаута клиента
const SEGMENT_TIMEOUT: Duration = Duration::from_secs(6);
// общий бюджет на мастер- и медиа-плейлист, включая повторы; внешний страж берёт +1 с
pub(crate) const PREPARE_TIMEOUT: Duration = Duration::from_secs(15);
// потолок одного запроса плейлиста; остаток бюджета делится между попытками
const PLAYLIST_TIMEOUT: Duration = Duration::from_secs(8);
// потолок на один трек: битый плейлист не должен съесть память
const MAX_DOWNLOAD_BYTES: u64 = 200 * 1024 * 1024;
// youtube отдает m4a по range: качаем кусками в несколько соединений,
// иначе один поток легко растягивается на минуту. замер по логу: файл 1.6-1.9 МБ
// шел одним потоком 46-68 с, файл 2.4 МБ шестью кусками те же 3 с. старый порог
// 2 МБ отправлял мелкие треки в медленный путь, поэтому кусок и порог уменьшены
const RANGE_CHUNK: u64 = 512 * 1024;
const RANGE_CONNECTIONS: usize = 6;
const RANGE_MIN: u64 = 512 * 1024;
const RANGE_ATTEMPTS: u32 = 3;
const RANGE_REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
// пауза между попытками одного куска: 403 от бурста проходит за доли секунды
const RETRY_PAUSE: Duration = Duration::from_millis(150);
// второй проход: упавшие куски дотягиваем по одному соединению, когда бурст кончился
const RANGE_RETRY_ATTEMPTS: u32 = 2;
// один трек не должен держать очередь минутами: не успели, уходим в yt-dlp
const RANGE_DEADLINE: Duration = Duration::from_secs(20);

pub async fn download_ranged(
    client: &Client,
    url: &str,
    progress: &(dyn Fn(f64) + Send + Sync),
    cancel: &(dyn Fn() -> bool + Send + Sync),
    total_hint: Option<u64>,
) -> Result<(Bytes, Option<u64>), String> {
    crate::api::core::guard::validate_media_url(url).map_err(|e| format!("url: {e}"))?;
    if cancel() {
        return Err("загрузка отменена".into());
    }
    let total = match total_hint.filter(|total| *total > 0) {
        Some(total) => total,
        None => {
            let probe = client
                .get(url)
                .header("Range", "bytes=0-0")
                .send()
                .await
                .map_err(|err| format!("range probe: {err}"))?;
            let status = probe.status().as_u16();
            if status == 200 {
                // хост проигнорировал range: параллельные куски бессмысленны
                drop(probe);
                return download_progressive(client, url, progress, cancel).await;
            }
            let total = match status {
                206 => probe
                    .headers()
                    .get("content-range")
                    .and_then(|value| value.to_str().ok())
                    .and_then(range_total),
                _ => None,
            };
            drop(probe);
            let Some(total) = total else {
                return download_progressive(client, url, progress, cancel).await;
            };
            total
        }
    };
    if total == 0 {
        return download_progressive(client, url, progress, cancel).await;
    }
    if total > MAX_DOWNLOAD_BYTES {
        return Err(format!("файл больше лимита: {total}"));
    }
    // range мог быть проигнорирован или файл маленький: последовательный путь дешевле
    let forced_chunk = if crate::track_cache::range_limit::applies(url) {
        match crate::track_cache::range_limit::plan(client, url).await {
            crate::track_cache::range_limit::RangeMode::Chunks(size) => Some(size),
            crate::track_cache::range_limit::RangeMode::Normal => None,
        }
    } else {
        None
    };
    let min_ranged = if forced_chunk.is_some() { 1 } else { RANGE_MIN };
    if total < min_ranged {
        return download_progressive(client, url, progress, cancel).await;
    }

    // адаптивный кусок из range_limit, иначе обычный крупный
    let chunk = forced_chunk.unwrap_or(RANGE_CHUNK);
    let chunks = total.div_ceil(chunk);
    let deadline_secs = if forced_chunk.is_some() { 300 } else { RANGE_DEADLINE.as_secs() };
    let deadline = std::time::Instant::now() + Duration::from_secs(deadline_secs);
    let mut tasks = JoinSet::new();
    let mut next_index = 0u64;
    let mut parts: Vec<Option<Bytes>> = vec![None; chunks as usize];
    let mut done = 0u64;
    let mut failed: Vec<(u64, String)> = Vec::new();
    loop {
        // держим только окно активных задач: при мелком bypass-чанке их были тысячи
        while tasks.len() < RANGE_CONNECTIONS && next_index < chunks {
            if cancel() || std::time::Instant::now() >= deadline {
                tasks.abort_all();
                return Err(if cancel() {
                    "загрузка отменена".into()
                } else {
                    "загрузка не уложилась во время".into()
                });
            }
            let index = next_index;
            next_index += 1;
            let start = index * chunk;
            let end = (start + chunk - 1).min(total - 1);
            let client = client.clone();
            let url = url.to_string();
            tasks.spawn(async move {
                let mut last = String::from("чанк не скачался");
                for _ in 0..RANGE_ATTEMPTS {
                    match fetch_chunk(&client, &url, start, end).await {
                        Ok(bytes) => return Ok((index, bytes)),
                        // range не поддержан: дальше качать кусками бессмысленно
                        Err(err) if err.contains("range не поддержан") => return Err((index, err)),
                        Err(err) => last = err,
                    }
                    tokio::time::sleep(RETRY_PAUSE).await;
                }
                Err((index, last))
            });
        }
        let Some(joined) = tasks.join_next().await else {
            break;
        };
        if cancel() || std::time::Instant::now() >= deadline {
            tasks.abort_all();
            return Err(if cancel() {
                "загрузка отменена".into()
            } else {
                "загрузка не уложилась во время".into()
            });
        }
        match joined {
            Ok(Ok((index, bytes))) => {
                done += bytes.len() as u64;
                parts[index as usize] = Some(bytes);
                progress(done as f64 / total as f64);
            }
            Ok(Err((index, err))) => {
                if err.contains("range не поддержан") {
                    tasks.abort_all();
                    return download_progressive(client, url, progress, cancel).await;
                }
                // один отказ на куске не повод выбрасывать весь файл: соседние куски
                // качались в это же время, и 403 чаще про бурст, чем про мёртвый url
                log::warn!("[cache] чанк {index}: {err}, повторяю по одному");
                failed.push((index, err));
            }
            Err(err) => return Err(format!("чанк: {err}")),
        }
    }

    // второй проход по одному соединению: успешные куски первого прохода остаются
    failed.sort_by_key(|(index, _)| *index);
    for (index, mut last) in failed {
        let start = index * chunk;
        let end = (start + chunk - 1).min(total - 1);
        let mut ok = false;
        for _ in 0..RANGE_RETRY_ATTEMPTS {
            if cancel() || std::time::Instant::now() >= deadline {
                return Err(if cancel() {
                    "загрузка отменена".into()
                } else {
                    "загрузка не уложилась во время".into()
                });
            }
            tokio::time::sleep(RETRY_PAUSE * 2).await;
            match fetch_chunk(client, url, start, end).await {
                Ok(bytes) => {
                    done += bytes.len() as u64;
                    parts[index as usize] = Some(bytes);
                    progress(done as f64 / total as f64);
                    ok = true;
                    break;
                }
                Err(err) => last = err,
            }
        }
        if !ok {
            return Err(format!("чанк {index}: {last}"));
        }
    }

    let mut out = BytesMut::with_capacity(total as usize);
    for part in parts {
        let Some(part) = part else {
            return Err("чанк не пришел".into());
        };
        out.extend_from_slice(&part);
    }
    if out.len() as u64 != total {
        return Err(format!("range download обрезан: {}/{total}", out.len()));
    }
    Ok((out.freeze(), None))
}

// один ranged-запрос: нужен и параллельному проходу, и одиночному повтору
async fn fetch_chunk(
    client: &Client,
    url: &str,
    start: u64,
    end: u64,
) -> Result<Bytes, String> {
    crate::api::core::guard::validate_media_url(url).map_err(|e| format!("url: {e}"))?;
    let response = tokio::time::timeout(
        RANGE_REQUEST_TIMEOUT,
        client
            .get(url)
            .header("Range", format!("bytes={start}-{end}"))
            .send(),
    )
    .await
    .map_err(|_| "таймаут чанка".to_string())?
    .map_err(|err| err.to_string())?;
    let status = response.status().as_u16();
    if status == 200 {
        return Err("range не поддержан".into());
    }
    if status != 206 {
        // 403 от googlevideo бывает про бурст запросов, а не про мёртвый url:
        // без хоста и окна url такой отказ не отличить от протухшей подписи
        let host = url::Url::parse(url)
            .ok()
            .and_then(|parsed| parsed.host_str().map(str::to_string))
            .unwrap_or_else(|| "?".into());
        log::warn!(
            "[cache] чанк {start}-{end}: http {status} от {host}, окно url {:?}",
            crate::api::core::stream::url_window(url)
        );
        return Err(format!("http {status}"));
    }
    // 206 не гарантирует нужный кусок: заголовок сверяем, если он есть
    let exact = response
        .headers()
        .get("content-range")
        .and_then(|value| value.to_str().ok())
        .map_or(true, |value| {
            crate::api::core::stream::range_matches(value, start, end)
        });
    if !exact {
        return Err("сервер вернул чужой диапазон".into());
    }
    let bytes = tokio::time::timeout(RANGE_REQUEST_TIMEOUT, response.bytes())
        .await
        .map_err(|_| "таймаут тела чанка".to_string())?
        .map_err(|err| err.to_string())?;
    if bytes.len() as u64 != end - start + 1 {
        return Err(format!("чанк короче: {}", bytes.len()));
    }
    Ok(bytes)
}

fn range_total(value: &str) -> Option<u64> {
    value
        .rsplit_once('/')
        .and_then(|(_, total)| total.trim().parse::<u64>().ok())
        .filter(|total| *total > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_total_from_content_range() {
        assert_eq!(range_total("bytes 0-0/12345"), Some(12345));
        assert_eq!(range_total("bytes 0-0/*"), None);
        assert_eq!(range_total("garbage"), None);
    }

    #[test]
    fn retry_hint_is_read_from_error_text() {
        assert_eq!(
            retry_hint("HTTP 429 Too Many Requests retry=3"),
            Some(Duration::from_secs(3))
        );
        assert_eq!(retry_hint("HTTP 429 retry=600"), Some(Duration::from_secs(10)));
        assert_eq!(retry_hint("HTTP 500"), None);
    }

    #[test]
    fn key_with_method_none_is_not_encryption() {
        assert!(!encrypted("#EXTM3U\n#EXT-X-KEY:METHOD=NONE\nseg1.ts"));
        assert!(encrypted("#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"k\"\nseg1.ts"));
        assert!(!encrypted("#EXTM3U\nseg1.ts"));
        // ключ без method тоже считаем шифрованием: не угадываем, что он безвреден
        assert!(encrypted("#EXTM3U\n#EXT-X-KEY:URI=\"k\"\nseg1.ts"));
        assert!(encrypted("#EXTM3U\n#EXT-X-KEY:\nseg1.ts"));
    }

    #[test]
    fn locates_segment_by_extinf_timeline() {
        let durations = [1000, 2000, 3000];
        assert_eq!(locate_segment(&durations, Duration::ZERO), Some((0, Duration::ZERO)));
        assert_eq!(
            locate_segment(&durations, Duration::from_millis(999)),
            Some((0, Duration::from_millis(999)))
        );
        assert_eq!(
            locate_segment(&durations, Duration::from_millis(1000)),
            Some((1, Duration::ZERO))
        );
        assert_eq!(
            locate_segment(&durations, Duration::from_millis(3500)),
            Some((1, Duration::from_millis(500)))
        );
        assert_eq!(
            locate_segment(&durations, Duration::from_millis(5000)),
            Some((2, Duration::from_millis(2000)))
        );
        // конец трека не выбирает пустой остаток последнего сегмента
        assert_eq!(
            locate_segment(&durations, Duration::from_secs(60)),
            Some((2, Duration::from_millis(2999)))
        );
        assert_eq!(locate_segment(&[], Duration::ZERO), None);
        assert_eq!(locate_segment(&[1000, 0], Duration::ZERO), None);
    }

    #[test]
    fn variants_follow_quality_and_keep_fallbacks() {
        let master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=64000\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=320000\nhigh.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=128000\nmid.m3u8\n";
        let base = "https://cdn.example/list/master.m3u8";
        let best = variant_urls(master, base, Some(AudioQuality::Best));
        assert_eq!(
            best,
            vec![
                "https://cdn.example/list/high.m3u8",
                "https://cdn.example/list/mid.m3u8",
                "https://cdn.example/list/low.m3u8",
            ]
        );
        let low = variant_urls(master, base, Some(AudioQuality::Low));
        assert_eq!(low[0], "https://cdn.example/list/low.m3u8");
        assert_eq!(low.len(), 3);
        let medium = variant_urls(master, base, Some(AudioQuality::Medium));
        assert_eq!(medium[0], "https://cdn.example/list/mid.m3u8");
        let default = variant_urls(master, base, None);
        assert_eq!(default, best);
    }

    #[test]
    fn parses_segment_durations_with_urls() {
        let playlist = "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:2.5,\nseg1.m4s\n#EXTINF:3.0,\nhttps://cdn.example/seg2.m4s\n";
        let (init, segments, durations) =
            parse_m3u8(playlist, "https://cdn.example/list/master.m3u8");
        assert_eq!(init.as_deref(), Some("https://cdn.example/list/init.mp4"));
        assert_eq!(
            segments,
            vec![
                "https://cdn.example/list/seg1.m4s".to_string(),
                "https://cdn.example/seg2.m4s".to_string()
            ]
        );
        assert_eq!(durations, vec![2500, 3000]);
        assert_eq!(timeline_duration_ms(&durations), Some(5500));
    }

    #[tokio::test]
    async fn cancel_stops_before_network() {
        let client = crate::api::core::http::http();
        let error = download_ranged(&client, "http://127.0.0.1:1/", &|_| {}, &|| true, None)
            .await
            .unwrap_err();
        assert!(error.contains("отменена"));
    }

    #[tokio::test]
    async fn playlist_retries_fit_into_shared_deadline() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut seen = 0u32;
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let index = seen;
                seen += 1;
                tokio::spawn(async move {
                    let mut request = [0u8; 1024];
                    let _ = socket.read(&mut request).await;
                    if index < 2 {
                        tokio::time::sleep(Duration::from_secs(2)).await;
                        return;
                    }
                    let body = "#EXTM3U\n#EXTINF:1.0,\nseg.m4s\n";
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        let client = crate::api::core::http::http();
        let url = format!("http://{addr}/list.m3u8");
        let deadline = Instant::now() + Duration::from_secs(3);
        let body = fetch_text_with(&client, &client, &url, deadline, SEGMENT_ATTEMPTS)
            .await
            .unwrap();
        assert!(body.contains("seg.m4s"));
        server.abort();
    }
}

// отмена приходит из другого потока: будим ожидание сети, не дожидаясь чанка или таймаута
async fn until_cancelled(cancel: &(dyn Fn() -> bool + Send + Sync)) {
    while !cancel() {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

pub async fn download_progressive(
    client: &Client,
    url: &str,
    progress: &(dyn Fn(f64) + Send + Sync),
    cancel: &(dyn Fn() -> bool + Send + Sync),
) -> Result<(Bytes, Option<u64>), String> {
    if cancel() {
        return Err("загрузка отменена".into());
    }
    let resp = tokio::select! {
        result = send_ok(client, url) => result?,
        _ = until_cancelled(cancel) => return Err("загрузка отменена".into()),
    };
    let total = resp.content_length().unwrap_or(0);
    if total as u64 > MAX_DOWNLOAD_BYTES {
        return Err(format!("файл больше лимита: {total}"));
    }
    let mut buf = BytesMut::with_capacity(total.min(MAX_DOWNLOAD_BYTES) as usize);
    let mut body = resp.bytes_stream();
    loop {
        let chunk = tokio::select! {
            chunk = body.next() => chunk,
            _ = until_cancelled(cancel) => return Err("загрузка отменена".into()),
        };
        let Some(chunk) = chunk else {
            break;
        };
        if cancel() {
            return Err("загрузка отменена".into());
        }
        buf.extend_from_slice(&chunk.map_err(|e| format!("body: {e}"))?);
        if buf.len() as u64 > MAX_DOWNLOAD_BYTES {
            return Err(format!("файл больше лимита: {}", buf.len()));
        }
        if total > 0 {
            progress(buf.len() as f64 / total as f64);
        }
    }
    if buf.is_empty() {
        return Err("progressive download returned empty body".into());
    }
    // оборванное соединение без этой проверки навсегда оседает в кэше как целый трек
    if total > 0 && buf.len() as u64 != total {
        return Err(format!("progressive download обрезан: {}/{total}", buf.len()));
    }
    // у progressive длины в заголовках нет: считаем по размеру и битрейту снаружи
    Ok((buf.freeze(), None))
}

pub async fn download_hls_full(
    client: &Client,
    m3u8_url: &str,
    progress: &(dyn Fn(f64) + Send + Sync),
    cancel: &(dyn Fn() -> bool + Send + Sync),
) -> Result<(Bytes, Option<u64>), String> {
    let HlsPlaylist {
        init: init_url,
        segments: segment_urls,
        duration_ms,
        ..
    } = tokio::select! {
        result = prepare_hls(client, m3u8_url) => result?,
        _ = until_cancelled(cancel) => return Err("загрузка отменена".into()),
    };

    let mut buf = BytesMut::new();

    if let Some(init) = init_url {
        let data = tokio::select! {
            result = fetch_bytes_retry(client, &init) => result?,
            _ = until_cancelled(cancel) => return Err("загрузка отменена".into()),
        };
        if data.windows(4).any(|w| w == b"enca") {
            return Err("encrypted hls is not supported".into());
        }
        buf.extend_from_slice(&data);
        if buf.len() as u64 > MAX_DOWNLOAD_BYTES {
            return Err(format!("файл больше лимита: {}", buf.len()));
        }
    }

    let mut inflight: Vec<tokio::task::JoinHandle<Result<Bytes, String>>> = Vec::new();
    let mut next = 0usize;
    let mut fetched = 0usize;

    let fill = |inflight: &mut Vec<tokio::task::JoinHandle<Result<Bytes, String>>>,
                next: &mut usize| {
        while *next < segment_urls.len() && inflight.len() < HLS_PREFETCH_SEGMENTS {
            let c = client.clone();
            let u = segment_urls[*next].clone();
            inflight.push(tokio::spawn(async move { fetch_bytes_retry(&c, &u).await }));
            *next += 1;
        }
    };

    fill(&mut inflight, &mut next);

    while !inflight.is_empty() {
        let mut handle = inflight.remove(0);
        let joined = tokio::select! {
            result = &mut handle => result,
            _ = until_cancelled(cancel) => {
                handle.abort();
                for task in inflight.drain(..) {
                    task.abort();
                }
                return Err("загрузка отменена".into());
            }
        };
        match joined {
            Ok(Ok(chunk)) => {
                buf.extend_from_slice(&chunk);
                if buf.len() as u64 > MAX_DOWNLOAD_BYTES {
                    for task in inflight.drain(..) {
                        task.abort();
                    }
                    return Err(format!("файл больше лимита: {}", buf.len()));
                }
                fetched += 1;
                progress(fetched as f64 / segment_urls.len() as f64);
            }
            Ok(Err(e)) => {
                // остальные сегменты продолжают качаться, если их не остановить
                for task in inflight.drain(..) {
                    task.abort();
                }
                return Err(format!("segment download: {e}"));
            }
            Err(e) => {
                for task in inflight.drain(..) {
                    task.abort();
                }
                return Err(format!("segment task panic: {e}"));
            }
        }
        fill(&mut inflight, &mut next);
    }
    if cancel() {
        return Err("загрузка отменена".into());
    }

    Ok((buf.freeze(), duration_ms))
}

// разбор плейлиста отдельно от загрузки: чанковому режиму нужны только
// init и список сегментов, а качать он будет их сам
pub struct HlsPlaylist {
    pub init: Option<String>,
    pub segments: Vec<String>,
    // длительность каждого сегмента по порядку: по ней секунда переводится в номер сегмента
    pub segment_durations_ms: Vec<u64>,
    pub duration_ms: Option<u64>,
}

// куда внутри списка сегментов попадает секунда таймлайна: индекс и смещение от его начала
pub fn locate_segment(durations_ms: &[u64], target: Duration) -> Option<(usize, Duration)> {
    if durations_ms.is_empty() || durations_ms.iter().any(|duration| *duration == 0) {
        return None;
    }
    let target_ms = target.as_millis().min(u64::MAX as u128) as u64;
    let mut start = 0u64;
    for (index, duration) in durations_ms.iter().copied().enumerate() {
        let end = start.saturating_add(duration);
        if target_ms < end || index + 1 == durations_ms.len() {
            // конец трека не должен пропустить весь последний сегмент и оставить декодер пустым
            let offset = target_ms.saturating_sub(start).min(duration.saturating_sub(1));
            return Some((index, Duration::from_millis(offset)));
        }
        start = end;
    }
    None
}

// плейлист зашифрован только если ключ реально есть: строку с METHOD=NONE
// некоторые сервисы пишут всегда, и отказ на ней ломал бы обычный поток
fn encrypted(playlist: &str) -> bool {
    playlist.lines().map(str::trim).any(|line| {
        let Some(rest) = line.strip_prefix("#EXT-X-KEY:") else {
            return false;
        };
        let method = rest
            .split(',')
            .find_map(|part| part.trim().strip_prefix("METHOD="))
            .unwrap_or("");
        !method.eq_ignore_ascii_case("NONE")
    })
}

pub async fn prepare_hls(client: &Client, m3u8_url: &str) -> Result<HlsPlaylist, String> {
    prepare_hls_for_quality(client, m3u8_url, None).await
}

// streaming передает желаемое качество: medium/low сначала берут ближайший rendition,
// а при недоступной медиа-плейлисте пробуют остальные; полный кэш по умолчанию берет максимальный
pub async fn prepare_hls_for_quality(
    client: &Client,
    m3u8_url: &str,
    quality: Option<AudioQuality>,
) -> Result<HlsPlaylist, String> {
    let deadline = Instant::now() + PREPARE_TIMEOUT;
    let text = fetch_text(client, m3u8_url, deadline).await?;
    // сегменты в одном файле по байтовым диапазонам: без range на каждый сегмент
    // скачался бы весь файл целиком, поэтому честно отказываемся
    if text.contains("#EXT-X-BYTERANGE") {
        return Err("byterange hls is not supported".into());
    }
    if encrypted(&text) {
        return Err("encrypted hls is not supported".into());
    }
    let playlist = media_playlist(client, &text, m3u8_url, quality, deadline).await?;
    if playlist
        .init
        .iter()
        .chain(playlist.segments.iter())
        .any(|url| crate::api::core::guard::validate_media_url(url).is_err())
    {
        return Err("playlist содержит недопустимый url".into());
    }
    if playlist.segments.is_empty() {
        return Err("no segments found in m3u8".into());
    }
    Ok(playlist)
}

// сегмент hls: те же заголовки и повтор, что у полной загрузки;
// alt берется из снимка клиентов открытого потока, а не из нового поколения
pub(crate) async fn fetch_segment(
    client: &Client,
    alt: &Client,
    url: &str,
) -> Result<Bytes, String> {
    fetch_bytes_retry_with_alt(client, alt, url).await
}

async fn media_playlist(
    client: &Client,
    text: &str,
    base_url: &str,
    quality: Option<AudioQuality>,
    deadline: Instant,
) -> Result<HlsPlaylist, String> {
    if !text.contains("#EXT-X-STREAM-INF") {
        let (init, segments, segment_durations_ms) = parse_m3u8(text, base_url);
        let duration_ms = timeline_duration_ms(&segment_durations_ms);
        return Ok(HlsPlaylist {
            init,
            segments,
            segment_durations_ms,
            duration_ms,
        });
    }

    let variants = variant_urls(text, base_url, quality);
    if variants.is_empty() {
        return Err("master playlist without variants".into());
    }
    let mut last_error = "master playlist: no media playlist".to_string();
    for variant in variants {
        if crate::api::core::guard::validate_media_url(&variant).is_err() {
            last_error = "rendition url отклонен проверкой".into();
            continue;
        }
        let media = match fetch_text(client, &variant, deadline).await {
            Ok(media) => media,
            Err(err) => {
                log::warn!("[hls] rendition {} не открылся: {err}", host_of(&variant));
                last_error = err;
                continue;
            }
        };
        if media.contains("#EXT-X-BYTERANGE") {
            return Err("byterange hls is not supported".into());
        }
        if encrypted(&media) {
            return Err("encrypted hls is not supported".into());
        }
        let (init, segments, segment_durations_ms) = parse_m3u8(&media, &variant);
        if segments.is_empty() {
            last_error = "rendition without segments".into();
            continue;
        }
        let duration_ms = timeline_duration_ms(&segment_durations_ms);
        return Ok(HlsPlaylist {
            init,
            segments,
            segment_durations_ms,
            duration_ms,
        });
    }
    Err(last_error)
}

// сумма EXTINF: у fmp4 symphonia длину не отдает, а превью нужно показывать
fn timeline_duration_ms(durations_ms: &[u64]) -> Option<u64> {
    let found = durations_ms.iter().any(|duration| *duration > 0);
    found.then(|| durations_ms.iter().fold(0u64, |total, duration| total.saturating_add(*duration)))
}

async fn fetch_text(client: &Client, url: &str, deadline: Instant) -> Result<String, String> {
    let alt = crate::track_cache::http::shared().alt();
    fetch_text_with(client, &alt, url, deadline, SEGMENT_ATTEMPTS).await
}

async fn fetch_text_with(
    client: &Client,
    alt: &Client,
    url: &str,
    deadline: Instant,
    attempts: u32,
) -> Result<String, String> {
    let mut last = String::from("playlist: no attempts");
    let host = host_of(url);
    for attempt in 0..attempts {
        if attempt > 0 {
            let wait = retry_hint(&last)
                .unwrap_or(Duration::from_millis(200u64 << (attempt - 1)));
            if deadline.saturating_duration_since(Instant::now()) <= wait {
                last = "hls playlist: timeout".into();
                break;
            }
            tokio::time::sleep(wait).await;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            last = "hls playlist: timeout".into();
            break;
        }
        let step_timeout = PLAYLIST_TIMEOUT.min(left / (attempts - attempt));
        // повтор другим отпечатком: зависшее соединение первого клиента не должно съедать бюджет
        let client = if attempt % 2 == 1 {
            alt.clone()
        } else {
            client.clone()
        };
        let started = Instant::now();
        match tokio::time::timeout(step_timeout, fetch_text_once(&client, url)).await {
            Ok(Ok(text)) if !text.trim().is_empty() => {
                log::debug!(
                    "[hls] плейлист {host}: попытка {attempt}, {} байт за {:?}",
                    text.len(),
                    started.elapsed()
                );
                return Ok(text);
            }
            Ok(Ok(_)) => {
                log::debug!("[hls] плейлист {host}: попытка {attempt}, пустое тело за {:?}", started.elapsed());
                last = "playlist: empty body".into();
            }
            Ok(Err(e)) if !retryable(&e) => {
                log::debug!("[hls] плейлист {host}: попытка {attempt}, ошибка за {:?}", started.elapsed());
                return Err(e);
            }
            Ok(Err(e)) => {
                log::debug!("[hls] плейлист {host}: попытка {attempt}, ошибка за {:?}", started.elapsed());
                last = e;
            }
            Err(_) => {
                log::debug!("[hls] плейлист {host}: попытка {attempt}, таймаут {:?} за {:?}", step_timeout, started.elapsed());
                last = "hls playlist: timeout".into();
            }
        }
    }
    Err(last)
}

async fn fetch_text_once(client: &Client, url: &str) -> Result<String, String> {
    let resp = send_ok(client, url).await?;
    resp.text().await.map_err(|e| format!("body: {e}"))
}

async fn fetch_bytes_with_alt(
    client: &Client,
    alt: &Client,
    url: &str,
) -> Result<Bytes, String> {
    let resp = send_ok_with_alt(client, alt, url).await?;
    resp.bytes().await.map_err(|e| format!("body: {e}"))
}

// 404 и прочие 4xx не лечатся повтором, сеть и 5xx лечатся
fn retryable(err: &str) -> bool {
    crate::api::core::retry::retryable_message(err)
}

// сегменты мелкие, поэтому повтор с паузой дешевле, чем упавшая загрузка целиком
// в режиме builtin провайдер может резать длинные потоки media-хостов: размер куска
// определяет range_limit по хосту, а куски сегмента качаются параллельно
const BYPASS_RANGE_ATTEMPTS: u32 = 4;
const BYPASS_RANGE_CONNECTIONS: usize = 6;

async fn fetch_range_once(
    client: &Client,
    url: &str,
    start: u64,
    end: u64,
) -> Result<(Bytes, Option<u64>), String> {
    crate::api::core::guard::validate_media_url(url).map_err(|e| format!("url: {e}"))?;
    let step_timeout = if crate::bypass::is_bypass_active() {
        Duration::from_millis(2500)
    } else {
        RANGE_REQUEST_TIMEOUT
    };
    let response = tokio::time::timeout(
        step_timeout,
        client
            .get(url)
            .header("Range", format!("bytes={start}-{end}"))
            .send(),
    )
    .await
    .map_err(|_| "segment: timeout".to_string())?
    .map_err(|err| format!("segment: {err}"))?;
    let status = response.status().as_u16();
    if status == 200 {
        return Err("хост не поддержал range".into());
    }
    if status != 206 {
        return Err(format!("http {status}"));
    }
    let total = response
        .headers()
        .get("content-range")
        .and_then(|value| value.to_str().ok())
        .and_then(range_total);
    let expected = match total {
        Some(total) => end.min(total.saturating_sub(1)).saturating_add(1).saturating_sub(start),
        None => end - start + 1,
    };
    let bytes = tokio::time::timeout(step_timeout, response.bytes())
        .await
        .map_err(|_| "segment: timeout".to_string())?
        .map_err(|err| format!("segment: {err}"))?;
    if bytes.len() as u64 != expected {
        return Err(format!("чанк короче: {} из {}", bytes.len(), expected));
    }
    Ok((bytes, total))
}

async fn fetch_range_chunk(
    client: &Client,
    alt: &Client,
    url: &str,
    start: u64,
    end: u64,
) -> Result<(Bytes, Option<u64>), String> {
    let mut last = String::from("segment: no attempts");
    for attempt in 0..BYPASS_RANGE_ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(80 * attempt as u64)).await;
        }
        let c = if attempt % 2 == 1 {
            alt.clone()
        } else {
            client.clone()
        };
        match fetch_range_once(&c, url, start, end).await {
            Ok(value) => return Ok(value),
            Err(err) if !retryable(&err) => return Err(err),
            Err(err) => last = err,
        }
    }
    Err(last)
}

async fn fetch_bytes_ranged(
    client: &Client,
    alt: &Client,
    url: &str,
    chunk: u64,
) -> Result<Bytes, String> {
    let (first, total) = fetch_range_chunk(client, alt, url, 0, chunk - 1).await?;
    let Some(total) = total else {
        return Err("хост не сказал размер файла".into());
    };
    if first.len() as u64 == total {
        return Ok(first);
    }
    if total > MAX_DOWNLOAD_BYTES {
        return Err("segment: too large".into());
    }
    let count = total.div_ceil(chunk) as usize;
    let mut parts: Vec<Option<Bytes>> = vec![None; count];
    parts[0] = Some(first);
    let results: Vec<(usize, Result<Bytes, String>)> = futures::stream::iter(1..count)
        .map(|index| {
            let client = client.clone();
            let alt = alt.clone();
            let url = url.to_string();
            async move {
                let start = index as u64 * chunk;
                let end = (start + chunk - 1).min(total - 1);
                let result = fetch_range_chunk(&client, &alt, &url, start, end)
                    .await
                    .map(|(bytes, _)| bytes);
                (index, result)
            }
        })
        .buffer_unordered(BYPASS_RANGE_CONNECTIONS)
        .collect()
        .await;
    for (index, result) in results {
        match result {
            Ok(bytes) => parts[index] = Some(bytes),
            Err(err) => return Err(err),
        }
    }
    let mut out = BytesMut::with_capacity(total as usize);
    for part in parts {
        let Some(part) = part else {
            return Err("чанк не пришел".into());
        };
        out.extend_from_slice(&part);
    }
    if out.len() as u64 != total {
        return Err(format!("range download обрезан: {}/{total}", out.len()));
    }
    Ok(out.freeze())
}

// сегменты мелкие, поэтому повтор с паузой дешевле, чем упавшая загрузка целиком
pub(crate) async fn fetch_bytes_retry(client: &Client, url: &str) -> Result<Bytes, String> {
    let alt = crate::track_cache::http::shared().alt();
    fetch_bytes_retry_with_alt(client, &alt, url).await
}

async fn fetch_bytes_retry_with_alt(
    client: &Client,
    alt: &Client,
    url: &str,
) -> Result<Bytes, String> {
    if crate::track_cache::range_limit::applies(url) {
        match crate::track_cache::range_limit::plan(client, url).await {
            crate::track_cache::range_limit::RangeMode::Chunks(size) => {
                return fetch_bytes_ranged(client, alt, url, size).await;
            }
            crate::track_cache::range_limit::RangeMode::Normal => {}
        }
    }
    let mut last = String::from("segment: no attempts");
    let host = host_of(url);
    for attempt in 0..SEGMENT_ATTEMPTS {
        if attempt > 0 {
            let wait = retry_hint(&last)
                .unwrap_or(Duration::from_millis(200u64 << (attempt - 1)));
            tokio::time::sleep(wait).await;
        }
        // повторяем уже другим отпечатком: зависшее соединение первого
        // клиента не должно блокировать весь трек
        let client = if attempt == 0 {
            client.clone()
        } else {
            alt.clone()
        };
        let started = Instant::now();
        // зависший сегмент иначе держит читателя до общего таймаута клиента
        match tokio::time::timeout(SEGMENT_TIMEOUT, fetch_bytes_with_alt(&client, alt, url)).await {
            Ok(Ok(data)) if !data.is_empty() => {
                log::debug!(
                    "[hls] сегмент {host}: попытка {attempt}, {} байт за {:?}",
                    data.len(),
                    started.elapsed()
                );
                return Ok(data);
            }
            Ok(Ok(_)) => {
                log::debug!("[hls] сегмент {host}: попытка {attempt}, пустое тело за {:?}", started.elapsed());
                last = "segment: empty body".into();
            }
            Ok(Err(e)) if !retryable(&e) => {
                log::debug!("[hls] сегмент {host}: попытка {attempt}, ошибка за {:?}", started.elapsed());
                return Err(e);
            }
            Ok(Err(e)) => {
                log::debug!("[hls] сегмент {host}: попытка {attempt}, ошибка за {:?}", started.elapsed());
                last = e;
            }
            Err(_) => {
                log::debug!("[hls] сегмент {host}: попытка {attempt}, таймаут {:?} за {:?}", SEGMENT_TIMEOUT, started.elapsed());
                last = "segment: timeout".into();
            }
        }
    }
    Err(last)
}

fn host_of(url: &str) -> String {
    Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_else(|| "unknown".into())
}

// браузер тянет медиа как audio: остальные заголовки ставит профиль эмуляции
async fn media_get(client: &Client, url: &str) -> Result<Response, String> {
    crate::api::core::guard::validate_media_url(url).map_err(|e| format!("url: {e}"))?;
    client
        .get(url)
        .header("sec-fetch-site", "cross-site")
        .header("sec-fetch-dest", "audio")
        .header("sec-fetch-mode", "no-cors")
        .send()
        .await
        .map_err(|e| format!("request: {e}"))
}

// сервер может попросить подождать: Retry-After важнее нашей экспоненты
fn retry_hint(err: &str) -> Option<Duration> {
    let start = err.find("retry=")? + "retry=".len();
    let digits: String = err[start..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    let secs = digits.parse::<u64>().ok()?;
    Some(Duration::from_secs(secs.min(10)))
}

async fn send_ok(client: &Client, url: &str) -> Result<Response, String> {
    let alt = crate::track_cache::http::shared().alt();
    send_ok_with_alt(client, &alt, url).await
}

async fn send_ok_with_alt(
    client: &Client,
    alt: &Client,
    url: &str,
) -> Result<Response, String> {
    let resp = match media_get(client, url).await {
        Ok(resp) => resp,
        Err(err) => return Err(err),
    };
    let resp = if resp.status().as_u16() != 403 {
        resp
    } else {
        // 403 на sndcdn чаще отпечаток tls, чем прокси: второй профиль обходит проверку
        match media_get(alt, url).await {
            Ok(resp) => resp,
            Err(err) => return Err(err),
        }
    };
    let status = resp.status();
    if !status.is_success() {
        let hint = resp
            .headers()
            .get("retry-after")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<u64>().ok());
        return Err(match hint {
            Some(secs) => format!("HTTP {status} retry={secs}"),
            None => format!("HTTP {status}"),
        });
    }
    Ok(resp)
}

// variant_urls отдает все rendition в порядке предпочтения: best это максимальный
// битрейт, medium/low ближайший к целевому, остальные остаются запасными при отказе
fn variant_urls(playlist: &str, base: &str, quality: Option<AudioQuality>) -> Vec<String> {
    let mut variants: Vec<(u64, String)> = Vec::new();
    let mut pending_bw: Option<u64> = None;
    for line in playlist.lines().map(str::trim) {
        if let Some(rest) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            let bw = rest
                .split(',')
                .find_map(|p| p.trim().strip_prefix("BANDWIDTH="))
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            pending_bw = Some(bw);
        } else if !line.is_empty() && !line.starts_with('#') {
            let url = resolve_url(line, base);
            variants.push((pending_bw.take().unwrap_or(0), url));
        }
    }
    variants.sort_by(|(ba, _), (bb, _)| {
        let target = quality.filter(|q| *q != AudioQuality::Best);
        let da = target.map_or(0, |q| q.distance(Some((ba / 1000) as u32)));
        let db = target.map_or(0, |q| q.distance(Some((bb / 1000) as u32)));
        da.cmp(&db).then_with(|| bb.cmp(ba))
    });
    variants.into_iter().map(|(_, url)| url).collect()
}

fn parse_m3u8(content: &str, base_url: &str) -> (Option<String>, Vec<String>, Vec<u64>) {
    let base = Url::parse(base_url).unwrap_or_else(|_| Url::parse("https://localhost").unwrap());
    let mut init_url = None;
    let mut segments = Vec::new();
    let mut durations = Vec::new();
    let mut pending_duration = None;

    for line in content.lines() {
        let line = line.trim();
        if let Some(start) = line.find("#EXT-X-MAP:URI=\"") {
            let rest = &line[start + 16..];
            if let Some(end) = rest.find('"') {
                init_url = Some(resolve_url(&rest[..end], base.as_str()));
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            pending_duration = rest
                .split(',')
                .next()
                .and_then(|value| value.trim().parse::<f64>().ok())
                .filter(|seconds| seconds.is_finite() && *seconds > 0.0)
                .map(|seconds| (seconds * 1000.0).round() as u64);
            continue;
        }
        if line.starts_with('#') || line.is_empty() {
            continue;
        }
        segments.push(resolve_url(line, base.as_str()));
        durations.push(pending_duration.take().unwrap_or(0));
    }

    (init_url, segments, durations)
}

fn resolve_url(url: &str, base: &str) -> String {
    if url.starts_with("http://") || url.starts_with("https://") {
        return url.to_string();
    }
    Url::parse(base)
        .and_then(|b| b.join(url))
        .map(|u| u.to_string())
        .unwrap_or_else(|_| url.to_string())
}
