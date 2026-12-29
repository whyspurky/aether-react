// постоянный частичный кэш chunked-потоков: файл данных и манифест на
// трек, источник и качество. подписанные url не храним, только отпечаток формата

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::api::core::quality::AudioQuality;
use crate::api::core::source::Source;
use crate::track_cache::spool::Spool;

const VERSION: u32 = 1;
// отдельный потолок частичных данных: освобождается по lru, активные потоки не трогаем
const LIMIT_BYTES: u64 = 256 * 1024 * 1024;
const MAX_AGE: Duration = Duration::from_secs(14 * 86_400);

static ROOT: OnceLock<PathBuf> = OnceLock::new();
static ACTIVE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
// ключи, которые удалили явно: старый поток не должен воскресить манифест
static REMOVED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

#[derive(Serialize, Deserialize, Clone)]
struct Manifest {
    version: u32,
    kind: String,
    fingerprint: String,
    #[serde(default)]
    ranges: Vec<(u64, u64)>,
    #[serde(default)]
    slots: Vec<Option<(u64, u64)>>,
    // размер ranged-файла и таймлайн hls: по ним считается прогресс для ui
    #[serde(default)]
    total: Option<u64>,
    #[serde(default)]
    durations_ms: Vec<u64>,
    #[serde(default)]
    duration_ms: Option<u64>,
    created_at: u64,
    last_used: u64,
}

enum Layout {
    Ranged { total: u64 },
    Hls { count: usize },
}

struct ManifestMeta {
    total: Option<u64>,
    durations_ms: Vec<u64>,
    duration_ms: Option<u64>,
}

pub(crate) struct PartialFile {
    stem: String,
    manifest_path: PathBuf,
    tmp_path: PathBuf,
    kind: &'static str,
    fingerprint: String,
    total: Option<u64>,
    durations_ms: Vec<u64>,
    duration_ms: Option<u64>,
    created_at: u64,
    commit_lock: Mutex<()>,
}

impl Drop for PartialFile {
    fn drop(&mut self) {
        if let Some(active) = ACTIVE.get() {
            if let Ok(mut set) = active.lock() {
                set.remove(&self.stem);
            }
        }
        if is_removed(&self.stem) {
            let _ = fs::remove_file(&self.manifest_path);
            let _ = fs::remove_file(&self.tmp_path);
            let _ = fs::remove_file(self.manifest_path.with_extension("data"));
        }
    }
}

impl PartialFile {
    // снимок диапазонов берется под локом коммита: два поколения hls не могут
    // записать старый манифест после нового
    pub(crate) fn commit_ranges<F>(&self, spool: &Spool, ranges: F)
    where
        F: FnOnce() -> Vec<(u64, u64)>,
    {
        if is_removed(&self.stem) {
            return;
        }
        let Ok(_guard) = self.commit_lock.lock() else {
            return;
        };
        let ranges = ranges();
        if let Err(err) = spool.sync() {
            log::warn!("[chunked] partial {}: sync: {err}", self.stem);
            return;
        }
        let manifest = Manifest {
            version: VERSION,
            kind: self.kind.to_string(),
            fingerprint: self.fingerprint.clone(),
            ranges,
            slots: Vec::new(),
            total: self.total,
            durations_ms: self.durations_ms.clone(),
            duration_ms: self.duration_ms,
            created_at: self.created_at,
            last_used: now_secs(),
        };
        self.publish(&manifest);
    }

    pub(crate) fn commit_slots<F>(&self, spool: &Spool, slots: F)
    where
        F: FnOnce() -> Vec<Option<(u64, u64)>>,
    {
        if is_removed(&self.stem) {
            return;
        }
        let Ok(_guard) = self.commit_lock.lock() else {
            return;
        };
        let slots = slots();
        if let Err(err) = spool.sync() {
            log::warn!("[chunked] partial {}: sync: {err}", self.stem);
            return;
        }
        let manifest = Manifest {
            version: VERSION,
            kind: self.kind.to_string(),
            fingerprint: self.fingerprint.clone(),
            ranges: Vec::new(),
            slots,
            total: self.total,
            durations_ms: self.durations_ms.clone(),
            duration_ms: self.duration_ms,
            created_at: self.created_at,
            last_used: now_secs(),
        };
        self.publish(&manifest);
    }

    fn publish(&self, manifest: &Manifest) {
        if is_removed(&self.stem) {
            return;
        }
        let Ok(raw) = serde_json::to_vec(manifest) else {
            return;
        };
        let result = (|| -> std::io::Result<()> {
            let mut file = File::create(&self.tmp_path)?;
            file.write_all(&raw)?;
            file.sync_all()?;
            drop(file);
            if is_removed(&self.stem) {
                return Err(std::io::Error::other("partial removed"));
            }
            replace(&self.tmp_path, &self.manifest_path)
        })();
        if let Err(err) = result {
            let _ = fs::remove_file(&self.tmp_path);
            log::warn!("[chunked] partial {}: манифест не записан: {err}", self.stem);
        }
    }
}

// на windows rename поверх существующего файла может не сработать: между
// удалением и rename манифеста нет, это безопасно, данные без манифеста не примутся
fn replace(from: &Path, to: &Path) -> std::io::Result<()> {
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(_) => {
            let _ = fs::remove_file(to);
            fs::rename(from, to)
        }
    }
}

pub(crate) struct RangedInit {
    pub file: Arc<PartialFile>,
    pub spool: Spool,
    pub ranges: Vec<(u64, u64)>,
}

pub(crate) struct HlsInit {
    pub file: Arc<PartialFile>,
    pub spool: Spool,
    pub slots: Vec<Option<(u64, u64)>>,
    pub next_offset: u64,
}

pub(crate) fn init(cache_root: &Path) {
    let dir = cache_root.join("partial");
    match fs::create_dir_all(&dir) {
        Ok(()) => {
            let _ = ROOT.set(dir);
        }
        Err(err) => log::warn!("[chunked] partial: каталог не создан: {err}"),
    }
}

fn active_set() -> &'static Mutex<HashSet<String>> {
    ACTIVE.get_or_init(|| Mutex::new(HashSet::new()))
}

fn removed_set() -> &'static Mutex<HashSet<String>> {
    REMOVED.get_or_init(|| Mutex::new(HashSet::new()))
}

fn is_active(stem: &str) -> bool {
    match active_set().lock() {
        Ok(set) => set.contains(stem),
        Err(_) => true,
    }
}

fn is_removed(stem: &str) -> bool {
    match removed_set().lock() {
        Ok(set) => set.contains(stem),
        Err(_) => true,
    }
}

struct ActiveGuard {
    stem: String,
    armed: bool,
}

impl ActiveGuard {
    fn disarm(mut self) {
        self.armed = false;
    }
}

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Ok(mut set) = active_set().lock() {
            set.remove(&self.stem);
        }
    }
}

fn reserve(stem: &str) -> Option<ActiveGuard> {
    let mut set = active_set()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if !set.insert(stem.to_string()) {
        return None;
    }
    Some(ActiveGuard {
        stem: stem.to_string(),
        armed: true,
    })
}

fn key_stem(source: Source, track_id: u64, quality: AudioQuality) -> String {
    format!("{}-{}-{}", source.as_str(), track_id, quality.label())
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

fn touch(path: &Path) {
    if let Ok(file) = OpenOptions::new().write(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

fn read_manifest(path: &Path) -> Option<Manifest> {
    let raw = fs::read(path).ok()?;
    serde_json::from_slice(&raw).ok()
}

fn validate(manifest: &Manifest, layout: &Layout, data_len: u64) -> bool {
    match layout {
        Layout::Ranged { total } => {
            if manifest.slots.iter().any(Option::is_some) {
                return false;
            }
            let mut prev_end = 0u64;
            for &(start, end) in &manifest.ranges {
                if start >= end || end > *total || start < prev_end || end > data_len {
                    return false;
                }
                prev_end = end;
            }
            true
        }
        Layout::Hls { count } => {
            if !manifest.ranges.is_empty() || manifest.slots.len() > count + 1 {
                return false;
            }
            let mut spans: Vec<(u64, u64)> = Vec::new();
            for slot in &manifest.slots {
                let Some((offset, len)) = *slot else {
                    continue;
                };
                let Some(end) = offset.checked_add(len) else {
                    return false;
                };
                if end > data_len {
                    return false;
                }
                if len > 0 {
                    spans.push((offset, end));
                }
            }
            spans.sort_unstable();
            spans.windows(2).all(|pair| pair[0].1 <= pair[1].0)
        }
    }
}

fn prepare(
    root: &Path,
    source: Source,
    track_id: u64,
    quality: AudioQuality,
    kind: &'static str,
    fingerprint: &str,
    layout: &Layout,
    meta: ManifestMeta,
) -> Option<(Arc<PartialFile>, Spool, Option<Manifest>)> {
    let stem = key_stem(source, track_id, quality);
    // активный ключ не трогаем: файл может читать или писать живой поток
    let guard = reserve(&stem)?;
    if fs::create_dir_all(root).is_err() {
        return None;
    }
    enforce_at(root, LIMIT_BYTES, MAX_AGE);

    let manifest_path = root.join(format!("{stem}.json"));
    let tmp_path = root.join(format!("{stem}.json.tmp"));
    let data_path = root.join(format!("{stem}.data"));

    let data_len = fs::metadata(&data_path).map(|meta| meta.len()).unwrap_or(0);
    let existing = read_manifest(&manifest_path)
        .filter(|m| m.version == VERSION && m.kind == kind && m.fingerprint == fingerprint)
        .filter(|m| validate(m, layout, data_len));

    let (created_at, manifest) = if let Some(manifest) = existing {
        touch(&manifest_path);
        (manifest.created_at, Some(manifest))
    } else {
        // формат другой или манифест испорчен: старые байты не смешиваем с новыми
        let _ = fs::remove_file(&manifest_path);
        let _ = fs::remove_file(&tmp_path);
        (now_secs(), None)
    };
    let truncate = manifest.is_none();
    let spool = match Spool::persistent(&data_path, truncate) {
        Ok(spool) => spool,
        Err(err) => {
            log::warn!("[chunked] partial {stem}: файл не открылся: {err}");
            finish(&manifest_path, &data_path, &tmp_path);
            return None;
        }
    };
    let file = Arc::new(PartialFile {
        stem: stem.clone(),
        manifest_path,
        tmp_path,
        kind,
        fingerprint: fingerprint.to_string(),
        total: meta.total,
        durations_ms: meta.durations_ms,
        duration_ms: meta.duration_ms,
        created_at,
        commit_lock: Mutex::new(()),
    });
    guard.disarm();
    if let Ok(mut set) = removed_set().lock() {
        set.remove(&stem);
    }
    Some((file, spool, manifest))
}

// новый поток затирает хвост прерванной записи: байтов без манифеста нет
fn finish(manifest_path: &Path, data_path: &Path, tmp_path: &Path) {
    let _ = fs::remove_file(manifest_path);
    let _ = fs::remove_file(tmp_path);
    let _ = fs::remove_file(data_path);
}

pub(crate) fn begin_ranged(
    source: Source,
    track_id: u64,
    quality: AudioQuality,
    fingerprint: String,
    total: u64,
) -> Option<RangedInit> {
    let root = ROOT.get()?;
    begin_ranged_at(root, source, track_id, quality, fingerprint, total)
}

pub(crate) fn begin_ranged_at(
    root: &Path,
    source: Source,
    track_id: u64,
    quality: AudioQuality,
    fingerprint: String,
    total: u64,
) -> Option<RangedInit> {
    let layout = Layout::Ranged { total };
    let (file, spool, manifest) = prepare(
        root,
        source,
        track_id,
        quality,
        "ranged",
        &fingerprint,
        &layout,
        ManifestMeta {
            total: Some(total),
            durations_ms: Vec::new(),
            duration_ms: None,
        },
    )?;
    let ranges = manifest.map(|m| m.ranges).unwrap_or_default();
    Some(RangedInit {
        file,
        spool,
        ranges,
    })
}

pub(crate) fn begin_hls(
    source: Source,
    track_id: u64,
    quality: AudioQuality,
    fingerprint: String,
    count: usize,
    durations_ms: Vec<u64>,
    duration_ms: Option<u64>,
) -> Option<HlsInit> {
    let root = ROOT.get()?;
    begin_hls_at(
        root,
        source,
        track_id,
        quality,
        fingerprint,
        count,
        durations_ms,
        duration_ms,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn begin_hls_at(
    root: &Path,
    source: Source,
    track_id: u64,
    quality: AudioQuality,
    fingerprint: String,
    count: usize,
    durations_ms: Vec<u64>,
    duration_ms: Option<u64>,
) -> Option<HlsInit> {
    let layout = Layout::Hls { count };
    let (file, spool, manifest) = prepare(
        root,
        source,
        track_id,
        quality,
        "hls",
        &fingerprint,
        &layout,
        ManifestMeta {
            total: None,
            durations_ms,
            duration_ms,
        },
    )?;
    let mut slots = manifest.map(|m| m.slots).unwrap_or_default();
    slots.resize(count + 1, None);
    let next_offset = slots
        .iter()
        .flatten()
        .map(|(offset, len)| offset.saturating_add(*len))
        .max()
        .unwrap_or(0);
    if spool.set_len(next_offset).is_err() {
        return None;
    }
    Some(HlsInit {
        file,
        spool,
        slots,
        next_offset,
    })
}

pub(crate) fn cleanup() {
    if let Some(root) = ROOT.get() {
        enforce_at(root, LIMIT_BYTES, MAX_AGE);
    }
}

// снимок частичного прогресса для фронта: доли таймлайна, как в track:buffer-progress
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartialProgress {
    pub track_id: u64,
    pub source: String,
    pub quality: String,
    pub progress: f64,
    pub ranges: Vec<[f64; 2]>,
}

pub(crate) fn progress_list() -> Vec<PartialProgress> {
    ROOT.get()
        .map(|root| progress_list_at(root))
        .unwrap_or_default()
}

fn progress_list_at(root: &Path) -> Vec<PartialProgress> {
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let Some(stem) = name.strip_suffix(".json") else {
            continue;
        };
        let Some(manifest) = read_manifest(&path) else {
            continue;
        };
        if manifest.version != VERSION || manifest.fingerprint.is_empty() {
            continue;
        }
        let data = root.join(format!("{stem}.data"));
        let Ok(meta) = fs::metadata(&data) else {
            continue;
        };
        let valid = match manifest.kind.as_str() {
            "ranged" => manifest.total.is_some_and(|total| {
                validate(&manifest, &Layout::Ranged { total }, meta.len())
            }),
            "hls" => {
                let count = manifest
                    .slots
                    .len()
                    .saturating_sub(1)
                    .max(manifest.durations_ms.len());
                validate(&manifest, &Layout::Hls { count }, meta.len())
            }
            _ => false,
        };
        if !valid {
            continue;
        }
        let Some((progress, ranges)) = progress_of(&manifest) else {
            continue;
        };
        if progress <= 0.0 {
            continue;
        }
        let mut parts = stem.split('-');
        let source = parts.next().unwrap_or("").to_string();
        let Some(track_id) = parts.next().and_then(|value| value.parse::<u64>().ok()) else {
            continue;
        };
        let quality = parts.next().unwrap_or("").to_string();
        out.push(PartialProgress {
            track_id,
            source,
            quality,
            progress,
            ranges,
        });
    }
    out.sort_by_key(|entry| entry.track_id);
    out
}

fn progress_of(manifest: &Manifest) -> Option<(f64, Vec<[f64; 2]>)> {
    match manifest.kind.as_str() {
        "ranged" => {
            let total = manifest.total.filter(|total| *total > 0)?;
            let ranges: Vec<[f64; 2]> = manifest
                .ranges
                .iter()
                .map(|(start, end)| {
                    [
                        (*start as f64 / total as f64).clamp(0.0, 1.0),
                        (*end as f64 / total as f64).clamp(0.0, 1.0),
                    ]
                })
                .collect();
            Some((coverage(&ranges), ranges))
        }
        "hls" => {
            if manifest.durations_ms.is_empty() {
                return None;
            }
            let count = manifest.durations_ms.len();
            let mut ranges = Vec::new();
            let mut start: Option<usize> = None;
            for index in 0..count {
                let ready = manifest
                    .slots
                    .get(index + 1)
                    .is_some_and(Option::is_some);
                match (start, ready) {
                    (None, true) => start = Some(index),
                    (Some(from), false) => {
                        if let Some(range) = hls_fraction(&manifest.durations_ms, from, index) {
                            ranges.push(range);
                        }
                        start = None;
                    }
                    _ => {}
                }
            }
            if let Some(from) = start {
                if let Some(range) = hls_fraction(&manifest.durations_ms, from, count) {
                    ranges.push(range);
                }
            }
            Some((coverage(&ranges), ranges))
        }
        _ => None,
    }
}

fn coverage(ranges: &[[f64; 2]]) -> f64 {
    ranges
        .iter()
        .map(|range| (range[1] - range[0]).max(0.0))
        .sum::<f64>()
        .clamp(0.0, 1.0)
}

// те же доли по EXTINF, что отдаёт HlsSession::snapshot живым событиям
fn hls_fraction(durations: &[u64], from: usize, to: usize) -> Option<[f64; 2]> {
    if durations.is_empty() || to <= from {
        return None;
    }
    let total: u64 = durations
        .iter()
        .fold(0u64, |total, duration| total.saturating_add(*duration));
    if total == 0 {
        return None;
    }
    let end = to.min(durations.len());
    let start = from.min(end);
    let start_ms = durations[..start]
        .iter()
        .fold(0u64, |total, duration| total.saturating_add(*duration));
    let end_ms = durations[start..end]
        .iter()
        .fold(start_ms, |total, duration| total.saturating_add(*duration));
    Some([
        (start_ms.min(total) as f64 / total as f64).clamp(0.0, 1.0),
        (end_ms.min(total) as f64 / total as f64).clamp(0.0, 1.0),
    ])
}

// отдельный потолок и срок жизни частичных данных; активные потоки не вытесняем.
// shortcut: один процесс на каталог, кросс-процессный доступ не различаем,
// вернуться к файловым локам, если появится запуск второго экземпляра
fn enforce_at(root: &Path, limit: u64, max_age: Duration) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut manifests: Vec<(String, PathBuf, PathBuf, u64, SystemTime)> = Vec::new();
    let mut known: HashSet<String> = HashSet::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let Some(stem) = name.strip_suffix(".json") else {
            continue;
        };
        known.insert(stem.to_string());
        if is_active(stem) {
            continue;
        }
        let data = root.join(format!("{stem}.data"));
        let Ok(meta) = fs::metadata(&data) else {
            let _ = fs::remove_file(&path);
            known.remove(stem);
            continue;
        };
        // давность по манифесту: его трогает открытие записи, а не файл данных
        let used = fs::metadata(&path)
            .and_then(|manifest| manifest.modified())
            .unwrap_or(UNIX_EPOCH);
        manifests.push((stem.to_string(), path, data, meta.len(), used));
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if let Some(stem) = name.strip_suffix(".data") {
            if !known.contains(stem) && !is_active(stem) {
                let _ = fs::remove_file(&path);
            }
        } else if let Some(stem) = name.strip_suffix(".json.tmp") {
            if !is_active(stem) {
                let _ = fs::remove_file(&path);
            }
        }
    }
    let now = SystemTime::now();
    let mut total: u64 = manifests.iter().map(|(_, _, _, size, _)| *size).sum();
    manifests.sort_by_key(|(_, _, _, _, used)| *used);
    for (stem, manifest, data, size, used) in manifests {
        let too_old = now
            .duration_since(used)
            .map(|age| age > max_age)
            .unwrap_or(false);
        if total <= limit && !too_old {
            break;
        }
        if let Ok(mut set) = removed_set().lock() {
            set.insert(stem);
        }
        let _ = fs::remove_file(&manifest);
        let _ = fs::remove_file(&data);
        total = total.saturating_sub(size);
    }
}

// полный кэш сохранился: частичные данные того же трека и качества больше не нужны
pub(crate) fn remove_track(track_id: u64, quality: Option<AudioQuality>) -> bool {
    let Some(root) = ROOT.get() else {
        return false;
    };
    remove_track_at(root, track_id, quality)
}

fn remove_track_at(root: &Path, track_id: u64, quality: Option<AudioQuality>) -> bool {
    let Ok(entries) = fs::read_dir(root) else {
        return false;
    };
    let mut stems: HashSet<String> = HashSet::new();
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let stem = name
            .strip_suffix(".json")
            .or_else(|| name.strip_suffix(".json.tmp"))
            .or_else(|| name.strip_suffix(".data"));
        if let Some(stem) = stem {
            stems.insert(stem.to_string());
        }
    }
    let mut removed = false;
    let expected_source = Source::from_track_id(track_id).as_str();
    for stem in stems {
        let mut parts = stem.split('-');
        let source = parts.next();
        let Some(id) = parts.next().and_then(|value| value.parse::<u64>().ok()) else {
            continue;
        };
        let quality_label = parts.next();
        if source != Some(expected_source) || id != track_id {
            continue;
        }
        if let Some(want) = quality {
            if quality_label != Some(want.label()) {
                continue;
            }
        }
        if let Ok(mut set) = removed_set().lock() {
            set.insert(stem.clone());
        }
        if !is_active(&stem) {
            let _ = fs::remove_file(root.join(format!("{stem}.json")));
            let _ = fs::remove_file(root.join(format!("{stem}.json.tmp")));
            let _ = fs::remove_file(root.join(format!("{stem}.data")));
        }
        removed = true;
    }
    removed
}

// ручная очистка кэша не трогает записи, которые прямо сейчас читает поток
pub(crate) fn clear_inactive() {
    if let Some(root) = ROOT.get() {
        clear_inactive_at(root);
    }
}

fn clear_inactive_at(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let stem = name
            .strip_suffix(".json")
            .or_else(|| name.strip_suffix(".json.tmp"))
            .or_else(|| name.strip_suffix(".data"));
        let Some(stem) = stem else {
            continue;
        };
        if is_active(stem) {
            // активному потоку не даём снова опубликовать манифест; файлы уберёт
            // PartialFile::drop после закрытия spool
            if let Ok(mut set) = removed_set().lock() {
                set.insert(stem.to_string());
            }
            continue;
        }
        if let Ok(mut set) = removed_set().lock() {
            set.insert(stem.to_string());
        }
        let _ = fs::remove_file(&path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Seek, SeekFrom, Write};
    use std::time::Instant;

    fn test_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "aether-partial-{name}-{}-{}",
            std::process::id(),
            now_secs()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).expect("create test root");
        root
    }

    fn bytes(seed: u8, len: usize) -> Vec<u8> {
        (0..len).map(|i| seed.wrapping_add(i as u8)).collect()
    }

    fn read_exact(spool: &Spool, at: u64, len: usize) -> Vec<u8> {
        let mut out = vec![0u8; len];
        spool.read(at, &mut out).expect("read spool");
        out
    }

    #[test]
    fn ranged_roundtrip_survives_restart() {
        let root = test_root("ranged");
        let first = begin_ranged_at(
            &root,
            Source::Soundcloud,
            42,
            AudioQuality::High,
            "fp".into(),
            1000,
        )
        .expect("start partial");
        let a = bytes(1, 300);
        let b = bytes(7, 100);
        first.spool.write(0, &a).expect("write a");
        first.spool.write(600, &b).expect("write b");
        first.file.commit_ranges(&first.spool, || {
            vec![(0, 300), (600, 700)]
        });
        let keep_alive = Arc::downgrade(&first.file);
        drop(first.spool);
        drop(first.file);
        assert!(keep_alive.upgrade().is_none(), "partial released");

        let second = begin_ranged_at(
            &root,
            Source::Soundcloud,
            42,
            AudioQuality::High,
            "fp".into(),
            1000,
        )
        .expect("restore partial");
        assert_eq!(second.ranges, vec![(0, 300), (600, 700)]);
        assert_eq!(read_exact(&second.spool, 0, 300), a);
        assert_eq!(read_exact(&second.spool, 600, 100), b);
        drop(second);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn fingerprint_mismatch_or_corrupt_manifest_discards_data() {
        let root = test_root("mismatch");
        let first = begin_ranged_at(
            &root,
            Source::Ytmusic,
            7,
            AudioQuality::Best,
            "fp-old".into(),
            100,
        )
        .expect("start");
        first.spool.write(0, &bytes(3, 50)).expect("write");
        first.file.commit_ranges(&first.spool, || vec![(0, 50)]);
        drop(first);

        let data = root.join("ytmusic-7-best.data");
        let manifest = root.join("ytmusic-7-best.json");
        assert!(manifest.exists());
        // другой формат: старые байты не принимаются
        let other = begin_ranged_at(
            &root,
            Source::Ytmusic,
            7,
            AudioQuality::Best,
            "fp-new".into(),
            100,
        )
        .expect("start new");
        assert!(other.ranges.is_empty());
        assert_eq!(fs::metadata(&data).map(|m| m.len()).unwrap_or(0), 0);
        drop(other);

        // испорченный манифест
        fs::write(&manifest, b"{not json").expect("write garbage");
        let broken = begin_ranged_at(
            &root,
            Source::Ytmusic,
            7,
            AudioQuality::Best,
            "fp-new".into(),
            100,
        )
        .expect("start broken");
        assert!(broken.ranges.is_empty());
        assert!(!manifest.exists());
        drop(broken);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn ranges_outside_total_or_data_are_rejected() {
        let root = test_root("validate");
        let first = begin_ranged_at(
            &root,
            Source::Soundcloud,
            8,
            AudioQuality::Low,
            "fp".into(),
            100,
        )
        .expect("start");
        first.spool.write(0, &bytes(1, 20)).expect("write");
        first.file.commit_ranges(&first.spool, || vec![(0, 20)]);
        drop(first);

        // в манифесте диапазон длиннее файла
        let manifest_path = root.join("soundcloud-8-low.json");
        let mut manifest = read_manifest(&manifest_path).expect("manifest");
        manifest.ranges = vec![(0, 30)];
        fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        let second = begin_ranged_at(
            &root,
            Source::Soundcloud,
            8,
            AudioQuality::Low,
            "fp".into(),
            100,
        )
        .expect("start");
        assert!(second.ranges.is_empty());
        drop(second);

        // пересекающиеся диапазоны
        let first = begin_ranged_at(
            &root,
            Source::Soundcloud,
            8,
            AudioQuality::Low,
            "fp".into(),
            100,
        )
        .expect("start");
        first.spool.write(0, &bytes(1, 40)).expect("write");
        first.file.commit_ranges(&first.spool, || vec![(0, 30), (10, 40)]);
        drop(first);
        let third = begin_ranged_at(
            &root,
            Source::Soundcloud,
            8,
            AudioQuality::Low,
            "fp".into(),
            100,
        )
        .expect("start");
        assert!(third.ranges.is_empty());
        drop(third);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn hls_slots_roundtrip_and_trailing_junk_is_cut() {
        let root = test_root("hls");
        let first = begin_hls_at(
            &root,
            Source::Soundcloud,
            9,
            AudioQuality::Best,
            "hls-fp".into(),
            2,
            vec![1000, 2000],
            Some(3000),
        )
        .expect("start");
        let init = bytes(5, 30);
        let seg0 = bytes(9, 60);
        first.spool.write(0, &init).expect("init");
        first.spool.write(30, &seg0).expect("seg0");
        first.file.commit_slots(&first.spool, || {
            vec![Some((0, 30)), Some((30, 60)), None]
        });
        drop(first);

        // хвост после последнего слота это мусор прерванной записи
        let data_path = root.join("soundcloud-9-best.data");
        {
            let mut file = OpenOptions::new()
                .write(true)
                .open(&data_path)
                .expect("open data");
            file.seek(SeekFrom::End(0)).expect("seek end");
            file.write_all(&[0xEE; 16]).expect("junk");
        }

        let second = begin_hls_at(
            &root,
            Source::Soundcloud,
            9,
            AudioQuality::Best,
            "hls-fp".into(),
            2,
            vec![1000, 2000],
            Some(3000),
        )
        .expect("restore");
        assert_eq!(second.next_offset, 90);
        assert_eq!(second.slots.len(), 3);
        assert_eq!(second.slots[0], Some((0, 30)));
        assert_eq!(second.slots[1], Some((30, 60)));
        assert_eq!(second.slots[2], None);
        assert_eq!(fs::metadata(&data_path).map(|m| m.len()).unwrap_or(0), 90);
        assert_eq!(read_exact(&second.spool, 0, 30), init);
        assert_eq!(read_exact(&second.spool, 30, 60), seg0);
        drop(second);

        // битый слот за пределами файла не принимается
        let manifest_path = root.join("soundcloud-9-best.json");
        let mut manifest = read_manifest(&manifest_path).expect("manifest");
        manifest.slots[2] = Some((90, 500));
        fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        let third = begin_hls_at(
            &root,
            Source::Soundcloud,
            9,
            AudioQuality::Best,
            "hls-fp".into(),
            2,
            vec![1000, 2000],
            Some(3000),
        )
        .expect("start");
        assert!(third.slots.iter().all(Option::is_none));
        assert_eq!(third.next_offset, 0);
        drop(third);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn hls_more_slots_than_playlist_is_rejected() {
        let root = test_root("hls-count");
        let first = begin_hls_at(
            &root,
            Source::Soundcloud,
            10,
            AudioQuality::Best,
            "fp".into(),
            1,
            vec![1000],
            Some(1000),
        )
        .expect("start");
        let data = bytes(2, 10);
        first.spool.write(0, &data).expect("write");
        first.file.commit_slots(&first.spool, || {
            vec![None, None, Some((0, 10))]
        });
        drop(first);
        let second = begin_hls_at(
            &root,
            Source::Soundcloud,
            10,
            AudioQuality::Best,
            "fp".into(),
            1,
            vec![1000],
            Some(1000),
        )
        .expect("start");
        assert!(second.slots.iter().all(Option::is_none));
        drop(second);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn lru_eviction_skips_active_and_respects_limit() {
        let root = test_root("lru");
        let make = |track: u64, seed: u8, active: bool| {
            let init = begin_ranged_at(
                &root,
                Source::Soundcloud,
                track,
                AudioQuality::Best,
                "fp".into(),
                100,
            )
            .expect("start");
            init.spool.write(0, &bytes(seed, 40)).expect("write");
            init.file.commit_ranges(&init.spool, || vec![(0, 40)]);
            if active {
                Some(init)
            } else {
                drop(init);
                None
            }
        };
        let held = make(1, 1, true);
        make(2, 2, false);
        make(3, 3, false);
        // 2 самый старый, 3 свежий, активный 1 не учитывается
        let base = SystemTime::now() - Duration::from_secs(3600);
        for (track, age) in [(1u64, 1800u64), (2, 0), (3, 3600)] {
            let path = root.join(format!("soundcloud-{track}-best.json"));
            let file = OpenOptions::new().write(true).open(&path).expect("open");
            file.set_modified(base + Duration::from_secs(age))
                .expect("set mtime");
        }
        enforce_at(&root, 50, Duration::from_secs(86_400));
        assert!(root.join("soundcloud-1-best.json").exists(), "active kept");
        assert!(!root.join("soundcloud-2-best.json").exists(), "old removed");
        assert!(root.join("soundcloud-3-best.json").exists(), "new kept");
        drop(held);

        // срок жизни удаляет и старую запись, даже если место есть
        let old = root.join("soundcloud-3-best.json");
        let file = OpenOptions::new().write(true).open(&old).expect("open");
        file.set_modified(SystemTime::now() - Duration::from_secs(10 * 86_400))
            .expect("set old");
        enforce_at(&root, u64::MAX, Duration::from_secs(86_400));
        assert!(!old.exists());
        assert!(!root.join("soundcloud-3-best.data").exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn remove_track_and_clear_inactive() {
        let root = test_root("remove");
        let make = |track: u64, quality: AudioQuality| {
            let init = begin_ranged_at(
                &root,
                Source::Soundcloud,
                track,
                quality,
                "fp".into(),
                100,
            )
            .expect("start");
            init.spool.write(0, &bytes(1, 30)).expect("write");
            init.file.commit_ranges(&init.spool, || vec![(0, 30)]);
        };
        make(55, AudioQuality::Best);
        make(56, AudioQuality::Low);
        assert!(root.join("soundcloud-55-best.json").exists());

        assert!(remove_track_at(&root, 55, Some(AudioQuality::Best)));
        assert!(!root.join("soundcloud-55-best.json").exists());
        assert!(!root.join("soundcloud-55-best.data").exists());
        assert!(root.join("soundcloud-56-low.json").exists());

        // активная запись уцелевает при ручной очистке
        let held = begin_ranged_at(
            &root,
            Source::Soundcloud,
            56,
            AudioQuality::Low,
            "fp".into(),
            100,
        )
        .expect("start active");
        clear_inactive_at(&root);
        assert!(root.join("soundcloud-56-low.json").exists());
        assert!(root.join("soundcloud-56-low.data").exists());
        drop(held);
        clear_inactive_at(&root);
        assert!(!root.join("soundcloud-56-low.json").exists());
        assert!(!root.join("soundcloud-56-low.data").exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn commit_survives_removed_marking() {
        let root = test_root("removed");
        let init = begin_ranged_at(
            &root,
            Source::Soundcloud,
            66,
            AudioQuality::Best,
            "fp".into(),
            100,
        )
        .expect("start");
        if let Ok(mut set) = removed_set().lock() {
            set.insert("soundcloud-66-best".to_string());
        }
        init.spool.write(0, &bytes(1, 20)).expect("write");
        init.file.commit_ranges(&init.spool, || vec![(0, 20)]);
        assert!(!root.join("soundcloud-66-best.json").exists());
        drop(init);
        if let Ok(mut set) = removed_set().lock() {
            set.remove("soundcloud-66-best");
        }
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn hls_and_ranged_share_key_but_not_manifest_kind() {
        let root = test_root("kind");
        let ranged = begin_ranged_at(
            &root,
            Source::Soundcloud,
            77,
            AudioQuality::Best,
            "fp".into(),
            100,
        )
        .expect("ranged");
        ranged.spool.write(0, &bytes(1, 20)).expect("write");
        ranged.file.commit_ranges(&ranged.spool, || vec![(0, 20)]);
        drop(ranged);
        let hls = begin_hls_at(
            &root,
            Source::Soundcloud,
            77,
            AudioQuality::Best,
            "fp".into(),
            2,
            vec![1000, 1000],
            Some(2000),
        )
        .expect("hls");
        assert!(hls.slots.iter().all(Option::is_none));
        assert_eq!(hls.next_offset, 0);
        drop(hls);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn touch_keeps_recent_entry_on_restart() {
        let root = test_root("touch");
        let init = begin_ranged_at(
            &root,
            Source::Soundcloud,
            88,
            AudioQuality::Best,
            "fp".into(),
            100,
        )
        .expect("start");
        init.spool.write(0, &bytes(1, 20)).expect("write");
        init.file.commit_ranges(&init.spool, || vec![(0, 20)]);
        drop(init);
        let manifest = root.join("soundcloud-88-best.json");
        let file = OpenOptions::new().write(true).open(&manifest).expect("open");
        file.set_modified(SystemTime::now() - Duration::from_secs(30 * 86_400))
            .expect("age manifest");
        drop(file);
        let start = Instant::now();
        let again = begin_ranged_at(
            &root,
            Source::Soundcloud,
            88,
            AudioQuality::Best,
            "fp".into(),
            100,
        )
        .expect("touch");
        assert!(start.elapsed() < Duration::from_secs(5));
        again.file.commit_ranges(&again.spool, || vec![(0, 20)]);
        drop(again);
        let modified = fs::metadata(&manifest)
            .and_then(|meta| meta.modified())
            .expect("mtime");
        assert!(SystemTime::now()
            .duration_since(modified)
            .map(|age| age < Duration::from_secs(60))
            .unwrap_or(false));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn progress_list_reports_ranged_and_hls_fractions() {
        let root = test_root("progress");
        let ranged = begin_ranged_at(
            &root,
            Source::Soundcloud,
            301,
            AudioQuality::High,
            "fp".into(),
            100,
        )
        .expect("ranged");
        ranged.spool.write(0, &bytes(1, 30)).expect("write");
        ranged.spool.write(50, &bytes(2, 50)).expect("write");
        ranged
            .file
            .commit_ranges(&ranged.spool, || vec![(0, 30), (50, 100)]);
        drop(ranged);

        let hls = begin_hls_at(
            &root,
            Source::Ytmusic,
            302,
            AudioQuality::Best,
            "fp".into(),
            3,
            vec![1000, 2000, 1500],
            Some(4500),
        )
        .expect("hls");
        hls.spool.write(0, &bytes(1, 10)).expect("init");
        hls.spool.write(10, &bytes(2, 20)).expect("seg0");
        hls.spool.write(30, &bytes(3, 30)).expect("seg2");
        hls.file.commit_slots(&hls.spool, || {
            vec![Some((0, 10)), Some((10, 20)), None, Some((30, 30))]
        });
        drop(hls);

        let list = progress_list_at(&root);
        assert_eq!(list.len(), 2);
        let ranged_row = list.iter().find(|row| row.track_id == 301).unwrap();
        assert_eq!(ranged_row.source, "soundcloud");
        assert_eq!(ranged_row.quality, "high");
        assert!((ranged_row.progress - 0.8).abs() < 1e-9);
        assert_eq!(ranged_row.ranges.len(), 2);
        assert!((ranged_row.ranges[0][0] - 0.0).abs() < 1e-9);
        assert!((ranged_row.ranges[0][1] - 0.3).abs() < 1e-9);
        assert!((ranged_row.ranges[1][0] - 0.5).abs() < 1e-9);
        assert!((ranged_row.ranges[1][1] - 1.0).abs() < 1e-9);

        let hls_row = list.iter().find(|row| row.track_id == 302).unwrap();
        assert!((hls_row.progress - 2500.0 / 4500.0).abs() < 1e-9);
        assert_eq!(hls_row.ranges.len(), 2);
        assert!((hls_row.ranges[0][1] - 1000.0 / 4500.0).abs() < 1e-9);
        assert!((hls_row.ranges[1][0] - 3000.0 / 4500.0).abs() < 1e-9);
        assert!((hls_row.ranges[1][1] - 1.0).abs() < 1e-9);
        let _ = fs::remove_dir_all(root);
    }
}
