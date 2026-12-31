use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::{oneshot, Notify};

use crate::api::core::quality::AudioQuality;
use crate::api::core::source::Source;
use crate::track_cache::chunked;

// одновременно открываем не больше двух тёплых потоков
const MAX_ACTIVE: usize = 2;
// задача устаревает, если не успела прогреться: очередь не копит старые цели
const NEXT_DEADLINE: Duration = Duration::from_secs(45);
const LOOKAHEAD_DEADLINE: Duration = Duration::from_secs(30);
// после seek не начинаем новый прогрев: сначала звук текущего трека
const SEEK_QUIET: Duration = Duration::from_millis(400);
const RATE_LIMIT_BACKOFF: Duration = Duration::from_secs(30);
const RATE_LIMIT_BACKOFF_MAX: Duration = Duration::from_secs(120);
const NETWORK_BACKOFF: Duration = Duration::from_secs(5);
const NETWORK_BACKOFF_MAX: Duration = Duration::from_secs(30);
const BACKOFF_STEPS_MAX: u32 = 10;

// меньшее значение важнее
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Purpose {
    NextTransition,
    Next,
    Lookahead,
}

impl Purpose {
    pub fn parse(label: Option<&str>) -> Self {
        match label.unwrap_or("next").to_ascii_lowercase().as_str() {
            "transition" | "next_transition" | "queue" => Self::NextTransition,
            "hover" | "lookahead" | "explore" => Self::Lookahead,
            _ => Self::Next,
        }
    }

    fn deadline(self) -> Duration {
        match self {
            Self::Lookahead => LOOKAHEAD_DEADLINE,
            _ => NEXT_DEADLINE,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct TargetKey {
    pub track_id: u64,
    pub source: Source,
    pub quality: AudioQuality,
}

#[derive(Clone, Debug)]
pub struct WarmRequest {
    pub track_id: u64,
    pub source: Source,
    pub external_id: Option<String>,
    pub quality: AudioQuality,
    pub purpose: Purpose,
}

// счётчики видны в логах и через prefetch_stats, без новой настройки в ui
#[derive(Clone, Copy, Debug, Default, Serialize)]
pub struct PrefetchStats {
    pub queued: u64,
    pub started: u64,
    pub ready: u64,
    pub failed: u64,
    pub cancelled: u64,
    pub expired: u64,
    pub warm_hits: u64,
    pub backoffs: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WarmFailureKind {
    Cancelled,
    RateLimited,
    Network,
    Fatal,
}

impl WarmFailureKind {
    fn backoff(self) -> Option<(Duration, Duration)> {
        match self {
            Self::RateLimited => Some((RATE_LIMIT_BACKOFF, RATE_LIMIT_BACKOFF_MAX)),
            Self::Network => Some((NETWORK_BACKOFF, NETWORK_BACKOFF_MAX)),
            Self::Cancelled | Self::Fatal => None,
        }
    }
}

#[derive(Debug, Default)]
pub struct CancelReport {
    pub task_ids: Vec<u64>,
    pub targets: Vec<TargetKey>,
}

impl CancelReport {
    fn merge(&mut self, other: CancelReport) {
        self.task_ids.extend(other.task_ids);
        self.targets.extend(other.targets);
    }
}

pub struct StartedTask {
    pub id: u64,
    pub track_id: u64,
    pub source: Source,
    pub external_id: Option<String>,
    pub quality: AudioQuality,
    pub purpose: Purpose,
    pub abort: Arc<AtomicBool>,
}

pub struct SubmitResult {
    pub task_id: u64,
    pub attached: bool,
    pub cancel: CancelReport,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CompleteState {
    Ready,
    Failed,
    Cancelled,
    Unknown,
}

struct QueuedTask {
    id: u64,
    key: TargetKey,
    external_id: Option<String>,
    purpose: Purpose,
    deadline: Instant,
    abort: Arc<AtomicBool>,
}

struct ActiveTask {
    key: TargetKey,
    purpose: Purpose,
    deadline: Instant,
    abort: Arc<AtomicBool>,
    cancelled: bool,
}

// чистая модель без сети и часов: время приходит снаружи, поэтому всё тестируется
pub struct SchedulerCore {
    generation: u64,
    next_id: u64,
    queued: Vec<QueuedTask>,
    warming: HashMap<u64, ActiveTask>,
    // готовые тёплые потоки тоже отменяются сменой цели и очисткой очереди
    ready: HashMap<TargetKey, Instant>,
    max_active: usize,
    buffering: usize,
    seek_until: Option<Instant>,
    backoff_until: Option<Instant>,
    backoff_level: u32,
    pub stats: PrefetchStats,
}

impl SchedulerCore {
    pub fn new() -> Self {
        Self::with_limit(MAX_ACTIVE)
    }

    fn with_limit(max_active: usize) -> Self {
        Self {
            generation: 0,
            next_id: 1,
            queued: Vec::new(),
            warming: HashMap::new(),
            ready: HashMap::new(),
            max_active: max_active.max(1),
            buffering: 0,
            seek_until: None,
            backoff_until: None,
            backoff_level: 0,
            stats: PrefetchStats::default(),
        }
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn submit(&mut self, now: Instant, request: WarmRequest) -> SubmitResult {
        let key = TargetKey {
            track_id: request.track_id,
            source: request.source,
            quality: request.quality,
        };
        // старую отметку готового потока заменит новая задача или проверка warm_alive
        self.ready.remove(&key);
        let mut cancel = CancelReport::default();
        // новая цель "следующий" отменяет прежнюю: очередь уже другая
        if matches!(request.purpose, Purpose::Next | Purpose::NextTransition) {
            let purpose = request.purpose;
            let report = self.cancel_queued(|task| {
                task.key != key
                    && task.purpose >= purpose
                    && matches!(task.purpose, Purpose::Next | Purpose::NextTransition)
            });
            cancel.merge(report);
            let report = self.abort_warming(|task| {
                task.key != key
                    && task.purpose >= purpose
                    && matches!(task.purpose, Purpose::Next | Purpose::NextTransition)
            });
            cancel.merge(report);
        }
        if request.purpose == Purpose::Lookahead {
            let report = self
                .cancel_queued(|task| task.key != key && task.purpose == Purpose::Lookahead);
            cancel.merge(report);
            let report =
                self.abort_warming(|task| task.key != key && task.purpose == Purpose::Lookahead);
            cancel.merge(report);
        }
        // смена качества: прогрев другого качества больше не нужен
        let quality = request.quality;
        let report = self.cancel_queued(|task| task.key.quality != quality);
        cancel.merge(report);
        let report = self.abort_warming(|task| task.key.quality != quality);
        cancel.merge(report);

        if let Some(task) = self.queued.iter_mut().find(|task| task.key == key) {
            // тот же поток запросили важнее: поднимаем приоритет, второй задачи нет
            if request.purpose < task.purpose {
                task.purpose = request.purpose;
                task.deadline = now + request.purpose.deadline();
            }
            return SubmitResult {
                task_id: task.id,
                attached: true,
                cancel,
            };
        }
        if let Some((id, task)) = self
            .warming
            .iter_mut()
            .find(|(_, task)| task.key == key && !task.cancelled)
        {
            if request.purpose < task.purpose {
                task.purpose = request.purpose;
                task.deadline = now + request.purpose.deadline();
            }
            return SubmitResult {
                task_id: *id,
                attached: true,
                cancel,
            };
        }

        let id = self.next_id;
        self.next_id += 1;
        self.queued.push(QueuedTask {
            id,
            key,
            external_id: request.external_id,
            purpose: request.purpose,
            deadline: now + request.purpose.deadline(),
            abort: Arc::new(AtomicBool::new(false)),
        });
        self.stats.queued += 1;
        SubmitResult {
            task_id: id,
            attached: false,
            cancel,
        }
    }

    pub fn dispatch(&mut self, now: Instant) -> Vec<StartedTask> {
        if self.paused(now) {
            return Vec::new();
        }
        let mut started = Vec::new();
        while self.warming.len() < self.max_active {
            let Some(index) = self
                .queued
                .iter()
                .enumerate()
                .min_by_key(|(_, task)| (task.purpose, task.deadline, task.id))
                .map(|(index, _)| index)
            else {
                break;
            };
            let task = self.queued.remove(index);
            let abort = task.abort.clone();
            self.warming.insert(
                task.id,
                ActiveTask {
                    key: task.key.clone(),
                    purpose: task.purpose,
                    deadline: task.deadline,
                    abort: abort.clone(),
                    cancelled: false,
                },
            );
            self.stats.started += 1;
            started.push(StartedTask {
                id: task.id,
                track_id: task.key.track_id,
                source: task.key.source,
                external_id: task.external_id,
                quality: task.key.quality,
                purpose: task.purpose,
                abort,
            });
        }
        started
    }

    pub fn complete(
        &mut self,
        now: Instant,
        task_id: u64,
        result: Result<(), WarmFailureKind>,
    ) -> CompleteState {
        let Some(task) = self.warming.remove(&task_id) else {
            return CompleteState::Unknown;
        };
        if task.cancelled {
            return CompleteState::Cancelled;
        }
        match result {
            Ok(()) => {
                self.stats.ready += 1;
                self.backoff_level = 0;
                self.backoff_until = None;
                self.ready.insert(task.key, now);
                // реально живых тёплых потоков не больше WARM_MAX в chunked,
                // лишние записи здесь только подсказка для отмены
                while self.ready.len() > 8 {
                    let Some(oldest) = self
                        .ready
                        .iter()
                        .min_by_key(|(_, at)| **at)
                        .map(|(key, _)| key.clone())
                    else {
                        break;
                    };
                    self.ready.remove(&oldest);
                }
                CompleteState::Ready
            }
            Err(WarmFailureKind::Cancelled) => {
                self.stats.cancelled += 1;
                CompleteState::Cancelled
            }
            Err(kind) => {
                self.stats.failed += 1;
                if let Some((base, max)) = kind.backoff() {
                    self.backoff_level = (self.backoff_level + 1).min(BACKOFF_STEPS_MAX);
                    let shift = self.backoff_level.saturating_sub(1);
                    let delay = base.saturating_mul(1u32 << shift).min(max);
                    self.backoff_until = Some(now + delay);
                    self.stats.backoffs += 1;
                }
                CompleteState::Failed
            }
        }
    }

    pub fn expire(&mut self, now: Instant) -> CancelReport {
        let mut report = CancelReport::default();
        let expired: Vec<u64> = self
            .queued
            .iter()
            .filter(|task| task.deadline <= now)
            .map(|task| task.id)
            .collect();
        for id in expired {
            if let Some(index) = self.queued.iter().position(|task| task.id == id) {
                self.queued.remove(index);
                self.stats.cancelled += 1;
                self.stats.expired += 1;
                report.task_ids.push(id);
            }
        }
        let expired_warming: Vec<(u64, TargetKey)> = self
            .warming
            .iter()
            .filter(|(_, task)| !task.cancelled && task.deadline <= now)
            .map(|(id, task)| (*id, task.key.clone()))
            .collect();
        for (id, key) in expired_warming {
            if let Some(task) = self.warming.get_mut(&id) {
                task.cancelled = true;
                task.abort.store(true, Ordering::Relaxed);
                self.stats.cancelled += 1;
                self.stats.expired += 1;
                report.task_ids.push(id);
                report.targets.push(key);
            }
        }
        report
    }

    // смена цели воспроизведения: прогрев других треков устарел, поток новой
    // цели оставляем и поднимаем до приоритета текущего трека
    pub fn set_generation(&mut self, now: Instant, target: Option<u64>) -> CancelReport {
        self.generation += 1;
        let mut report = self.cancel_queued(|task| target != Some(task.key.track_id));
        report.merge(self.abort_warming(|task| target != Some(task.key.track_id)));
        report.merge(self.cancel_ready(|key| target != Some(key.track_id)));
        for task in self.queued.iter_mut() {
            if target == Some(task.key.track_id) {
                task.purpose = Purpose::NextTransition;
                task.deadline = now + NEXT_DEADLINE;
            }
        }
        for task in self.warming.values_mut() {
            if !task.cancelled && target == Some(task.key.track_id) {
                task.purpose = Purpose::NextTransition;
                task.deadline = now + NEXT_DEADLINE;
            }
        }
        report
    }

    pub fn cancel_pending(&mut self) -> CancelReport {
        self.cancel_all()
    }

    // переход ставит следующий поток в очередь движка: остальные прогревы уступают
    pub fn on_queue_next(&mut self, key: &TargetKey) -> CancelReport {
        let wanted = key.clone();
        let mut report = self.cancel_queued(|task| task.key != wanted);
        report.merge(self.abort_warming(|task| task.key != wanted));
        report.merge(self.cancel_ready(|ready| *ready != wanted));
        report
    }

    pub fn note_seek(&mut self, now: Instant) {
        self.seek_until = Some(now + SEEK_QUIET);
    }

    pub fn set_buffering(&mut self, waiting: bool) {
        if waiting {
            self.buffering += 1;
        } else {
            self.buffering = self.buffering.saturating_sub(1);
        }
    }

    pub fn paused(&self, now: Instant) -> bool {
        self.buffering > 0
            || self.seek_until.is_some_and(|until| now < until)
            || self.backoff_until.is_some_and(|until| now < until)
    }

    // сколько ждать до следующего решения: паузы, backoff и дедлайны задач
    pub fn next_wake(&self, now: Instant) -> Option<Duration> {
        let mut earliest: Option<Instant> = None;
        let mut consider = |at: Instant| {
            earliest = Some(match earliest {
                Some(current) if current <= at => current,
                _ => at,
            });
        };
        for task in self.queued.iter() {
            consider(task.deadline);
        }
        for task in self.warming.values() {
            if !task.cancelled {
                consider(task.deadline);
            }
        }
        if !self.queued.is_empty() {
            if let Some(until) = self.seek_until.filter(|until| *until > now) {
                consider(until);
            }
            if let Some(until) = self.backoff_until.filter(|until| *until > now) {
                consider(until);
            }
            if !self.paused(now) && self.warming.len() < self.max_active {
                return Some(Duration::ZERO);
            }
        }
        earliest.map(|at| at.saturating_duration_since(now))
    }

    fn cancel_all(&mut self) -> CancelReport {
        let mut report = CancelReport::default();
        for task in self.queued.drain(..) {
            self.stats.cancelled += 1;
            report.task_ids.push(task.id);
        }
        report.merge(self.abort_warming(|_| true));
        report.merge(self.cancel_ready(|_| true));
        report
    }

    fn cancel_ready(&mut self, predicate: impl Fn(&TargetKey) -> bool) -> CancelReport {
        let mut report = CancelReport::default();
        let keys: Vec<TargetKey> = self
            .ready
            .keys()
            .filter(|key| predicate(key))
            .cloned()
            .collect();
        for key in keys {
            self.ready.remove(&key);
            report.targets.push(key);
        }
        report
    }

    fn cancel_queued(&mut self, predicate: impl Fn(&QueuedTask) -> bool) -> CancelReport {
        let mut report = CancelReport::default();
        let mut keep = Vec::with_capacity(self.queued.len());
        for task in self.queued.drain(..) {
            if predicate(&task) {
                self.stats.cancelled += 1;
                report.task_ids.push(task.id);
            } else {
                keep.push(task);
            }
        }
        self.queued = keep;
        report
    }

    fn abort_warming(&mut self, predicate: impl Fn(&ActiveTask) -> bool) -> CancelReport {
        let mut report = CancelReport::default();
        let mut cancelled = Vec::new();
        for (id, task) in self.warming.iter() {
            if task.cancelled || !predicate(task) {
                continue;
            }
            cancelled.push((*id, task.key.clone(), task.abort.clone()));
        }
        for (id, key, abort) in cancelled {
            if let Some(task) = self.warming.get_mut(&id) {
                task.cancelled = true;
            }
            abort.store(true, Ordering::Relaxed);
            self.stats.cancelled += 1;
            report.task_ids.push(id);
            report.targets.push(key);
        }
        report
    }
}

struct Runtime {
    core: SchedulerCore,
    waiters: HashMap<u64, Vec<oneshot::Sender<Result<(), String>>>>,
    driver: bool,
}

static RUNTIME: OnceLock<Mutex<Runtime>> = OnceLock::new();
static NOTIFY: OnceLock<Notify> = OnceLock::new();

fn runtime() -> &'static Mutex<Runtime> {
    RUNTIME.get_or_init(|| {
        Mutex::new(Runtime {
            core: SchedulerCore::new(),
            waiters: HashMap::new(),
            driver: false,
        })
    })
}

fn lock_runtime() -> MutexGuard<'static, Runtime> {
    runtime()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn notify() -> &'static Notify {
    NOTIFY.get_or_init(Notify::new)
}

fn wake() {
    notify().notify_one();
}

fn ensure_driver() {
    let mut rt = lock_runtime();
    if rt.driver {
        return;
    }
    rt.driver = true;
    drop(rt);
    tauri::async_runtime::spawn(driver());
}

fn drain_waiters(rt: &mut Runtime, cancel: &CancelReport, message: &str) {
    for id in &cancel.task_ids {
        if let Some(list) = rt.waiters.remove(id) {
            for tx in list {
                let _ = tx.send(Err(message.to_string()));
            }
        }
    }
}

fn apply_cancel(cancel: CancelReport) {
    for target in cancel.targets {
        chunked::cancel_warm(target.track_id, target.quality);
    }
}

async fn driver() {
    loop {
        let (started, cancel, wait) = {
            let mut rt = lock_runtime();
            let now = Instant::now();
            let cancel = rt.core.expire(now);
            drain_waiters(&mut rt, &cancel, "срок прогрева истёк");
            let started = rt.core.dispatch(now);
            for task in &started {
                log::info!(
                    "[prefetch] {}: старт ({:?}, {:?}, источник {:?})",
                    task.track_id,
                    task.purpose,
                    task.quality,
                    task.source
                );
            }
            let wait = rt.core.next_wake(now);
            (started, cancel, wait)
        };
        apply_cancel(cancel);
        launch(started);
        match wait {
            Some(delay) => {
                tokio::select! {
                    _ = notify().notified() => {}
                    _ = tokio::time::sleep(delay) => {}
                }
            }
            None => notify().notified().await,
        }
    }
}

fn launch(started: Vec<StartedTask>) {
    for task in started {
        let abort = task.abort.clone();
        tauri::async_runtime::spawn(async move {
            let result = chunked::run_warm(
                task.track_id,
                Some(task.source),
                task.external_id.clone(),
                task.quality,
                abort,
            )
            .await;
            finish(task.id, result);
        });
    }
}

fn classify_failure(error: &chunked::StreamOpenError) -> WarmFailureKind {
    if error.code == "cancelled" {
        return WarmFailureKind::Cancelled;
    }
    let lower = error.message.to_ascii_lowercase();
    if lower.contains("429")
        || lower.contains("too many requests")
        || lower.contains("rate limit")
    {
        return WarmFailureKind::RateLimited;
    }
    if error.code == "unavailable" || error.code == "stream" {
        return WarmFailureKind::Network;
    }
    WarmFailureKind::Fatal
}

fn finish(task_id: u64, result: Result<(), chunked::StreamOpenError>) {
    let now = Instant::now();
    let outcome = match &result {
        Ok(()) => Ok(()),
        Err(error) => Err(classify_failure(error)),
    };
    let (state, reply, stats) = {
        let mut rt = lock_runtime();
        let state = rt.core.complete(now, task_id, outcome);
        let reply = match (&result, state) {
            (Ok(()), _) => Ok(()),
            (Err(_), CompleteState::Cancelled) => Err("прогрев отменён".to_string()),
            (Err(error), _) => Err(error.message.clone()),
        };
        if let Some(list) = rt.waiters.remove(&task_id) {
            for tx in list {
                let _ = tx.send(reply.clone());
            }
        }
        (state, reply, rt.core.stats)
    };
    match state {
        CompleteState::Ready => log::info!(
            "[prefetch] готов: ready {}, failed {}, cancelled {}, hits {}",
            stats.ready,
            stats.failed,
            stats.cancelled,
            stats.warm_hits
        ),
        CompleteState::Failed => log::warn!(
            "[prefetch] ошибка: {} (failed {}, backoffs {})",
            reply.as_ref().err().map(String::as_str).unwrap_or("?"),
            stats.failed,
            stats.backoffs
        ),
        CompleteState::Cancelled => log::info!(
            "[prefetch] отменён: cancelled {}, expired {}",
            stats.cancelled,
            stats.expired
        ),
        CompleteState::Unknown => {}
    }
    wake();
}

// прогреть трек в фоне и дождаться результата: команда фронта остаётся прежней
pub async fn prefetch(
    track_id: u64,
    source: Option<Source>,
    external_id: Option<String>,
    quality: AudioQuality,
    purpose: Purpose,
) -> Result<(), String> {
    let source = source.unwrap_or_else(|| Source::from_track_id(track_id));
    if chunked::warm_alive(track_id, quality) {
        warm_hit(track_id);
        return Ok(());
    }
    ensure_driver();
    let (rx, cancel) = {
        let mut rt = lock_runtime();
        let now = Instant::now();
        let mut cancel = rt.core.expire(now);
        let result = rt.core.submit(
            now,
            WarmRequest {
                track_id,
                source,
                external_id,
                quality,
                purpose,
            },
        );
        let (tx, rx) = oneshot::channel();
        rt.waiters.entry(result.task_id).or_default().push(tx);
        cancel.merge(result.cancel);
        drain_waiters(&mut rt, &cancel, "прогрев устарел");
        if !result.attached {
            log::info!(
                "[prefetch] {track_id}: в очередь ({purpose:?}, {quality:?}, источник {source:?})"
            );
        }
        (rx, cancel)
    };
    apply_cancel(cancel);
    wake();
    match rx.await {
        Ok(result) => result,
        Err(_) => Err("задача прогрева отменена".to_string()),
    }
}

pub fn warm_hit(track_id: u64) {
    let mut rt = lock_runtime();
    rt.core.stats.warm_hits += 1;
    log::info!(
        "[prefetch] {track_id}: попало в тёплый поток (hits {})",
        rt.core.stats.warm_hits
    );
}

pub fn set_generation(target: Option<u64>) {
    let cancel = {
        let mut rt = lock_runtime();
        let cancel = rt.core.set_generation(Instant::now(), target);
        drain_waiters(&mut rt, &cancel, "цель воспроизведения изменилась");
        cancel
    };
    let targets = cancel.targets.len();
    let tasks = cancel.task_ids.len();
    apply_cancel(cancel);
    if tasks > 0 {
        log::info!(
            "[prefetch] смена цели: отменено задач {tasks}, потоков {targets} (поколение {})",
            lock_runtime().core.generation()
        );
    }
    wake();
}

pub fn cancel_pending() -> u64 {
    let cancel = {
        let mut rt = lock_runtime();
        let cancel = rt.core.cancel_pending();
        drain_waiters(&mut rt, &cancel, "прогрев отменён");
        cancel
    };
    let count = cancel.task_ids.len() as u64;
    apply_cancel(cancel);
    if count > 0 {
        log::info!("[prefetch] очередь прогрева очищена: задач {count}");
    }
    wake();
    count
}

pub fn on_queue_next(track_id: u64, source: Option<Source>, quality: AudioQuality) {
    let source = source.unwrap_or_else(|| Source::from_track_id(track_id));
    let key = TargetKey {
        track_id,
        source,
        quality,
    };
    let cancel = {
        let mut rt = lock_runtime();
        let cancel = rt.core.on_queue_next(&key);
        drain_waiters(&mut rt, &cancel, "следующий трек уже поставлен в очередь");
        cancel
    };
    apply_cancel(cancel);
    wake();
}

pub fn note_seek() {
    {
        let mut rt = lock_runtime();
        rt.core.note_seek(Instant::now());
    }
    wake();
}

pub fn note_buffering(waiting: bool) {
    {
        let mut rt = lock_runtime();
        rt.core.set_buffering(waiting);
    }
    if !waiting {
        wake();
    }
}

pub fn stats() -> PrefetchStats {
    lock_runtime().core.stats
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(track_id: u64, purpose: Purpose) -> WarmRequest {
        WarmRequest {
            track_id,
            source: Source::Soundcloud,
            external_id: None,
            quality: AudioQuality::Best,
            purpose,
        }
    }

    #[test]
    fn priority_and_budget_pick_next_before_lookahead() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(1);
        let look = core.submit(now, request(1, Purpose::Lookahead));
        let next = core.submit(now, request(2, Purpose::Next));
        assert!(!look.attached && !next.attached);

        let started = core.dispatch(now);
        assert_eq!(started.len(), 1);
        assert_eq!(started[0].track_id, 2);
        assert_eq!(started[0].purpose, Purpose::Next);

        let blocked = core.dispatch(now);
        assert!(blocked.is_empty(), "бюджет не должен превышаться");

        assert_eq!(
            core.complete(now, next.task_id, Ok(())),
            CompleteState::Ready
        );
        let started = core.dispatch(now);
        assert_eq!(started.len(), 1);
        assert_eq!(started[0].track_id, 1);
    }

    #[test]
    fn same_target_attaches_and_upgrades_priority() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(2);
        let first = core.submit(now, request(5, Purpose::Lookahead));
        let second = core.submit(now, request(5, Purpose::Next));
        assert!(second.attached);
        assert_eq!(first.task_id, second.task_id);
        let started = core.dispatch(now);
        assert_eq!(started.len(), 1);
        assert_eq!(started[0].purpose, Purpose::Next);
    }

    #[test]
    fn new_next_supersedes_old_next_even_when_warming() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(2);
        core.submit(now, request(1, Purpose::Next));
        let old = core.dispatch(now);
        assert_eq!(old[0].track_id, 1);

        let next = core.submit(now, request(2, Purpose::Next));
        assert_eq!(next.cancel.task_ids, vec![old[0].id]);
        assert_eq!(next.cancel.targets.len(), 1);
        assert_eq!(next.cancel.targets[0].track_id, 1);
        assert_eq!(next.cancel.targets[0].source, Source::Soundcloud);
        assert!(old[0].abort.load(Ordering::Relaxed));
        let started = core.dispatch(now);
        assert_eq!(started.len(), 1);
        assert_eq!(started[0].track_id, 2);
    }

    #[test]
    fn lookahead_replaces_previous_lookahead_only() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(2);
        let first = core.submit(now, request(1, Purpose::Lookahead));
        let next = core.submit(now, request(2, Purpose::Next));
        let second = core.submit(now, request(3, Purpose::Lookahead));
        assert_eq!(second.cancel.task_ids, vec![first.task_id]);
        assert!(!second.cancel.task_ids.contains(&next.task_id));
        let started = core.dispatch(now);
        assert_eq!(started.len(), 2);
        assert!(started.iter().any(|task| task.track_id == 2 && task.purpose == Purpose::Next));
        assert!(started.iter().any(|task| task.track_id == 3));
        assert!(started.iter().all(|task| task.track_id != 1));
    }

    #[test]
    fn quality_change_cancels_tasks_of_other_quality() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(1);
        let old = core.submit(now, request(1, Purpose::Next));
        let mut high = request(2, Purpose::Next);
        high.quality = AudioQuality::High;
        let new = core.submit(now, high);
        assert!(new.cancel.task_ids.contains(&old.task_id));
        let started = core.dispatch(now);
        assert_eq!(started.len(), 1);
        assert_eq!(started[0].quality, AudioQuality::High);
    }

    #[test]
    fn generation_bump_cancels_warming_and_queued() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(1);
        core.submit(now, request(1, Purpose::Next));
        let warming = core.dispatch(now);
        core.submit(now, request(2, Purpose::Lookahead));
        let cancel = core.set_generation(now, Some(99));
        assert_eq!(cancel.task_ids.len(), 2);
        assert_eq!(cancel.targets.len(), 1);
        assert!(warming[0].abort.load(Ordering::Relaxed));
        assert!(core.dispatch(now).is_empty());
        assert_eq!(
            core.complete(now, warming[0].id, Err(WarmFailureKind::Fatal)),
            CompleteState::Cancelled
        );
        assert_eq!(core.stats.failed, 0);
        // после отмены старый слот освобождается и новый запуск работает
        let next = core.submit(now, request(3, Purpose::Next));
        assert!(!next.attached);
        assert_eq!(core.dispatch(now).len(), 1);
    }

    #[test]
    fn buffering_and_seek_pause_new_work() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(1);
        core.submit(now, request(1, Purpose::Next));
        core.set_buffering(true);
        assert!(core.dispatch(now).is_empty());
        core.set_buffering(false);
        let started = core.dispatch(now);
        assert_eq!(started.len(), 1);
        core.complete(now, started[0].id, Ok(()));

        core.submit(now + Duration::from_secs(1), request(2, Purpose::Next));
        core.note_seek(now + Duration::from_secs(1));
        assert!(core
            .dispatch(now + Duration::from_millis(1200))
            .is_empty());
        assert_eq!(core.dispatch(now + Duration::from_millis(1400)).len(), 1);
    }

    #[test]
    fn rate_limit_backoff_grows_and_resets_on_success() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(1);
        core.submit(now, request(1, Purpose::Next));
        let started = core.dispatch(now);
        assert_eq!(
            core.complete(now, started[0].id, Err(WarmFailureKind::RateLimited)),
            CompleteState::Failed
        );
        core.submit(now, request(2, Purpose::Next));
        assert!(core.dispatch(now + Duration::from_secs(1)).is_empty());
        let second = core.dispatch(now + RATE_LIMIT_BACKOFF);
        assert_eq!(second.len(), 1);
        assert_eq!(
            core.complete(
                now + RATE_LIMIT_BACKOFF,
                second[0].id,
                Err(WarmFailureKind::RateLimited)
            ),
            CompleteState::Failed
        );
        core.submit(now + RATE_LIMIT_BACKOFF, request(3, Purpose::Next));
        assert!(core
            .dispatch(now + RATE_LIMIT_BACKOFF + Duration::from_secs(59))
            .is_empty());
        let third = core.dispatch(now + RATE_LIMIT_BACKOFF + Duration::from_secs(60));
        assert_eq!(third.len(), 1);
        assert_eq!(
            core.complete(
                now + RATE_LIMIT_BACKOFF + Duration::from_secs(60),
                third[0].id,
                Ok(())
            ),
            CompleteState::Ready
        );
        let at = now + RATE_LIMIT_BACKOFF + Duration::from_secs(60);
        core.submit(at, request(4, Purpose::Next));
        assert_eq!(core.dispatch(at).len(), 1);
    }

    #[test]
    fn network_failure_has_short_backoff_and_fatal_none() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(1);
        core.submit(now, request(1, Purpose::Next));
        let started = core.dispatch(now);
        core.complete(now, started[0].id, Err(WarmFailureKind::Network));
        core.submit(now, request(2, Purpose::Next));
        assert!(core.dispatch(now + Duration::from_secs(1)).is_empty());
        let second = core.dispatch(now + NETWORK_BACKOFF);
        assert_eq!(second.len(), 1);
        core.complete(
            now + NETWORK_BACKOFF,
            second[0].id,
            Err(WarmFailureKind::Fatal),
        );
        assert_eq!(core.stats.backoffs, 1);
        core.submit(now + NETWORK_BACKOFF, request(3, Purpose::Next));
        assert_eq!(core.dispatch(now + NETWORK_BACKOFF).len(), 1);
    }

    #[test]
    fn failure_classification_reads_status_codes() {
        let open = |code, message: &str| chunked::StreamOpenError::new(code, message);
        assert_eq!(
            classify_failure(&open("stream", "http 429 Too Many Requests")),
            WarmFailureKind::RateLimited
        );
        assert_eq!(
            classify_failure(&open("stream", "too many requests")),
            WarmFailureKind::RateLimited
        );
        assert_eq!(
            classify_failure(&open("unavailable", "сеть")),
            WarmFailureKind::Network
        );
        assert_eq!(
            classify_failure(&open("stream", "сеть")),
            WarmFailureKind::Network
        );
        assert_eq!(
            classify_failure(&open("drm", "encrypted hls is not supported")),
            WarmFailureKind::Fatal
        );
        assert_eq!(
            classify_failure(&open("cancelled", "прогрев отменён")),
            WarmFailureKind::Cancelled
        );
    }

    #[test]
    fn expired_tasks_are_cancelled_and_counted() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(2);
        let task = core.submit(now, request(1, Purpose::Lookahead));
        let cancel = core.expire(now + LOOKAHEAD_DEADLINE);
        assert_eq!(cancel.task_ids, vec![task.task_id]);
        assert_eq!(core.stats.expired, 1);
        assert!(core.dispatch(now + LOOKAHEAD_DEADLINE).is_empty());
    }

    #[test]
    fn queue_next_keeps_same_target_and_cancels_others() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(2);
        core.submit(now, request(2, Purpose::Next));
        let started = core.dispatch(now);
        assert_eq!(started[0].track_id, 2);
        let same = TargetKey {
            track_id: 2,
            source: Source::Soundcloud,
            quality: AudioQuality::Best,
        };
        let cancel = core.on_queue_next(&same);
        assert!(cancel.task_ids.is_empty());

        let other = TargetKey {
            track_id: 4,
            source: Source::Soundcloud,
            quality: AudioQuality::Best,
        };
        let cancel = core.on_queue_next(&other);
        assert_eq!(cancel.task_ids, vec![started[0].id]);
        assert_eq!(cancel.targets.len(), 1);
        assert_eq!(cancel.targets[0].track_id, 2);
        assert!(started[0].abort.load(Ordering::Relaxed));
    }

    #[test]
    fn cancel_pending_clears_queue_and_aborts_warming() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(1);
        core.submit(now, request(1, Purpose::Next));
        let started = core.dispatch(now);
        core.submit(now, request(2, Purpose::Lookahead));
        let cancel = core.cancel_pending();
        assert_eq!(cancel.task_ids.len(), 2);
        assert!(started[0].abort.load(Ordering::Relaxed));
        assert!(core.dispatch(now).is_empty());
    }

    #[test]
    fn next_wake_reports_pause_end_and_deadlines() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(1);
        assert!(core.next_wake(now).is_none());
        core.submit(now, request(1, Purpose::Next));
        assert_eq!(core.next_wake(now), Some(Duration::ZERO));
        core.dispatch(now);
        assert_eq!(core.next_wake(now), Some(NEXT_DEADLINE));
        core.note_seek(now);
        core.submit(now, request(2, Purpose::Next));
        let wait = core.next_wake(now).expect("у паузы есть срок");
        assert!(wait > Duration::ZERO && wait <= SEEK_QUIET);
    }

    #[test]
    fn ready_warm_target_is_cancelled_when_playback_target_changes() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(1);
        core.submit(now, request(1, Purpose::Next));
        let started = core.dispatch(now);
        assert_eq!(core.complete(now, started[0].id, Ok(())), CompleteState::Ready);
        let cancel = core.set_generation(now, Some(99));
        assert_eq!(cancel.targets.len(), 1);
        assert_eq!(cancel.targets[0].track_id, 1);
        let kept = core.set_generation(now, Some(99));
        assert!(kept.targets.is_empty());
    }

    #[test]
    fn purpose_parses_frontend_labels() {
        assert_eq!(Purpose::parse(None), Purpose::Next);
        assert_eq!(Purpose::parse(Some("hover")), Purpose::Lookahead);
        assert_eq!(Purpose::parse(Some("lookahead")), Purpose::Lookahead);
        assert_eq!(Purpose::parse(Some("transition")), Purpose::NextTransition);
        assert_eq!(Purpose::parse(Some("next")), Purpose::Next);
        assert_eq!(Purpose::parse(Some("unknown")), Purpose::Next);
    }

    #[test]
    fn new_next_supersedes_old_next_even_when_target_was_queued_as_lookahead() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(1);
        let old = core.submit(now, request(1, Purpose::Next));
        let lookahead = core.submit(now, request(2, Purpose::Lookahead));
        let next = core.submit(now, request(2, Purpose::Next));
        assert!(next.attached);
        assert_eq!(next.task_id, lookahead.task_id);
        assert_eq!(next.cancel.task_ids, vec![old.task_id]);
        let started = core.dispatch(now);
        assert_eq!(started[0].track_id, 2);
        assert_eq!(core.queued.len(), 0);
    }

    #[test]
    fn warming_task_upgrades_priority_and_deadline_on_attach() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(1);
        let lookahead = core.submit(now, request(3, Purpose::Lookahead));
        core.dispatch(now);
        let warming = core.warming.get(&lookahead.task_id).unwrap();
        assert_eq!(warming.purpose, Purpose::Lookahead);
        assert_eq!(warming.deadline, now + LOOKAHEAD_DEADLINE);
        let next = core.submit(now, request(3, Purpose::Next));
        assert!(next.attached);
        assert_eq!(next.task_id, lookahead.task_id);
        let warming = core.warming.get(&lookahead.task_id).unwrap();
        assert_eq!(warming.purpose, Purpose::Next);
        assert_eq!(warming.deadline, now + NEXT_DEADLINE);
    }

    #[test]
    fn generation_keeps_warming_target_as_current_priority() {
        let now = Instant::now();
        let mut core = SchedulerCore::with_limit(2);
        core.submit(now, request(7, Purpose::Next));
        let started = core.dispatch(now);
        let other = core.submit(now, request(8, Purpose::Lookahead));
        let cancel = core.set_generation(now, Some(7));
        assert!(!cancel.task_ids.contains(&started[0].id));
        assert_eq!(cancel.task_ids, vec![other.task_id]);
        assert!(cancel.targets.is_empty());
        assert!(!started[0].abort.load(Ordering::Relaxed));
    }
}
