import type {
  RecDiscovery,
  RecIntent,
  RecRequest,
  RecWeightedId,
  RecWeightedName,
} from '@lib/api/recommend';
import type { ProfileState } from '@store/slices/profile';
import { topArtists, topGenres, topTracks } from '@store/slices/profile';

const SEED_ARTISTS = 6;
const SEED_TRACKS = 4;
const SEED_GENRES = 3;
// миксам нужен широкий вкус: riff раздает по бакетам 28 артистов из топ-40
const MIX_SEED_ARTISTS = 40;
// слышанное это все артисты с положительным весом, а не только топ:
// иначе почти любой кандидат считается новым
const HEARD = 300;
const EXCLUDE_MAX = 300;

// окна «уже слышал»: сильный интерес прячем дольше, случайный старт почти нет
const LIKED_MS = 7 * 86_400_000;
const COMPLETED_MS = 14 * 86_400_000;
const OTHER_MS = 30 * 86_400_000;
const LIKED_WEIGHT = 7;
const COMPLETED_WEIGHT = 4;

export interface RecSeeds {
  artistSeeds: RecWeightedId[];
  trackSeeds: RecWeightedId[];
  genres: RecWeightedName[];
  heard: number[];
}

export function dedupeIds(ids: (number | undefined | null)[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

// сид-трек радио должен весить как топовый сид, иначе он теряется среди истории
export function dedupeWeighted(entries: RecWeightedId[]): RecWeightedId[] {
  const seen = new Set<number>();
  const out: RecWeightedId[] = [];
  for (const entry of entries) {
    if (!entry.id || seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

// веса вкуса приводятся к 0..1: бэкенду нужен не рейтинг, а отношение между сидами
function normalizeIds(entries: { id: number; w: number }[]): RecWeightedId[] {
  const top = entries.reduce((max, entry) => Math.max(max, entry.w), 0);
  if (top <= 0) return [];
  return entries.map((entry) => ({ id: entry.id, w: Math.max(0.05, entry.w / top) }));
}

function normalizeNames(entries: { name: string; w: number }[]): RecWeightedName[] {
  const top = entries.reduce((max, entry) => Math.max(max, entry.w), 0);
  if (top <= 0) return [];
  return entries.map((entry) => ({ name: entry.name, w: Math.max(0.05, entry.w / top) }));
}

export function profileSeeds(profile: ProfileState): RecSeeds {
  return {
    artistSeeds: normalizeIds(topArtists(profile, SEED_ARTISTS)),
    trackSeeds: normalizeIds(topTracks(profile, SEED_TRACKS)),
    genres: normalizeNames(topGenres(profile, SEED_GENRES)),
    heard: topArtists(profile, HEARD).map((artist) => artist.id),
  };
}

// сиды миксов: шире, чем у волны, иначе на пять бакетов не хватит артистов
export function mixSeeds(profile: ProfileState): RecWeightedId[] {
  return normalizeIds(topArtists(profile, MIX_SEED_ARTISTS));
}

// треки, которые не должны вернуться: окно зависит от того, насколько трек зашел.
// веса сырые, без затухания: затухание сдвигало бы сильный лайк в слабую категорию.
// capMs сужает окно: миксам хватает недели, волне нужен весь срок
export function heardWindow(profile: ProfileState, now = Date.now(), capMs?: number): number[] {
  const out: number[] = [];
  for (const track of Object.values(profile.tracks)) {
    const age = Math.max(0, now - track.updatedAt);
    const window = track.w >= LIKED_WEIGHT ? LIKED_MS : track.w >= COMPLETED_WEIGHT ? COMPLETED_MS : OTHER_MS;
    if (age >= window) continue;
    if (capMs !== undefined && age >= capMs) continue;
    out.push(track.id);
  }
  return out;
}

// локальная дата вида 2026-12-12: по ней пересобираются миксы
export function localDay(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// отношение отказов к показанному в текущей сессии волны: 0..1
export function negRateOf(feedback: { dropped: number; shown: number }): number {
  const total = feedback.dropped + feedback.shown;
  if (total <= 0) return 0;
  return Math.min(1, Math.max(0, feedback.dropped / total));
}

export function buildRecRequest(args: {
  intent: RecIntent;
  limit: number;
  seeds: RecSeeds;
  exclude: number[];
  dislikedArtists?: number[];
  discovery: RecDiscovery;
  style?: string | null;
  negRate: number;
  salt: number;
}): RecRequest {
  return {
    intent: args.intent,
    limit: args.limit,
    discovery: args.discovery,
    style: args.style ?? null,
    seedArtists: args.seeds.artistSeeds,
    seedTracks: args.seeds.trackSeeds,
    genres: args.seeds.genres,
    exclude: dedupeIds(args.exclude).slice(0, EXCLUDE_MAX),
    dislikedArtists: dedupeIds(args.dislikedArtists ?? []),
    heardArtists: args.seeds.heard,
    negRate: args.negRate,
    salt: args.salt,
  };
}
