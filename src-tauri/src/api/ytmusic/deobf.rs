// solver подписи youtube: скачиваем скрипт текущего плеера, вырезаем из него
// функцию подписи и n-параметра и исполняем в quickjs внутри процесса.
//
// нужен только tv-клиентам: они отвечают signatureCipher вместо готового url.
// быстрые клиенты (visionos, ios_producer, android_vr) отдают url сразу, и до
// этого модуля дело не доходит.
//
// скрипт плеера меняется каждые несколько недель, поэтому готовый solver
// кэшируется на диск по id плеера и хэшу js-бандла: смена любого из них делает
// кэш недействительным

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

const PRELUDE: &str = include_str!("../../../assets/js/prelude.js");
const MERIYAH: &str = include_str!("../../../assets/js/meriyah.js");
const ASTRING: &str = include_str!("../../../assets/js/astring.js");
const SOLVER: &str = include_str!("../../../assets/js/solver.js");

const IFRAME_URL: &str = "https://www.youtube.com/iframe_api";
// сборка плеера, из которой yt-dlp тоже читает функции: в десктопной n-функция
// перестала решаться вне браузера
const VARIANT: &str = "tv-player-ias.vflset/tv-player-ias.js";
const JS_STACK: usize = 16 * 1024 * 1024;
const OS_STACK: usize = 64 * 1024 * 1024;
const MEMORY: usize = 512 * 1024 * 1024;
// сколько держим готовый solver в памяти, прежде чем спросить iframe_api заново
const SOLVER_TTL: Duration = Duration::from_secs(30 * 60);

static CACHE_DIR: OnceLock<PathBuf> = OnceLock::new();
static CURRENT: OnceLock<Mutex<Option<Cached>>> = OnceLock::new();
static WARMING: AtomicBool = AtomicBool::new(false);

struct Cached {
    solver: Arc<Solver>,
    at: Instant,
}

// куда класть player.json: зовется на старте приложения, как ytdlp::init
pub fn init(dir: PathBuf) {
    let _ = CACHE_DIR.set(dir);
}

fn cache_file() -> Option<PathBuf> {
    Some(CACHE_DIR.get()?.join("player.json"))
}

fn current() -> &'static Mutex<Option<Cached>> {
    CURRENT.get_or_init(|| Mutex::new(None))
}

// готовый solver этого плеера: из памяти, иначе из диска, иначе качаем скрипт
pub async fn solver() -> Result<Arc<Solver>, String> {
    if let Ok(guard) = current().lock() {
        if let Some(cached) = guard.as_ref() {
            if cached.at.elapsed() < SOLVER_TTL {
                return Ok(cached.solver.clone());
            }
        }
    }
    let cache = cache_file();
    let id = player_id().await?;
    if let Some(kept) = kept(cache.as_deref(), &id) {
        if let Some(reason) = kept.unreadable {
            return Err(format!("player {id} не читается: {reason}"));
        }
        log::debug!("[deobf] плеер {id} из кэша, {} байт", kept.code.len());
        let script = Script {
            id: kept.id,
            sts: kept.sts,
            code: kept.code,
            prepared: true,
        };
        return start_and_remember(script, cache).await;
    }
    let script = download(id).await?;
    start_and_remember(script, cache).await
}

// solver собирается на своем потоке и это занимает секунды на холодную,
// поэтому не в рабочем потоке рантайма
async fn start_and_remember(script: Script, cache: Option<PathBuf>) -> Result<Arc<Solver>, String> {
    let solver = tauri::async_runtime::spawn_blocking(move || Solver::start(script, cache))
        .await
        .map_err(|err| format!("поток solver'а не дождался: {err}"))??;
    let solver = Arc::new(solver);
    if let Ok(mut guard) = current().lock() {
        *guard = Some(Cached {
            solver: solver.clone(),
            at: Instant::now(),
        });
    }
    Ok(solver)
}

// сменился плеер или url перестал отдаваться: следующий резолв должен взять
// свежий скрипт, а не тот же solver
pub fn invalidate() {
    if let Ok(mut guard) = current().lock() {
        *guard = None;
    }
}

// греем solver в фоне после первого удачного резолва быстрым клиентом: холодный
// разбор плеера занимает почти минуту, и пусть она пройдет мимо ушей
pub fn warm_in_background() {
    if WARMING.swap(true, Ordering::Relaxed) {
        return;
    }
    tauri::async_runtime::spawn(async {
        match solver().await {
            Ok(_) => log::debug!("[deobf] solver прогрет в фоне"),
            Err(err) => log::warn!("[deobf] solver не прогрелся: {err}"),
        }
    });
}

#[derive(Clone, Debug)]
struct Script {
    id: String,
    sts: u32,
    code: String,
    prepared: bool,
}

#[derive(Deserialize, Serialize)]
struct Kept {
    id: String,
    sts: u32,
    bundle: String,
    code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unreadable: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Solved {
    pub sig: Option<String>,
    pub n: Option<String>,
}

struct Job {
    sig: Option<String>,
    n: Option<String>,
    reply: tokio::sync::oneshot::Sender<Result<Solved, String>>,
}

// ручка к потоку с quickjs: сам контекст живет только там, наружу отдается канал
pub struct Solver {
    sts: u32,
    jobs: tokio::sync::mpsc::UnboundedSender<Job>,
}

impl Solver {
    pub fn sts(&self) -> u32 {
        self.sts
    }

    fn start(script: Script, cache: Option<PathBuf>) -> Result<Self, String> {
        let (jobs, queue) = tokio::sync::mpsc::unbounded_channel::<Job>();
        let (ready, started) = mpsc::channel::<Result<(), String>>();
        let id = script.id.clone();
        let sts = script.sts;
        std::thread::Builder::new()
            .name(format!("ytmusic-deobf-{id}"))
            .stack_size(OS_STACK)
            .spawn(move || serve(script, cache, queue, ready))
            .map_err(|err| format!("поток solver'а не поднялся: {err}"))?;
        started
            .recv()
            .map_err(|_| "поток solver'а умер на старте".to_string())??;
        Ok(Self { sts, jobs })
    }

    pub async fn solve(&self, sig: Option<&str>, n: Option<&str>) -> Result<Solved, String> {
        if sig.is_none() && n.is_none() {
            return Ok(Solved::default());
        }
        let (reply, answer) = tokio::sync::oneshot::channel();
        self.jobs
            .send(Job {
                sig: sig.map(str::to_string),
                n: n.map(str::to_string),
                reply,
            })
            .map_err(|_| "solver уже не работает".to_string())?;
        answer
            .await
            .map_err(|_| "solver бросил запрос".to_string())?
    }
}

fn serve(
    script: Script,
    cache: Option<PathBuf>,
    mut queue: tokio::sync::mpsc::UnboundedReceiver<Job>,
    ready: mpsc::Sender<Result<(), String>>,
) {
    let prepared = prepare(&script, cache.as_deref());
    drop(script);
    // рантайм держим рядом с контекстом до конца потока: контекст на нем живет
    let (_runtime, context) = match prepared {
        Ok(both) => {
            if ready.send(Ok(())).is_err() {
                return;
            }
            both
        }
        Err(error) => {
            let _ = ready.send(Err(error));
            return;
        }
    };
    while let Some(job) = queue.blocking_recv() {
        let answered = answer(&context, job.sig.as_deref(), job.n.as_deref());
        let _ = job.reply.send(answered);
    }
}

fn prepare(
    script: &Script,
    cache: Option<&Path>,
) -> Result<(rquickjs::Runtime, rquickjs::Context), String> {
    match script.prepared {
        true => log::debug!("[deobf] quickjs под готовый solver"),
        false => log::debug!(
            "[deobf] quickjs разбирает плеер {}, это занимает секунды",
            script.id
        ),
    }
    let runtime = rquickjs::Runtime::new().map_err(|err| format!("js runtime: {err}"))?;
    runtime.set_max_stack_size(JS_STACK);
    runtime.set_memory_limit(MEMORY);
    let context =
        rquickjs::Context::full(&runtime).map_err(|err| format!("js context: {err}"))?;
    let started = Instant::now();
    let installed = context.with(|ctx| {
        let sources: [(Option<&str>, &str); 4] = match script.prepared {
            true => [(Some("prelude"), PRELUDE), (None, ""), (None, ""), (None, "")],
            false => [
                (Some("prelude"), PRELUDE),
                (Some("meriyah"), MERIYAH),
                (Some("astring"), ASTRING),
                (Some("solver"), SOLVER),
            ],
        };
        for (name, source) in sources.into_iter() {
            let Some(name) = name else { continue };
            ctx.eval::<(), _>(source)
                .map_err(|error| report(&ctx, error))
                .map_err(|error| format!("js {name}: {error}"))?;
        }

        let solver = match script.prepared {
            true => script.code.clone(),
            false => {
                ctx.globals()
                    .set("__player", script.code.as_str())
                    .map_err(|error| report(&ctx, error))
                    .map_err(|error| format!("js player: {error}"))?;
                let solver: String = ctx
                    .eval(PREPROCESS)
                    .map_err(|error| report(&ctx, error))
                    .map_err(|error| format!("js preprocess: {error}"))?;
                keep(cache, script, &solver, None);
                solver
            }
        };

        ctx.globals()
            .set("__solver", solver.as_str())
            .map_err(|error| report(&ctx, error))
            .map_err(|error| format!("js solver: {error}"))?;
        ctx.eval::<(), _>(INSTALL)
            .map_err(|error| report(&ctx, error))
            .map_err(|error| format!("js install: {error}"))?;
        Ok::<_, String>(())
    });
    if let Err(error) = installed {
        log::warn!("[deobf] плеер {} не разобрался за {:?}: {error}", script.id, started.elapsed());
        keep(cache, script, "", Some(&error));
        return Err(error);
    }
    log::debug!("[deobf] solver установлен за {:?}", started.elapsed());
    runtime.run_gc();
    Ok((runtime, context))
}

fn keep(cache: Option<&Path>, script: &Script, solver: &str, unreadable: Option<&str>) {
    let Some(path) = cache else {
        return;
    };
    let kept = Kept {
        id: script.id.clone(),
        sts: script.sts,
        bundle: bundle().to_string(),
        code: solver.to_owned(),
        unreadable: unreadable.map(str::to_owned),
    };
    if let Err(error) = store(path, &kept) {
        log::warn!("[deobf] кэш solver'а не записался: {error}");
    }
}

fn store(path: &Path, kept: &Kept) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| format!("каталог кэша: {err}"))?;
    }
    let body = serde_json::to_vec(kept).map_err(|err| format!("solver не сериализуется: {err}"))?;
    let temp = path.with_extension(format!("{}.tmp", std::process::id()));
    std::fs::write(&temp, body).map_err(|err| format!("записать {}: {err}", temp.display()))?;
    if let Err(error) = std::fs::rename(&temp, path) {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("заменить {}: {error}", path.display()));
    }
    Ok(())
}

fn kept(cache: Option<&Path>, id: &str) -> Option<Kept> {
    let body = std::fs::read(cache?).ok()?;
    let kept: Kept = serde_json::from_slice(&body).ok()?;
    if kept.id != id {
        log::debug!("[deobf] в кэше плеер {}, нужен {id}", kept.id);
        return None;
    }
    if kept.bundle != bundle() {
        log::debug!(
            "[deobf] кэш от бандла {}, текущий {}",
            kept.bundle,
            bundle()
        );
        return None;
    }
    Some(kept)
}

// отличает кэш одного бандла js от другого: поменяли любой файл или сборку
// плеера, и старый solver больше не берем
fn bundle() -> &'static str {
    static BUNDLE: OnceLock<String> = OnceLock::new();
    BUNDLE.get_or_init(|| {
        let mut hasher = DefaultHasher::new();
        for source in [PRELUDE, MERIYAH, ASTRING, SOLVER, VARIANT] {
            source.hash(&mut hasher);
        }
        format!("{:016x}", hasher.finish())
    })
}

const PREPROCESS: &str = r#"
var __prepared = jsc.default({
  type: "player",
  player: __player,
  requests: [],
  output_preprocessed: true,
});
__player = null;
var __code = __prepared.preprocessed_player;
__prepared = null;
__code
"#;

const INSTALL: &str = r#"
globalThis.__solvers = { sig: null, n: null };
Function("_result", __solver)(__solvers);
__solver = null;
if (!__solvers.sig && !__solvers.n) {
  throw "скрипт плеера не дал solver";
}
"#;

const RUN: &str = r#"
(function () {
  try {
    return JSON.stringify({
      sig: __sig === null || __sig === undefined ? null : __solvers.sig(__sig),
      n: __n === null || __n === undefined ? null : __solvers.n(__n),
    });
  } catch (error) {
    return JSON.stringify({ error: error instanceof Error ? error.message : String(error) });
  }
})()
"#;

fn answer(
    context: &rquickjs::Context,
    sig: Option<&str>,
    n: Option<&str>,
) -> Result<Solved, String> {
    let output: String = context.with(|ctx| {
        ctx.globals()
            .set("__sig", sig)
            .map_err(|error| report(&ctx, error))
            .map_err(|error| format!("js sig: {error}"))?;
        ctx.globals()
            .set("__n", n)
            .map_err(|error| report(&ctx, error))
            .map_err(|error| format!("js n: {error}"))?;
        ctx.eval::<String, _>(RUN)
            .map_err(|error| report(&ctx, error))
            .map_err(|error| format!("js run: {error}"))
    })?;
    let parsed: serde_json::Value =
        serde_json::from_str(&output).map_err(|err| format!("solver вернул не json: {err}"))?;
    if let Some(error) = parsed.get("error").and_then(serde_json::Value::as_str) {
        return Err(format!("solver упал: {}", first_line(error)));
    }
    let answered = |key: &str, wanted: bool| -> Result<Option<String>, String> {
        match wanted {
            false => Ok(None),
            true => parsed
                .get(key)
                .and_then(serde_json::Value::as_str)
                .map(|found| Some(found.to_string()))
                .ok_or_else(|| format!("solver не вернул {key}")),
        }
    };
    Ok(Solved {
        sig: answered("sig", sig.is_some())?,
        n: answered("n", n.is_some())?,
    })
}

fn report(ctx: &rquickjs::Ctx<'_>, error: rquickjs::Error) -> String {
    if !matches!(error, rquickjs::Error::Exception) {
        return error.to_string();
    }
    let caught = ctx.catch();
    if let Some(exception) = caught.as_exception() {
        if let Some(message) = exception.message() {
            return message;
        }
    }
    match caught.as_string().and_then(|text| text.to_string().ok()) {
        Some(thrown) => thrown,
        None => "solver бросил значение без описания".to_string(),
    }
}

fn first_line(text: &str) -> &str {
    text.lines().next().unwrap_or(text)
}

// id текущего плеера: iframe_api называет его в адресе скрипта
async fn player_id() -> Result<String, String> {
    let body = crate::api::core::http::http()
        .get(IFRAME_URL)
        .send()
        .await
        .map_err(|err| format!("iframe_api: {err}"))?
        .text()
        .await
        .map_err(|err| format!("iframe_api: {err}"))?;
    let pattern = regex::Regex::new(r"player\\?/([0-9a-fA-F]{8})\\?/").expect("валидный шаблон");
    pattern
        .captures(&body)
        .map(|found| found[1].to_string())
        .ok_or_else(|| "iframe_api не назвал плеер".to_string())
}

async fn download(id: String) -> Result<Script, String> {
    let url = format!("https://www.youtube.com/s/player/{id}/{VARIANT}");
    let response = crate::api::core::http::http()
        .get(&url)
        .send()
        .await
        .map_err(|err| format!("скрипт плеера: {err}"))?;
    if !response.status().is_success() {
        return Err(format!("скрипт плеера {id}: http {}", response.status()));
    }
    let code = response
        .text()
        .await
        .map_err(|err| format!("скрипт плеера: {err}"))?;
    let sts = signature_timestamp(&code)
        .ok_or_else(|| format!("в скрипте плеера {id} нет signatureTimestamp"))?;
    log::debug!("[deobf] плеер {id}, sts {sts}, {} байт", code.len());
    Ok(Script {
        id,
        sts,
        code,
        prepared: false,
    })
}

fn signature_timestamp(code: &str) -> Option<u32> {
    let pattern = regex::Regex::new(r"signatureTimestamp:(\d+)").expect("валидный шаблон");
    pattern.captures(code)?[1].parse().ok()
}

// signatureCipher это строка запроса: s, sp и сам url. подпись и n считает
// solver, после чего url склеивается заново
pub async fn decipher(cipher: &str, solver: &Solver) -> Result<String, String> {
    let mut url = None;
    let mut signature = None;
    let mut parameter = "signature".to_string();
    for (key, value) in url::form_urlencoded::parse(cipher.as_bytes()) {
        match key.as_ref() {
            "url" => url = Some(value.into_owned()),
            "s" => signature = Some(value.into_owned()),
            "sp" => parameter = value.into_owned(),
            _ => {}
        }
    }
    let url = url.ok_or_else(|| "signatureCipher без url".to_string())?;
    let mut parsed = url::Url::parse(&url).map_err(|err| format!("url потока: {err}"))?;
    let n = parsed
        .query_pairs()
        .find(|(key, _)| key == "n")
        .map(|(_, value)| value.into_owned());
    let solved = solver.solve(signature.as_deref(), n.as_deref()).await?;
    let mut pairs: Vec<(String, String)> = parsed
        .query_pairs()
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    if let Some(sig) = solved.sig {
        set_param(&mut pairs, &parameter, sig);
    }
    if let Some(n) = solved.n {
        set_param(&mut pairs, "n", n);
    }
    parsed
        .query_pairs_mut()
        .clear()
        .extend_pairs(pairs.iter().map(|(key, value)| (key.as_str(), value.as_str())));
    Ok(parsed.to_string())
}

fn set_param(pairs: &mut Vec<(String, String)>, key: &str, value: String) {
    match pairs.iter_mut().find(|(name, _)| name == key) {
        Some(slot) => slot.1 = value,
        None => pairs.push((key.to_string(), value)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_signature_timestamp() {
        let code = "referer:document.location.toString(),signatureTimestamp:20675},a=g.Bd()";
        assert_eq!(signature_timestamp(code), Some(20675));
        assert_eq!(signature_timestamp("var a=1"), None);
    }

    #[test]
    fn bundle_is_stable() {
        assert_eq!(bundle().len(), 16);
        assert_eq!(bundle(), bundle());
    }

    #[test]
    fn keeps_a_cache_from_this_bundle() {
        let path = std::env::temp_dir().join("aether-deobf-match.json");
        let stored = Kept {
            id: "b1558f06".into(),
            sts: 20675,
            bundle: bundle().into(),
            code: "var x=1".into(),
            unreadable: None,
        };
        store(&path, &stored).expect("кэш пишется");
        assert_eq!(kept(Some(&path), "b1558f06").map(|found| found.sts), Some(20675));
        assert!(kept(Some(&path), "0d2d49a1").is_none());
        let _ = std::fs::remove_file(&path);
    }
}
