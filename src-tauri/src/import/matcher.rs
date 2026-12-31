// сопоставление импортированных строк с нашим каталогом через обычный поиск
// порог: >=85 авто-принятие, 75..84 на ручную проверку, ниже отказ

use serde::Serialize;

use crate::api::core::models::{Track, User};
use super::parser::ImportedTrack;

pub const AUTO_ACCEPT: u8 = 85;
pub const REVIEW_FLOOR: u8 = 75;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchResult {
    pub confidence: u8,
    pub decision: &'static str,
    pub track: Track,
}

fn normalize(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut last_space = true;
    for ch in value.chars().flat_map(char::to_lowercase) {
        if ch.is_alphanumeric() {
            out.push(ch);
            last_space = false;
        } else if !last_space {
            out.push(' ');
            last_space = true;
        }
    }
    out.trim().to_string()
}

fn strip_brackets(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut depth = 0usize;
    for ch in value.chars() {
        match ch {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth = depth.saturating_sub(1),
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    out
}

fn levenshtein(left: &[char], right: &[char]) -> usize {
    if left.is_empty() {
        return right.len();
    }
    if right.is_empty() {
        return left.len();
    }
    let mut prev: Vec<usize> = (0..=right.len()).collect();
    let mut current = vec![0usize; right.len() + 1];
    for (i, a) in left.iter().enumerate() {
        current[0] = i + 1;
        for (j, b) in right.iter().enumerate() {
            let cost = usize::from(a != b);
            current[j + 1] = (prev[j + 1] + 1)
                .min(current[j] + 1)
                .min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut current);
    }
    prev[right.len()]
}

pub fn similarity(left: &str, right: &str) -> f64 {
    let left = normalize(left);
    let right = normalize(right);
    if left.is_empty() && right.is_empty() {
        return 1.0;
    }
    if left.is_empty() || right.is_empty() {
        return 0.0;
    }
    let a: Vec<char> = left.chars().collect();
    let b: Vec<char> = right.chars().collect();
    let distance = levenshtein(&a, &b);
    let max = a.len().max(b.len()) as f64;
    1.0 - distance as f64 / max
}

fn title_similarity(left: &str, right: &str) -> f64 {
    let full = similarity(left, right);
    let stripped_left = normalize(&strip_brackets(left));
    let stripped_right = normalize(&strip_brackets(right));
    let stripped = if stripped_left.is_empty() || stripped_right.is_empty() {
        0.0
    } else {
        similarity(&stripped_left, &stripped_right)
    };
    full.max(stripped)
}

fn artist_similarity(imported: Option<&str>, candidate: Option<&str>) -> f64 {
    match (imported.map(str::trim).filter(|a| !a.is_empty()), candidate.map(str::trim).filter(|a| !a.is_empty())) {
        (Some(left), Some(right)) => similarity(left, right),
        // нет одной стороны: уверенно принимать нельзя, отдаем на ручную проверку
        _ => 0.5,
    }
}

fn duration_similarity(imported: Option<u64>, candidate: u64) -> f64 {
    match imported.filter(|ms| *ms > 0) {
        Some(ms) if candidate > 0 => {
            let diff = ms.abs_diff(candidate) as f64;
            1.0 - (diff / 15_000.0).min(1.0)
        }
        _ => 0.5,
    }
}

pub fn confidence(imported: &ImportedTrack, track: &Track) -> u8 {
    let title = title_similarity(&imported.title, &track.title);
    let candidate_artist = track.user.as_ref().map(|user: &User| user.username.as_str());
    let artist = artist_similarity(imported.artist.as_deref(), candidate_artist);
    let duration = duration_similarity(imported.duration_ms, track.duration);
    let mut score = ((title * 0.65 + artist * 0.30 + duration * 0.05) * 100.0)
        .round()
        .clamp(0.0, 100.0) as u8;
    // без артиста с одной из сторон авто-принятие запрещено, только ручная проверка
    let artist_missing = |value: Option<&str>| value.map(str::trim).filter(|a| !a.is_empty()).is_none();
    if artist_missing(imported.artist.as_deref()) || artist_missing(candidate_artist) {
        score = score.min(AUTO_ACCEPT - 1);
    }
    score
}

pub fn decision_for(score: u8) -> &'static str {
    if score >= AUTO_ACCEPT {
        "accept"
    } else if score >= REVIEW_FLOOR {
        "review"
    } else {
        "reject"
    }
}

pub fn choose_match(imported: &ImportedTrack, candidates: &[Track]) -> Option<MatchResult> {
    let mut best: Option<MatchResult> = None;
    for track in candidates {
        let score = confidence(imported, track);
        if best.as_ref().is_some_and(|current| current.confidence >= score) {
            continue;
        }
        best = Some(MatchResult {
            confidence: score,
            decision: decision_for(score),
            track: track.clone(),
        });
    }
    best.filter(|result| result.decision != "reject")
}

fn search_query(entry: &ImportedTrack) -> String {
    match entry.artist.as_deref().map(str::trim).filter(|a| !a.is_empty()) {
        Some(artist) => format!("{} {}", entry.title, artist),
        None => entry.title.clone(),
    }
}

// варианты для ручного выбора: топ по уверенности без повторов одного трека
pub fn rank_matches(imported: &ImportedTrack, candidates: &[Track], limit: usize) -> Vec<MatchResult> {
    let mut ranked: Vec<MatchResult> = candidates
        .iter()
        .map(|track| {
            let score = confidence(imported, track);
            MatchResult {
                confidence: score,
                decision: decision_for(score),
                track: track.clone(),
            }
        })
        .collect();
    ranked.sort_by(|a, b| b.confidence.cmp(&a.confidence));
    let mut seen = std::collections::HashSet::new();
    ranked.retain(|result| seen.insert(result.track.id));
    ranked.truncate(limit.clamp(1, 10));
    ranked
}

pub const MANUAL_CANDIDATES_LIMIT: usize = 5;

#[tauri::command]
pub async fn import_match_one(entry: ImportedTrack) -> Result<Option<MatchResult>, String> {
    let page = crate::api::soundcloud::tracks::search_tracks(search_query(&entry), 10, 0).await?;
    Ok(choose_match(&entry, &page.collection))
}

#[tauri::command]
pub async fn import_match_candidates(entry: ImportedTrack) -> Result<Vec<MatchResult>, String> {
    let page = crate::api::soundcloud::tracks::search_tracks(search_query(&entry), 10, 0).await?;
    Ok(rank_matches(&entry, &page.collection, MANUAL_CANDIDATES_LIMIT))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn track(id: u64, title: &str, artist: &str, duration: u64) -> Track {
        serde_json::from_value(json!({
            "id": id,
            "title": title,
            "duration": duration,
            "user": { "id": id + 100, "username": artist }
        }))
        .unwrap()
    }

    fn entry(title: &str, artist: Option<&str>, duration: Option<u64>) -> ImportedTrack {
        ImportedTrack {
            title: title.into(),
            artist: artist.map(str::to_string),
            album: None,
            duration_ms: duration,
            url: None,
            line: 1,
        }
    }

    #[test]
    fn normalization_and_similarity_ignore_case_and_punctuation() {
        assert_eq!(normalize("  Hello,   WORLD!  "), "hello world");
        assert!((similarity("Hello, World!", "hello world") - 1.0).abs() < 1e-9);
        assert!(similarity("Song", "Completely Different") < 0.5);
        assert!((title_similarity("Song (Remastered 2011)", "Song") - 1.0).abs() < 1e-9);
    }

    #[test]
    fn exact_match_is_accepted_and_missing_artist_goes_to_review() {
        let candidate = track(1, "Song One", "Artist A", 200_000);
        let exact = confidence(&entry("Song One", Some("Artist A"), Some(200_000)), &candidate);
        assert_eq!(exact, 100);
        assert_eq!(decision_for(exact), "accept");
        let no_artist = confidence(&entry("Song One", None, Some(200_000)), &candidate);
        assert_eq!(decision_for(no_artist), "review");
        let no_duration = confidence(&entry("Song One", Some("Artist A"), None), &candidate);
        assert_eq!(decision_for(no_duration), "accept");
    }

    #[test]
    fn thresholds_are_exact_at_boundaries() {
        assert_eq!(decision_for(85), "accept");
        assert_eq!(decision_for(84), "review");
        assert_eq!(decision_for(75), "review");
        assert_eq!(decision_for(74), "reject");
    }

    #[test]
    fn manual_candidates_are_ranked_deduped_and_limited() {
        let imported = entry("Song One", Some("Artist A"), Some(200_000));
        let best = track(1, "Song One", "Artist A", 200_000);
        let duplicate = track(1, "Song One", "Artist A", 200_000);
        let second = track(2, "Song One Two", "Artist A", 200_000);
        let third = track(3, "Other", "Nobody", 10_000);
        let ranked = rank_matches(&imported, &[third, second.clone(), duplicate, best.clone()], 5);
        assert_eq!(ranked.iter().map(|item| item.track.id).collect::<Vec<_>>(), vec![1, 2, 3]);
        assert_eq!(ranked[0].decision, "accept");
        assert_eq!(ranked[1].decision, "review");
        assert_eq!(ranked[2].decision, "reject");
        assert_eq!(rank_matches(&imported, &[best.clone(), second], 1).len(), 1);
    }

    #[test]
    fn best_candidate_wins_and_rejected_are_dropped() {
        let good = track(1, "Song One", "Artist A", 200_000);
        let poor = track(2, "Other", "Nobody", 10_000);
        let chosen = choose_match(&entry("Song One", Some("Artist A"), Some(200_000)), &[poor.clone(), good.clone()]).unwrap();
        assert_eq!(chosen.track.id, 1);
        assert_eq!(chosen.decision, "accept");
        assert!(choose_match(&entry("unknowable zzz", Some("nobody"), None), &[poor]).is_none());
    }
}
