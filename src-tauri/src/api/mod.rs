// общий слой api: http, ошибки, качество и контракт с фронтом.
// источники живут в своих папках и не знают друг о друге, кроме source.rs

pub mod core;
pub mod lyrics;
pub mod soundcloud;
pub mod ytmusic;

pub use core::http::http;
