use crate::audio::engine::build_decoder;
use crate::audio::state::PlaybackSource;
use rodio::source::SeekError;
use rodio::{ChannelCount, SampleRate, Source};
use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

// голова: смотрим с начала файла, тишина бывает и в пару секунд
const HEAD_SCAN_MS: u64 = 4000;
// хвост: от ожидаемой длины назад плюс окно декодирования до конца файла
const TAIL_BACK_MS: u64 = 4000;
const TAIL_WINDOW_MS: u64 = 10_000;
const TAIL_ATTEMPTS: usize = 3;

// результат скана зависит только от файла, ожидаемой длины и порога:
// повторный старт того же трека не должен снова декодировать края
const TRIM_CACHE_LIMIT: usize = 64;
static TRIM_CACHE: OnceLock<Mutex<VecDeque<(String, Option<EdgeTrim>)>>> = OnceLock::new();

fn cache_key(source: &PlaybackSource, expected_ms: u32, silence: f32) -> Option<String> {
    let source_key = match source {
        PlaybackSource::File(path) => {
            let meta = std::fs::metadata(path).ok()?;
            let modified = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|duration| duration.as_nanos())
                .unwrap_or(0);
            format!("f:{}:{}:{modified}", path.display(), meta.len())
        }
        PlaybackSource::Chunked(_) => return None,
    };
    Some(format!("{source_key}:{expected_ms}:{}", silence.to_bits()))
}

pub fn scan_cached(source: &PlaybackSource, expected_ms: u32, silence: f32) -> Option<EdgeTrim> {
    let Some(key) = cache_key(source, expected_ms, silence) else {
        return scan(source, expected_ms, silence);
    };
    if let Ok(cache) = TRIM_CACHE.get_or_init(|| Mutex::new(VecDeque::new())).lock() {
        if let Some((_, cached)) = cache.iter().find(|(entry, _)| entry == &key) {
            return *cached;
        }
    }
    let result = scan(source, expected_ms, silence);
    if let Ok(mut cache) = TRIM_CACHE.get_or_init(|| Mutex::new(VecDeque::new())).lock() {
        cache.retain(|(entry, _)| entry != &key);
        cache.push_back((key, result));
        while cache.len() > TRIM_CACHE_LIMIT {
            cache.pop_front();
        }
    }
    result
}

// сила бесшовности 1..5 в порог тишины: слабо режет только почти цифровой ноль,
// сильно срезает и тихие затухания
pub fn silence_threshold(strength: u8) -> f32 {
    let db = match strength {
        0 | 1 => -70.0,
        2 => -58.0,
        3 => -45.0,
        4 => -36.0,
        _ => -27.0,
    };
    10f32.powf(db / 20.0)
}

// окно целиком тише порога на 10 дБ значит трек просто тихий, такие края не режем
fn loud_enough(silence: f32) -> f32 {
    (silence * 3.16).max(0.01)
}

// тишина по краям файла: priming и паддинг кодека, из за нее стык звучит как пауза
#[derive(Clone, Copy, Debug)]
pub struct EdgeTrim {
    pub head: u64,
    pub tail: u64,
    pub total: u64,
}

impl EdgeTrim {
    pub fn is_noop(&self) -> bool {
        self.head == 0 && self.tail == 0
    }

    pub fn keep(&self) -> u64 {
        self.total.saturating_sub(self.head).saturating_sub(self.tail)
    }
}

// голова считается с начала, хвост от ожидаемой длины назад.
// total берется по факту декодирования, поэтому мелкая ошибка метаданных не важна
pub fn scan(source: &PlaybackSource, expected_ms: u32, silence: f32) -> Option<EdgeTrim> {
    // чанковый поток нельзя сканировать целиком: это снова ждало бы весь трек
    if matches!(source, PlaybackSource::Chunked(_)) {
        return None;
    }
    // у части треков фронт не знает длину: берем ее из метаданных рядом с файлом
    let expected_ms = match (expected_ms, source) {
        (0, PlaybackSource::File(path)) => crate::track_cache::cached_duration_ms(path)?,
        (0, _) => return None,
        (ms, _) => ms,
    };
    if expected_ms == 0 {
        return None;
    }

    let head_decoder = build_decoder(source.clone()).ok()?;
    let rate = head_decoder.sample_rate().get() as u64 * head_decoder.channels().get() as u64;
    if rate == 0 {
        return None;
    }

    let head_limit = (rate * HEAD_SCAN_MS / 1000) as usize;
    let mut head_first: Option<u64> = None;
    let mut head_peak = 0f32;
    for (idx, sample) in head_decoder.take(head_limit).enumerate() {
        let level = sample.abs();
        head_peak = head_peak.max(level);
        if head_first.is_none() && level > silence {
            head_first = Some(idx as u64);
        }
    }
    // весь замер тише порога или тишина дольше окна: голову не трогаем
    let head = match head_first {
        Some(pos) if head_peak >= loud_enough(silence) => pos,
        _ => 0,
    };

    // хвост: идем от ожидаемой длины назад, если до конца файла не дошли, сдвигаемся ближе
    let window = (rate * TAIL_WINDOW_MS / 1000) as usize;
    let mut seek_ms = (expected_ms as u64).saturating_sub(TAIL_BACK_MS);
    let mut tail_found: Option<(u64, u64)> = None;
    for _ in 0..TAIL_ATTEMPTS {
        let mut decoder = build_decoder(source.clone()).ok()?;
        decoder.try_seek(Duration::from_millis(seek_ms)).ok()?;
        let seek_samples = rate * seek_ms / 1000;
        let mut decoded = 0u64;
        let mut last_loud = 0u64;
        let mut peak = 0f32;
        for sample in decoder.take(window) {
            let level = sample.abs();
            peak = peak.max(level);
            if level > silence {
                last_loud = decoded;
            }
            decoded += 1;
        }
        if decoded as usize >= window {
            // до конца файла не дошли: окно стояло далеко от конца
            seek_ms += decoded * 1000 / rate - TAIL_BACK_MS;
            continue;
        }
        // пустое или целиком тихое окно: не режем
        if decoded == 0 || peak < loud_enough(silence) {
            return None;
        }
        let total = seek_samples + decoded;
        let total_ms = total * 1000 / rate;
        // файл короче метаданных или заметно длиннее: скан не доверяем
        if total_ms + 2000 < expected_ms as u64 || total_ms > expected_ms as u64 + 15_000 {
            return None;
        }
        tail_found = Some((total, decoded - 1 - last_loud));
        break;
    }
    let (total, tail) = tail_found?;

    let trim = EdgeTrim { head, tail, total };
    // слишком короткий остаток значит ошибку скана, лучше не резать
    if trim.keep() < rate / 2 {
        return None;
    }
    Some(trim)
}

// источник с отрезанной тишиной: seek смещается на голову, конец на хвост
pub struct TrimSource<S> {
    inner: S,
    head: u64,
    keep: u64,
    // 2 мс на конце гасят щелчок, длина здесь известна точно
    fade: u64,
    pos: u64,
}

impl<S> TrimSource<S>
where
    S: Source,
{
    pub fn new(inner: S, trim: EdgeTrim) -> Self {
        let rate = inner.sample_rate().get() as u64 * inner.channels().get() as u64;
        Self {
            inner,
            head: trim.head,
            keep: trim.keep(),
            fade: (rate * 2 / 1000).max(1),
            pos: 0,
        }
    }

    fn rate(&self) -> u64 {
        self.inner.sample_rate().get() as u64 * self.inner.channels().get() as u64
    }
}

impl<S> Iterator for TrimSource<S>
where
    S: Source,
{
    type Item = f32;

    fn next(&mut self) -> Option<f32> {
        while self.pos < self.head {
            self.inner.next()?;
            self.pos += 1;
        }
        if self.pos >= self.head + self.keep {
            return None;
        }
        let sample = self.inner.next()?;
        self.pos += 1;
        let left = self.head + self.keep - self.pos;
        if left < self.fade {
            return Some(sample * (left as f32 / self.fade as f32));
        }
        Some(sample)
    }
}

impl<S> Source for TrimSource<S>
where
    S: Source,
{
    fn current_span_len(&self) -> Option<usize> {
        None
    }

    fn channels(&self) -> ChannelCount {
        self.inner.channels()
    }

    fn sample_rate(&self) -> SampleRate {
        self.inner.sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        let rate = self.rate();
        if rate == 0 {
            return None;
        }
        Some(Duration::from_secs_f64(self.keep as f64 / rate as f64))
    }

    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        let rate = self.rate();
        if rate == 0 {
            return self.inner.try_seek(pos);
        }
        let offset = self.head as f64 / rate as f64;
        self.inner
            .try_seek(Duration::from_secs_f64(pos.as_secs_f64() + offset))?;
        self.pos = self.head + (pos.as_secs_f64() * rate as f64) as u64;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::buffer::SamplesBuffer;
    use rodio::nz;

    // 1000 кадров: 200 тишины, 600 звука, 200 тишины
    fn buffer() -> SamplesBuffer {
        let mut data = Vec::with_capacity(2000);
        for frame in 0..1000 {
            let value = if (200..800).contains(&frame) { 0.5 } else { 0.0 };
            data.push(value);
            data.push(value);
        }
        SamplesBuffer::new(nz!(2), nz!(44_100), data)
    }

    #[test]
    fn trim_source_cuts_silence_edges() {
        let trim = EdgeTrim {
            head: 400,
            tail: 400,
            total: 2000,
        };
        let out: Vec<f32> = TrimSource::new(buffer(), trim).collect();
        assert_eq!(out.len(), 1200);
        // 2 мс на конце уходят в ноль плавно, до них ровно звук
        let fade = 88_200 * 2 / 1000;
        assert!(out[..out.len() - fade].iter().all(|s| (*s - 0.5).abs() < 1e-6));
        assert!(out[out.len() - 1].abs() < 0.01);
        assert!(out.iter().all(|s| s.abs() <= 0.5 + 1e-6));
    }

    #[test]
    fn trim_source_keeps_everything_without_trim() {
        let trim = EdgeTrim {
            head: 0,
            tail: 0,
            total: 2000,
        };
        let out: Vec<f32> = TrimSource::new(buffer(), trim).collect();
        assert_eq!(out.len(), 2000);
    }

    // реальный файл проверяется вручную: AETHER_TRIM_SAMPLE=путь AETHER_TRIM_MS=длина
    #[test]
    fn scan_cached_file() {
        let Ok(path) = std::env::var("AETHER_TRIM_SAMPLE") else {
            return;
        };
        let ms = std::env::var("AETHER_TRIM_MS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        let strength = std::env::var("AETHER_TRIM_STRENGTH")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(3);
        let trim = scan(
            &PlaybackSource::File(std::path::PathBuf::from(path)),
            ms,
            silence_threshold(strength),
        )
        .expect("scan");
        log::info!("{trim:?}");
        assert!(trim.head > 0);
        assert!(trim.total > trim.head + trim.tail);
    }
}
