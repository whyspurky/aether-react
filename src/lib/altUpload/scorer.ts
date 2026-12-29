import type { Track } from '@store/types';

// короче 30 секунд это скорее превью, чем песня
export const PREVIEW_MS = 30_000;
// копия может разойтись по длине с оригиналом на 15 с: другой мастеринг,
// обрезанное интро или аутро. время в плеере потом берется из самого файла
export const DURATION_SLACK_MS = 15_000;
// а вот сам файл обязан совпадать со своими метаданными: расхождение значит
// обрезанную или чужую загрузку
const FILE_SLACK_MS = 5_000;
// насколько название копии должно быть похоже на оригинал
export const MIN_SIMILARITY = 0.55;
// ниже этого скора копия не стоит подмены: лучше превью, чем чужой трек
const MIN_SCORE = 5;
// у слоу и спид апа артиста не проверяем, поэтому название должно быть почти точным
const MIN_SPEED_TITLE = 0.9;
// в каких пределах копия может разойтись по длине из-за смены скорости
const SPEED_RATIO_MIN = 0.6;
const SPEED_RATIO_MAX = 1.7;

// мусор, который копии дописывают в название
const NOISE_RE =
  /[([{][^)\]}]*\b(official|audio|video|lyric|lyrics|visuali[sz]er|remaster(ed)?|hq|hd|free download|out now|premiere|explicit|clean)\b[^)\]}]*[)\]}]+/gi;
// feat/prod хвост не влияет на то, тот ли это трек
const FEAT_RE = /\b(feat|ft|featuring|prod)\b[\s\S]*$/i;
// другой аудио-вариант: это не тот же трек, подменять нельзя
const AUDIO_VARIANT_RE =
  /\b(remix|rmx|cover|instrumental|karaoke|acapella|live|edit|bootleg|mashup|flip|extended|reprise|type beat|remake|tribute|parody|8d)\b/gi;
// смена скорости: та же запись, её можно догнать транспортом
const SPEED_VARIANT_RE = /\b(slowed|reverb|sped ?up|speed ?up|nightcore)\b/gi;
const SLOWED_RE = /\b(slowed|reverb|nightcore)\b/gi;
const SPED_RE = /\b(sped ?up|speed ?up)\b/gi;
// разделители, которыми копии склеивают артиста и название
const SEPARATOR_RE = /[|/\\•·:;–—]|\s+-\s+/g;

export function fold(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// название режем по разделителям: «CUPSIZE – Василий» должно совпасть с «Василий»
export function segments(value: string): string[] {
  const cleaned = value.replace(NOISE_RE, ' ').replace(FEAT_RE, ' ');
  const parts = cleaned.split(SEPARATOR_RE);
  const out: string[] = [];
  for (const part of parts) {
    const folded = fold(part);
    if (folded) out.push(folded);
  }
  return out;
}

function tokens(value: string): string[] {
  return value ? value.split(' ').filter(Boolean) : [];
}

function digitsOf(value: string): string {
  return (value.match(/\d+/g) ?? []).sort().join(' ');
}

// доля общих слов: устойчивее, чем includes, который путает "song" и "song remix"
function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const token of a) if (b.has(token)) common += 1;
  return common / Math.max(a.size, b.size);
}

function isSubset(a: Set<string>, b: Set<string>): boolean {
  if (!a.size || a.size > b.size) return false;
  for (const token of a) if (!b.has(token)) return false;
  return true;
}

// сравнение одного куска названия: точное совпадение, вложенность или доля слов
function segmentScore(left: string, right: string): number {
  if (!left || !right) return 0;
  if (left === right) return 1;
  const a = new Set(tokens(left));
  const b = new Set(tokens(right));
  // «василий» целиком внутри «cupsize василий»: лишние слова это имя артиста
  if (isSubset(a, b) || isSubset(b, a)) return 0.92;
  return jaccard(a, b);
}

interface TitleMatch {
  score: number;
  exact: boolean;
}

function matchSegments(target: string[], candidate: string[]): TitleMatch {
  let best = 0;
  let exact = false;
  for (const left of target) {
    for (const right of candidate) {
      const score = segmentScore(left, right);
      if (score > best) best = score;
      if (score === 1) exact = true;
    }
  }
  return { score: best, exact };
}

function variantWords(re: RegExp, value: string): Set<string> {
  const words = new Set<string>();
  const global = new RegExp(re.source, 'gi');
  for (const match of value.matchAll(global)) {
    words.add(match[0].toLowerCase().replace(/\s+/g, ' '));
  }
  return words;
}

// версии должны совпадать в обе стороны: ремикс вместо оригинала и оригинал вместо
// ремикса одинаково плохи, это другое аудио
function sameAudioVariant(target: string, candidate: string): boolean {
  const targetWords = variantWords(AUDIO_VARIANT_RE, target);
  const candidateWords = variantWords(AUDIO_VARIANT_RE, candidate);
  for (const word of candidateWords) if (!targetWords.has(word)) return false;
  for (const word of targetWords) if (!candidateWords.has(word)) return false;
  return true;
}

// во сколько раз надо ускорить копию, чтобы она шла как оригинал.
// 1 обычная копия, число это компенсация слоу/спид апа, null значит не подходит
export function matchDuration(
  target: Track,
  candidate: Track,
  previewMetadata: boolean,
  slackMs = DURATION_SLACK_MS
): number | null {
  if (previewMetadata) return candidate.duration > PREVIEW_MS ? 1 : null;
  if (target.duration <= 0) return candidate.duration > PREVIEW_MS ? 1 : null;

  const targetVariant = variantWords(SPEED_VARIANT_RE, target.title).size > 0;
  const candidateVariant = variantWords(SPEED_VARIANT_RE, candidate.title).size > 0;

  // обычная копия обычного трека: расхождение только в пределах допуска
  if (!targetVariant && !candidateVariant) {
    const delta = candidate.duration - target.duration;
    // копия короче оригинала: конец полосы берется из самого файла, поэтому
    // обрезанное интро или аутро терпим вплоть до пятой части длины.
    // длиннее оригинала терпим только в пределах обычного допуска: лишние
    // 20 секунд это уже другой монтаж, а не обрезка
    if (delta < 0) {
      return -delta <= Math.max(slackMs, target.duration * 0.2) ? 1 : null;
    }
    return delta <= slackMs ? 1 : null;
  }

  // оригинал сам замедлен, а копия в обычном темпе: это другая запись
  if (targetVariant && !candidateVariant) return null;

  const ratio = candidate.duration / target.duration;
  // вариант с обеих сторон: длина должна сойтись как обычно
  if (Math.abs(candidate.duration - target.duration) <= slackMs) return 1;
  if (targetVariant) return null;
  if (ratio < SPEED_RATIO_MIN || ratio > SPEED_RATIO_MAX) return null;

  // направление должно совпадать с названием, иначе это просто другой длины трек
  const slowed = variantWords(SLOWED_RE, candidate.title).size > 0;
  const sped = variantWords(SPED_RE, candidate.title).size > 0;
  if (slowed && ratio < 1.03) return null;
  if (sped && ratio > 0.97) return null;
  return ratio;
}

// копия совпала по названию, но скачалась другой длины: значит это другая запись
export function durationMismatch(expectedMs: number, actualMs: number): boolean {
  if (expectedMs <= 0 || actualMs <= 0) return false;
  return Math.abs(expectedMs - actualMs) > FILE_SLACK_MS;
}

// запросы для поиска копии: от самого точного к самому широкому
export function searchQueries(track: Track, limit = 4): string[] {
  const targetSegments = segments(track.title);
  const artist = segments(track.user?.username ?? '').join(' ');
  // самый длинный кусок названия, который не является именем артиста
  const titleSegment =
    [...targetSegments].sort((a, b) => b.length - a.length).find((part) => part !== artist) ??
    targetSegments[0] ??
    '';
  const full = targetSegments.join(' ');
  // сначала голое название: копии часто залиты без упоминания артиста
  return [...new Set([titleSegment, `${artist} ${titleSegment}`.trim(), full])]
    .filter((query) => query.length > 0)
    .slice(0, limit);
}

export interface PickOptions {
  rejectedIds?: ReadonlySet<number>;
  // фильтр платформы: доступность, политика, стрим
  accept?: (candidate: Track) => boolean;
  // сколько секунд копия может разойтись с оригиналом
  slackMs?: number;
  // ниже этого сходства названия копия не годится
  minTitle?: number;
}

export interface ScoredCandidate {
  track: Track;
  score: number;
  diff: number;
  // компенсация скорости копии: 1 значит играем как есть
  speed: number;
}

// общий скоринг для всех платформ: платформа задает только допуски и фильтры
export function pickBest(
  target: Track,
  candidates: Track[],
  options: PickOptions = {}
): ScoredCandidate | null {
  const slackMs = options.slackMs ?? DURATION_SLACK_MS;
  const minTitle = options.minTitle ?? MIN_SIMILARITY;
  const targetSegments = segments(target.title);
  if (!targetSegments.length) return null;

  const artist = fold(target.user?.username ?? '');
  // имя артиста есть у любого его трека: по нему одному подменять нельзя
  const titleSegments = targetSegments.filter((part) => part !== artist);
  const matchTarget = titleSegments.length ? titleSegments : targetSegments;
  const targetDigits = digitsOf(target.title);
  // короткое имя артиста даёт ложные совпадения по всему подряд: ищем только целым словом
  const artistRe =
    artist.length >= 3
      ? new RegExp(`(^| )${artist.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`)
      : null;

  // sc может отдать превью с длиной 30 с: тогда сверять длину копии не с чем
  const previewMetadata = target.duration > 0 && target.duration <= PREVIEW_MS;

  const scored: ScoredCandidate[] = [];

  for (const candidate of candidates) {
    if (candidate.id === target.id) continue;
    if (options.rejectedIds?.has(candidate.id)) continue;
    if (options.accept && !options.accept(candidate)) continue;

    const candidateSegments = segments(candidate.title);
    if (!candidateSegments.length) continue;

    if (!sameAudioVariant(target.title, candidate.title)) continue;
    // номер части или года в оригинале обязан повториться в копии
    if (targetDigits && digitsOf(candidate.title) !== targetDigits) continue;

    const direct = matchSegments(matchTarget, candidateSegments);
    const titleScore = direct.score;
    const exact = direct.exact;

    if (titleScore < minTitle) continue;

    // слоу и спид ап принимаем: под капотом догоним их транспортом до темпа оригинала
    const playbackSpeed = matchDuration(target, candidate, previewMetadata, slackMs);
    if (playbackSpeed === null) continue;
    const diff = target.duration > 0 ? Math.abs(candidate.duration - target.duration) : 0;
    const speedTier = variantWords(SPEED_VARIANT_RE, candidate.title).size > 0;

    // другой артист в подписи это не повод отказываться: копию мог залить кто угодно.
    // id 0 у yt music значит «неизвестен»: сравнивать его бессмысленно
    const sameArtist =
      target.user?.id !== undefined &&
      target.user.id !== 0 &&
      candidate.user?.id === target.user.id;
    // а вот имя оригинального исполнителя в названии это сильный признак нужной копии
    const candidateText = `${candidateSegments.join(' ')} ${fold(candidate.title)}`;
    const artistInTitle = artistRe !== null && artistRe.test(candidateText);
    // подпись сверяем целым словом: «muted» не подтверждает артиста «mute»
    const candidateArtist = fold(candidate.user?.username ?? '');
    const artistInByline =
      artist.length > 0 &&
      (artistRe ? artistRe.test(candidateArtist) : candidateArtist === artist);
    const artistConfirmed = sameArtist || artistInByline || artistInTitle;

    if (speedTier) {
      // артиста здесь не проверяем, зато название должно быть почти точным
      if (!exact && titleScore < MIN_SPEED_TITLE) continue;
    } else if (artist.length > 0 && !artistConfirmed) {
      // обычная копия обязана подтвердить исполнителя: лучше тишина, чем чужой трек
      continue;
    }

    let score = 0;
    if (artistInTitle) score += 8;
    if (sameArtist) score += 6;
    else if (artistInByline) score += 3;
    score += (exact ? 1 : titleScore) * 5;
    if (playbackSpeed === 1 && target.duration > 0) {
      score += 3 * Math.max(0, 1 - diff / slackMs);
    } else if (playbackSpeed !== 1) {
      // длина сходится после компенсации: считаем это полноценной копией
      score += 2;
    }
    // среди вариантов по скорости берём тот, что ближе к оригиналу
    if (playbackSpeed !== 1) score -= Math.min(2, Math.abs(playbackSpeed - 1) * 3);
    // популярная копия чаще оказывается рабочей и полной
    score += Math.min(2, Math.log10((candidate.playback_count ?? 0) + 1) * 0.5);

    scored.push({ track: candidate, score, diff, speed: playbackSpeed });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.diff - b.diff ||
      (b.track.playback_count ?? 0) - (a.track.playback_count ?? 0)
  );

  // скорость это компенсация транспортом, а не повод предпочесть худшую запись:
  // решает скор, штраф за растяжение в нем уже учтен
  return scored.find((candidate) => candidate.score >= MIN_SCORE) ?? null;
}
