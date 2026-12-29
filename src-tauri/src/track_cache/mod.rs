mod anon;
pub mod chunked;
mod commands;
pub(crate) mod hls;
pub mod http;
mod partial;
pub mod prefetch_scheduler;
pub mod range_limit;
mod spool;
pub mod stream_resolver;
pub mod state;

pub use commands::*;
pub use state::TrackCacheState;

// ожидаемая длина трека из метаданных рядом с файлом: нужна скану тишины по краям
pub(crate) fn cached_duration_ms(path: &std::path::Path) -> Option<u32> {
    state::cached_duration_ms(path)
}

pub fn init(
    cache_root: std::path::PathBuf,
    offline_dir: std::path::PathBuf,
) -> Result<TrackCacheState, String> {
    // частичный кэш лежит рядом с temp и offline и переживает перезапуск
    partial::init(&cache_root);
    TrackCacheState::init(cache_root, offline_dir)
}
