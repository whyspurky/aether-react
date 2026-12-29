import { api } from '@lib/api';
import type { Track } from '@store/types';
import { DURATION_SLACK_MS, pickBest, searchQueries, type PickOptions } from './scorer';
import { isExcluded, rememberSpeed } from './state';
import type { AltProvider } from './types';

const SEARCH_LIMIT = 20;
// сколько страниц листаем по главному запросу: копия часто лежит ниже топ-20
const PRIMARY_PAGES = 3;
const QUERY_LIMIT = 4;
// копия с чужой платформы: допуск по длине уже, название почти точное
const CROSS_SLACK_MS = 5_000;
const CROSS_MIN_TITLE = 0.9;

// sc помечает недоступное в этом регионе или за подпиской
export function isLocked(track: Track): boolean {
  return (
    track.access === 'preview' ||
    track.access === 'blocked' ||
    track.policy === 'SNIP' ||
    track.policy === 'BLOCK'
  );
}

function acceptCandidate(candidate: Track): boolean {
  if (candidate.streamable === false || isLocked(candidate)) return false;
  return !isExcluded(candidate);
}

function pickOptions(
  rejectedIds: ReadonlySet<number> | undefined,
  crossSource: boolean
): PickOptions {
  return crossSource
    ? { rejectedIds, accept: acceptCandidate, slackMs: CROSS_SLACK_MS, minTitle: CROSS_MIN_TITLE }
    : { rejectedIds, accept: acceptCandidate, slackMs: DURATION_SLACK_MS };
}

// выбор копии среди готовых кандидатов: общий вход для поиска и тестов
export function pickAltUpload(
  target: Track,
  candidates: Track[],
  rejectedIds?: ReadonlySet<number>
): Track | null {
  return pickWith(target, candidates, pickOptions(rejectedIds, false));
}

function pickWith(target: Track, candidates: Track[], options: PickOptions): Track | null {
  const best = pickBest(target, candidates, options);
  if (!best) return null;
  // компенсация темпа запоминается здесь: плеер спросит ее по id копии
  rememberSpeed(best.track.id, best.speed);
  return best.track;
}

// одна страница поиска sc: offset вместо курсора
async function searchPage(
  track: Track,
  query: string,
  page: number,
  options: PickOptions
): Promise<Track | null> {
  const results = await api.searchTracks(query, SEARCH_LIMIT, page * SEARCH_LIMIT);
  const best = pickWith(track, results, options);
  if (import.meta.env?.DEV) {
    console.info(
      `[alt] ${track.id}: "${query}"@${page * SEARCH_LIMIT} -> ${results.length}, ${
        best ? `копия ${best.id}` : 'нет'
      }`
    );
  }
  // пустая страница значит результаты кончились
  if (!best && results.length < SEARCH_LIMIT) return null;
  return best;
}

export const soundcloudProvider: AltProvider = {
  source: 'soundcloud',
  owns: (track) => (track.source ?? 'soundcloud') === 'soundcloud',
  find: async (track, { rejectedIds, crossSource }) => {
    const queries = searchQueries(track, QUERY_LIMIT);
    if (!queries.length) return null;
    const options = pickOptions(rejectedIds, crossSource);

    // первый заход по всем запросам сразу: старт ждет один раунд сети, а не шесть
    const first = await Promise.all(
      queries.map((query) => searchPage(track, query, 0, options).catch(() => null))
    );
    const hit = first.find((candidate) => candidate !== null) ?? null;
    if (hit) return hit;

    // в топ-20 нужной копии часто нет: листаем вглубь только главный запрос
    for (let page = 1; page < PRIMARY_PAGES; page++) {
      const deeper = await searchPage(track, queries[0], page, options).catch(() => null);
      if (deeper) return deeper;
    }
    return null;
  },
};
