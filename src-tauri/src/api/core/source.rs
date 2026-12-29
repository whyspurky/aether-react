use serde::{Deserialize, Serialize};

// источник трека. новый сервис добавляется здесь и в своей папке api
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Soundcloud,
    Ytmusic,
}

impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Soundcloud => "soundcloud",
            Self::Ytmusic => "ytmusic",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "soundcloud" | "sc" => Some(Self::Soundcloud),
            "ytmusic" | "youtube" | "youtube_music" | "yt" => Some(Self::Ytmusic),
            _ => None,
        }
    }

    // source читается из самого id: у yt music выставлен 52-й бит хэшем.
    // 52 бита выбраны специально: js не теряет точность до 2^53, а soundcloud
    // id снежинки и близко не дотягивают до 2^52
    pub fn from_track_id(id: u64) -> Self {
        if id & YT_BIT != 0 {
            Self::Ytmusic
        } else {
            Self::Soundcloud
        }
    }
}

// маркер источника в числовом id, старше него только биты хэша
const YT_BIT: u64 = 1 << 52;
const YT_MASK: u64 = YT_BIT - 1;

// id yt трека для кэша и плеера: 52-битный fnv1a от video id плюс маркер.
// хэш устойчив между запусками, коллизия с soundcloud id невозможна
// shortcut: 52 бита хэша без таблицы соответствий, вернуться если понадобится
// точное восстановление video id из id
pub fn yt_track_id(video_id: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in b"ytmusic:".iter().chain(video_id.as_bytes()) {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    (hash & YT_MASK) | YT_BIT
}

// id плейлиста или альбома yt music: тот же приём, отдельный префикс
pub fn yt_playlist_id(browse_id: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in b"ytmusic:playlist:".iter().chain(browse_id.as_bytes()) {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    (hash & YT_MASK) | YT_BIT
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn yt_id_keeps_source_and_is_stable() {
        let id = yt_track_id("dQw4w9WgXcQ");
        assert_eq!(Source::from_track_id(id), Source::Ytmusic);
        assert_eq!(yt_track_id("dQw4w9WgXcQ"), id);
        assert_ne!(yt_track_id("dQw4w9WgXcQ"), yt_track_id("dQw4w9WgXcR"));
    }

    #[test]
    fn soundcloud_ids_stay_soundcloud() {
        assert_eq!(Source::from_track_id(1), Source::Soundcloud);
        assert_eq!(Source::from_track_id(1 << 51), Source::Soundcloud);
        assert_eq!(Source::from_track_id(1 << 52), Source::Ytmusic);
    }

    #[test]
    fn source_parses_aliases() {
        assert_eq!(Source::parse("youtube"), Some(Source::Ytmusic));
        assert_eq!(Source::parse("soundcloud"), Some(Source::Soundcloud));
        assert_eq!(Source::parse("spotify"), None);
    }
}
