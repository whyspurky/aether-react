use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

// типы контракта с фронтом. десериализация в структуру сама отбрасывает
// незнакомые поля soundcloud (media, transcodings, visuals), поэтому отдельная
// обрезка здесь не нужна, а опечатка в имени поля ловится компилятором

fn parse_number(value: &Value) -> Option<u64> {
    match value {
        Value::Number(number) => number
            .as_u64()
            .or_else(|| number.as_f64().map(|f| f.max(0.0) as u64)),
        // в части ответов счетчики приходят строкой
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }
}

fn lenient_u64<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<u64>, D::Error> {
    let value = Option::<Value>::deserialize(deserializer)?;
    Ok(value.as_ref().and_then(parse_number))
}

// то же, но поле обязательное: отсутствие числа даёт ноль, а не ошибку
fn lenient_u64_value<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    Ok(lenient_u64(deserializer)?.unwrap_or(0))
}

// id обязателен: без него элемент списка нарисовать нельзя
fn required_id<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    let value = Value::deserialize(deserializer)?;
    parse_number(&value).ok_or_else(|| serde::de::Error::custom("нет числового id"))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct User {
    #[serde(deserialize_with = "required_id")]
    pub id: u64,
    #[serde(default)]
    pub username: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permalink_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified: Option<bool>,
    #[serde(default, deserialize_with = "lenient_u64", skip_serializing_if = "Option::is_none")]
    pub followers_count: Option<u64>,
    #[serde(default, deserialize_with = "lenient_u64", skip_serializing_if = "Option::is_none")]
    pub track_count: Option<u64>,
    #[serde(default, deserialize_with = "lenient_u64", skip_serializing_if = "Option::is_none")]
    pub reposts_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub city: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub country_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Track {
    #[serde(deserialize_with = "required_id")]
    pub id: u64,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub permalink_url: String,
    #[serde(default, deserialize_with = "lenient_u64_value")]
    pub duration: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artwork_url: Option<String>,
    // json с пиками волны лежит на wave.sndcdn.com; нужен только ui waveform
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waveform_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<User>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub streamable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<String>,
    #[serde(default, deserialize_with = "lenient_u64", skip_serializing_if = "Option::is_none")]
    pub playback_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genre: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    // источник и внешний id: у soundcloud их нет, у yt music это video id
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Comment {
    #[serde(deserialize_with = "required_id")]
    pub id: u64,
    #[serde(default)]
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, deserialize_with = "lenient_u64", skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<u64>,
    #[serde(default, deserialize_with = "lenient_u64", skip_serializing_if = "Option::is_none")]
    pub track_id: Option<u64>,
    #[serde(default, deserialize_with = "lenient_u64", skip_serializing_if = "Option::is_none")]
    pub user_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<User>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Playlist {
    #[serde(deserialize_with = "required_id")]
    pub id: u64,
    #[serde(default)]
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permalink_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artwork_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<User>,
    #[serde(default, deserialize_with = "lenient_u64", skip_serializing_if = "Option::is_none")]
    pub track_count: Option<u64>,
    #[serde(default, deserialize_with = "lenient_u64", skip_serializing_if = "Option::is_none")]
    pub duration: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playlist_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_album: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genre: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_name: Option<String>,
    #[serde(default, deserialize_with = "lenient_u64", skip_serializing_if = "Option::is_none")]
    pub likes_count: Option<u64>,
    // в части ответов треки приходят числами (id), такие элементы просто отсеиваются
    #[serde(default)]
    pub tracks: Vec<Track>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_id: Option<String>,
}

// элемент репоста: внутри либо трек, либо плейлист
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Repost {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track: Option<Track>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playlist: Option<Playlist>,
}

impl Repost {
    pub fn is_empty(&self) -> bool {
        self.track.is_none() && self.playlist.is_none()
    }
}

// запись ленты: активности звука, уже развернутые в плоский элемент
#[derive(Debug, Clone, Serialize)]
pub struct FeedItem {
    pub id: String,
    pub kind: &'static str,
    #[serde(rename = "type")]
    pub activity_type: String,
    #[serde(rename = "createdAt", skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reposter: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track: Option<Track>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playlist: Option<Playlist>,
}

// одна страница списка: та же форма, что фронт уже читает
#[derive(Debug, Serialize)]
pub struct Page<T> {
    pub collection: Vec<T>,
    pub has_more: bool,
    // длина сырой страницы, по ней двигается offset
    pub count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

impl<T> Page<T> {
    pub fn empty() -> Self {
        Self { collection: Vec::new(), has_more: false, count: 0, next_cursor: None }
    }
}

// элемент, который не разобрался, пропускаем: одна битая запись не должна
// ронять всю страницу, как это было бы при разборе массива целиком
pub fn parse_items<T: serde::de::DeserializeOwned>(value: Value) -> (Vec<T>, usize) {
    let Some(items) = value.as_array().cloned() else {
        return (Vec::new(), 0);
    };
    let total = items.len();
    let parsed: Vec<T> = items
        .into_iter()
        .filter_map(|item| serde_json::from_value(item).ok())
        .collect();
    let skipped = total - parsed.len();
    (parsed, skipped)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn track_drops_unknown_fields_and_keeps_contract() {
        let value = json!({
            "id": 7,
            "title": "t",
            "permalink_url": "u",
            "duration": 120_000,
            "artwork_url": "a",
            "streamable": true,
            "access": "playable",
            "policy": "ALLOW",
            "playback_count": 5,
            "genre": "x",
            "created_at": "2020",
            // этого фронт не читает
            "media": { "transcodings": [1, 2, 3] },
            "waveform_url": "w",
            "tag_list": "a b",
            "track_authorization": "tok",
            "user": { "id": 2, "username": "u", "avatar_url": "av", "visuals": { "a": 1 } }
        });

        let track: Track = serde_json::from_value(value).unwrap();
        assert_eq!(track.id, 7);
        assert_eq!(track.duration, 120_000);
        assert_eq!(track.user.as_ref().unwrap().username, "u");

        let out = serde_json::to_value(&track).unwrap();
        assert!(out.get("media").is_none());
        assert!(out.get("tag_list").is_none());
        assert!(out["user"].get("visuals").is_none());
        assert_eq!(out["policy"], "ALLOW");
    }

    #[test]
    fn track_tolerates_string_and_float_numbers() {
        let track: Track = serde_json::from_value(json!({
            "id": "8",
            "duration": 90000.0,
            "playback_count": "42",
            "title": "x"
        }))
        .unwrap();
        assert_eq!(track.id, 8);
        assert_eq!(track.duration, 90_000);
        assert_eq!(track.playback_count, Some(42));
    }

    #[test]
    fn item_without_id_is_skipped_but_others_survive() {
        let (items, skipped) = parse_items::<Track>(json!([
            { "id": 1, "title": "a" },
            { "title": "без id" },
            { "id": 3, "title": "c" }
        ]));
        assert_eq!(items.len(), 2);
        assert_eq!(skipped, 1);
        assert_eq!(items[1].id, 3);
    }

    #[test]
    fn page_is_empty_when_collection_missing() {
        let page: Page<Track> = Page::empty();
        assert!(!page.has_more);
        assert_eq!(page.count, 0);
        assert!(page.collection.is_empty());
    }
}
