import { api } from '@lib/api';
import type { Track } from '@store/types';
import { pickBest, searchQueries, type PickOptions } from './scorer';
import { isExcluded, rememberSpeed } from './state';
import type { AltProvider } from './types';

const SEARCH_LIMIT = 20;
// у yt music вместо offset курсор, поэтому листаем только по одному запросу
const PRIMARY_PAGES = 2;
const QUERY_LIMIT = 3;
// у видео длина берется из субтитра и может врать на пару секунд
const YT_SLACK_MS = 7_000;
// копия с чужой платформы: допуск уже, название почти точное
const CROSS_SLACK_MS = 5_000;
const CROSS_MIN_TITLE = 0.9;

// у yt music нет ни access, ни policy: доступность видна только по streamable
function acceptCandidate(candidate: Track): boolean {
  if (candidate.streamable === false) return false;
  return !isExcluded(candidate);
}

function pickOptions(
  rejectedIds: ReadonlySet<number> | undefined,
  crossSource: boolean
): PickOptions {
  return crossSource
    ? { rejectedIds, accept: acceptCandidate, slackMs: CROSS_SLACK_MS, minTitle: CROSS_MIN_TITLE }
    : { rejectedIds, accept: acceptCandidate, slackMs: YT_SLACK_MS };
}

function pickWith(target: Track, candidates: Track[], options: PickOptions): Track | null {
  const best = pickBest(target, candidates, options);
  if (!best) return null;
  // компенсация темпа запоминается здесь: плеер спросит ее по id копии
  rememberSpeed(best.track.id, best.speed);
  return best.track;
}

// страница поиска yt music: курсор вместо offset
async function searchPage(
  track: Track,
  query: string,
  cursor: string | undefined,
  options: PickOptions
): Promise<{ best: Track | null; cursor?: string }> {
  const page = await api.ytSearchTracks(query, SEARCH_LIMIT, cursor);
  const best = pickWith(track, page.items, options);
  if (import.meta.env?.DEV) {
    console.info(
      `[alt:yt] ${track.id}: "${query}"${cursor ? '@next' : ''} -> ${page.items.length}, ${
        best ? `копия ${best.id}` : 'нет'
      }`
    );
  }
  return { best, cursor: page.cursor };
}

export const ytmusicProvider: AltProvider = {
  source: 'ytmusic',
  owns: (track) => track.source === 'ytmusic',
  find: async (track, { rejectedIds, crossSource }) => {
    const queries = searchQueries(track, QUERY_LIMIT);
    if (!queries.length) return null;
    const options = pickOptions(rejectedIds, crossSource);

    // первый заход по всем запросам сразу, как у sc: старт не должен ждать очереди
    const first = await Promise.all(
      queries.map((query) => searchPage(track, query, undefined, options).catch(() => null))
    );
    const hit = first.find((page) => page?.best)?.best ?? null;
    if (hit) return hit;

    // главный запрос листаем дальше по курсору
    let cursor = first[0]?.cursor;
    for (let page = 1; page < PRIMARY_PAGES && cursor; page++) {
      const next = await searchPage(track, queries[0], cursor, options).catch(() => null);
      if (next?.best) return next.best;
      cursor = next?.cursor;
    }
    return null;
  },
};
