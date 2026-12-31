import { useCallback, useMemo } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api } from '@lib/api';
import { isRelease } from '@lib/playlist';
import { useStore } from '@store/store';
import type {
  ArtistSectionKey,
  ArtistSectionMeta,
  ArtistTab,
  ArtistTracksSort,
  Playlist,
  Track,
  User,
} from '@store/types';

const TRACKS_PAGE = 30;
const POPULAR_LIMIT = 10;
// звук отдает 429 при пачке запросов, поэтому одновременно не больше двух
const LOAD_CONCURRENCY = 2;

export function mapArtistError(error: unknown): string {
  const raw = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase();
  if (raw.includes('unauthorized') || raw.includes('401')) {
    return 'soundcloud не принял client_id, нужен свежий ключ в api/mod.rs';
  }
  if (raw.includes('429')) return 'soundcloud ограничил запросы, попробуй через минуту';
  if (raw.includes('не найдено') || raw.includes('404')) return 'артист не найден';
  if (raw.includes('сеть') || raw.includes('network')) return 'нет связи с soundcloud, проверь прокси';
  return 'не удалось загрузить';
}

const dedupeById = <T extends { id?: number | string }>(items: T[]): T[] => {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const id = item?.id;
    if (id === undefined || id === null) continue;
    const key = String(id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
};

// пока грузится профиль, шапку можно нарисовать по user из трека
function findSeedArtist(uid: number): User | null {
  const state = useStore.getState();
  const pools = [state.library.favorites, state.library.history, state.queue.tracks];
  for (const pool of pools) {
    const user = pool.find((track) => track.user?.id === uid)?.user;
    if (user) return user;
  }
  return null;
}

// общий лимит на все секции: react query запускает их сразу, звук этого не любит
let active = 0;
const waiting: (() => void)[] = [];

function abortError(): Error {
  return new DOMException('запрос отменён', 'AbortError');
}

function withLimit<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const run = () => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      active += 1;
      task()
        .then(resolve, reject)
        .finally(() => {
          active -= 1;
          waiting.shift()?.();
        });
    };
    if (active < LOAD_CONCURRENCY) {
      run();
      return;
    }
    // ушедшая страница не должна занимать очередь следующего артиста
    const onAbort = () => {
      const index = waiting.indexOf(run);
      if (index >= 0) waiting.splice(index, 1);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    waiting.push(() => {
      signal?.removeEventListener('abort', onAbort);
      run();
    });
  });
}

interface SectionPageParam {
  offset: number;
  cursor?: string;
}

interface SectionPage {
  items: (Track | User | Playlist)[];
  playlists?: Playlist[];
  hasMore: boolean;
  count?: number;
  cursor?: string;
  offset: number;
}

async function fetchSection(
  uid: number,
  key: ArtistSectionKey,
  param: SectionPageParam
): Promise<SectionPage> {
  const offset = param.offset;
  switch (key) {
    case 'popular': {
      const page = await api.getUserPopularTracks(uid, POPULAR_LIMIT);
      return { items: page.items, hasMore: false, count: page.count, offset };
    }
    case 'tracksPopular': {
      const page = await api.getUserTracks(uid, TRACKS_PAGE, offset, 'popular');
      return { items: page.items, hasMore: page.hasMore, count: page.count, cursor: page.cursor, offset };
    }
    case 'tracks': {
      // у новых треков страницы идут по курсору из next_href, числовой offset api-v2 не понимает
      const page = await api.getUserTracks(uid, TRACKS_PAGE, offset, 'new', param.cursor);
      return { items: page.items, hasMore: page.hasMore, count: page.count, cursor: page.cursor, offset };
    }
    case 'playlists': {
      const page = await api.getUserPlaylists(uid, TRACKS_PAGE, offset);
      return { items: page.items, hasMore: page.hasMore, count: page.count, offset };
    }
    case 'reposts': {
      const page = await api.getUserReposts(uid, TRACKS_PAGE, offset);
      return {
        items: page.items,
        playlists: page.playlists,
        hasMore: page.hasMore,
        count: page.count,
        offset,
      };
    }
    case 'followers': {
      const page = await api.getUserFollowers(uid, TRACKS_PAGE, offset);
      return { items: page.items, hasMore: page.hasMore, count: page.count, offset };
    }
    case 'followings': {
      const page = await api.getUserFollowings(uid, TRACKS_PAGE, offset);
      return { items: page.items, hasMore: page.hasMore, count: page.count, offset };
    }
  }
}

export type ArtistLoadMoreKey =
  | 'tracks'
  | 'tracksPopular'
  | 'playlists'
  | 'reposts'
  | 'followers'
  | 'followings';

export function useArtistPage(id: string | undefined) {
  const uid = useMemo(() => {
    const n = Number(id);
    return Number.isFinite(n) && n > 0 ? n : null;
  }, [id]);

  const entry = useStore((s) => (id ? s.artistPage.cache[id] : undefined));
  const tab = entry?.tab ?? 'overview';
  const tracksActive = tab === 'tracks';
  const playlistsActive = tab === 'overview' || tab === 'releases' || tab === 'playlists';
  // подписчики и подписки грузим только по открытию своей вкладки
  const followersActive = tab === 'followers';
  const followingsActive = tab === 'followings';
  const setArtistCache = useStore((s) => s.setArtistCache);
  const plays = useStore((s) => (uid ? s.artistScores[uid]?.plays ?? 0 : 0));
  const seed = useMemo(() => (uid ? findSeedArtist(uid) : null), [uid]);

  const profile = useQuery({
    queryKey: ['artist', uid],
    queryFn: () => api.getUser(uid as number),
    enabled: !!uid,
  });

  const popularQuery = useInfiniteQuery({
    queryKey: ['artist', uid, 'section', 'popular'],
    queryFn: ({ pageParam, signal }) =>
      withLimit(() => fetchSection(uid as number, 'popular', pageParam), signal),
    initialPageParam: { offset: 0 } as SectionPageParam,
    getNextPageParam: () => undefined,
    enabled: !!uid,
  });

  const tracksPopularQuery = useInfiniteQuery({
    queryKey: ['artist', uid, 'section', 'tracksPopular'],
    queryFn: ({ pageParam, signal }) =>
      withLimit(() => fetchSection(uid as number, 'tracksPopular', pageParam), signal),
    initialPageParam: { offset: 0 } as SectionPageParam,
    getNextPageParam: (last) =>
      last.hasMore
        ? ({ offset: last.offset + (last.count ?? last.items.length), cursor: last.cursor } as SectionPageParam)
        : undefined,
    enabled: !!uid && tracksActive,
    // длинная прокрутка не должна держать в кэше все страницы артиста
    maxPages: 10,
  });

  const tracksQuery = useInfiniteQuery({
    queryKey: ['artist', uid, 'section', 'tracks'],
    queryFn: ({ pageParam, signal }) =>
      withLimit(() => fetchSection(uid as number, 'tracks', pageParam), signal),
    initialPageParam: { offset: 0 } as SectionPageParam,
    getNextPageParam: (last) =>
      last.hasMore
        ? ({ offset: last.offset + (last.count ?? last.items.length), cursor: last.cursor } as SectionPageParam)
        : undefined,
    enabled: !!uid && tracksActive,
    // длинная прокрутка не должна держать в кэше все страницы артиста
    maxPages: 10,
  });

  const playlistsQuery = useInfiniteQuery({
    queryKey: ['artist', uid, 'section', 'playlists'],
    queryFn: ({ pageParam, signal }) =>
      withLimit(() => fetchSection(uid as number, 'playlists', pageParam), signal),
    initialPageParam: { offset: 0 } as SectionPageParam,
    getNextPageParam: (last) =>
      last.hasMore
        ? ({ offset: last.offset + (last.count ?? last.items.length), cursor: last.cursor } as SectionPageParam)
        : undefined,
    enabled: !!uid && playlistsActive,
    // длинная прокрутка не должна держать в кэше все страницы артиста
    maxPages: 10,
  });

  const repostsQuery = useInfiniteQuery({
    queryKey: ['artist', uid, 'section', 'reposts'],
    queryFn: ({ pageParam, signal }) =>
      withLimit(() => fetchSection(uid as number, 'reposts', pageParam), signal),
    initialPageParam: { offset: 0 } as SectionPageParam,
    getNextPageParam: (last) =>
      last.hasMore
        ? ({ offset: last.offset + (last.count ?? last.items.length), cursor: last.cursor } as SectionPageParam)
        : undefined,
    enabled: !!uid && tab === 'reposts',
    // длинная прокрутка не должна держать в кэше все страницы артиста
    maxPages: 10,
  });

  const followersQuery = useInfiniteQuery({
    queryKey: ['artist', uid, 'section', 'followers'],
    queryFn: ({ pageParam, signal }) =>
      withLimit(() => fetchSection(uid as number, 'followers', pageParam), signal),
    initialPageParam: { offset: 0 } as SectionPageParam,
    getNextPageParam: (last) =>
      last.hasMore
        ? ({ offset: last.offset + (last.count ?? last.items.length) } as SectionPageParam)
        : undefined,
    enabled: !!uid && followersActive,
    maxPages: 10,
  });

  const followingsQuery = useInfiniteQuery({
    queryKey: ['artist', uid, 'section', 'followings'],
    queryFn: ({ pageParam, signal }) =>
      withLimit(() => fetchSection(uid as number, 'followings', pageParam), signal),
    initialPageParam: { offset: 0 } as SectionPageParam,
    getNextPageParam: (last) =>
      last.hasMore
        ? ({ offset: last.offset + (last.count ?? last.items.length) } as SectionPageParam)
        : undefined,
    enabled: !!uid && followingsActive,
    maxPages: 10,
  });

  const metaOf = (
    query: typeof popularQuery
  ): ArtistSectionMeta => ({
    status: query.isPending ? 'loading' : query.isError ? 'error' : 'ready',
    error: query.isError ? mapArtistError(query.error) : null,
    hasMore: !!query.hasNextPage,
    offset: query.data?.pages.length ?? 0,
    cursor: null,
  });

  const sections: Record<ArtistSectionKey, ArtistSectionMeta> = {
    popular: metaOf(popularQuery),
    tracksPopular: metaOf(tracksPopularQuery),
    tracks: metaOf(tracksQuery),
    playlists: metaOf(playlistsQuery),
    reposts: metaOf(repostsQuery),
    followers: metaOf(followersQuery),
    followings: metaOf(followingsQuery),
  };

  const itemsOf = <T extends { id?: number | string }>(data?: {
    pages: SectionPage[];
  }): T[] => dedupeById((data?.pages.flatMap((page) => page.items) ?? []) as unknown as T[]);

  const allPlaylists = useMemo(
    () => itemsOf<Playlist>(playlistsQuery.data),
    [playlistsQuery.data]
  );
  const releases = useMemo(() => allPlaylists.filter(isRelease), [allPlaylists]);
  const playlists = useMemo(() => allPlaylists.filter((item) => !isRelease(item)), [allPlaylists]);

  const tracksSort = entry?.tracksSort ?? 'popular';
  const tracks = useMemo(() => itemsOf<Track>(tracksQuery.data), [tracksQuery.data]);
  const tracksPopular = useMemo(
    () => itemsOf<Track>(tracksPopularQuery.data),
    [tracksPopularQuery.data]
  );
  const visibleTracks = tracksSort === 'new' ? tracks : tracksPopular;
  const popular = useMemo(() => itemsOf<Track>(popularQuery.data), [popularQuery.data]);
  const reposts = useMemo(() => itemsOf<Track>(repostsQuery.data), [repostsQuery.data]);
  const repostPlaylists = useMemo(
    () => dedupeById(repostsQuery.data?.pages.flatMap((page) => page.playlists ?? []) ?? []),
    [repostsQuery.data]
  );
  const followers = useMemo(() => itemsOf<User>(followersQuery.data), [followersQuery.data]);
  const followings = useMemo(() => itemsOf<User>(followingsQuery.data), [followingsQuery.data]);

  const setTab = useCallback(
    (tab: ArtistTab) => {
      if (!id) return;
      setArtistCache(id, { tab });
    },
    [id, setArtistCache]
  );

  const setTracksSort = useCallback(
    (sort: ArtistTracksSort) => {
      if (!id) return;
      // обе секции уже грузятся, переключение только меняет то, что показано
      setArtistCache(id, { tracksSort: sort });
    },
    [id, setArtistCache]
  );

  const saveScrollTop = useCallback(
    (tab: ArtistTab, top: number) => {
      if (!id) return;
      const current = useStore.getState().artistPage.cache[id];
      if (!current) return;
      setArtistCache(id, { scrollTopByTab: { ...current.scrollTopByTab, [tab]: top } });
    },
    [id, setArtistCache]
  );

  const queryOf = (key: ArtistSectionKey) => {
    switch (key) {
      case 'popular': return popularQuery;
      case 'tracksPopular': return tracksPopularQuery;
      case 'tracks': return tracksQuery;
      case 'playlists': return playlistsQuery;
      case 'reposts': return repostsQuery;
      case 'followers': return followersQuery;
      case 'followings': return followingsQuery;
    }
  };

  const loadMore = useCallback(
    (key: ArtistLoadMoreKey) => {
      const query = queryOf(key);
      if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage();
    },
    // queryOf зависит только от этих запросов
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [popularQuery, tracksPopularQuery, tracksQuery, playlistsQuery, repostsQuery, followersQuery, followingsQuery]
  );

  const retrySection = useCallback(
    (key: ArtistSectionKey) => {
      const query = queryOf(key);
      // ошибка следующей страницы не должна заново тянуть все уже загруженные
      if (query.isFetchNextPageError) void query.fetchNextPage();
      else void query.refetch();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [popularQuery, tracksPopularQuery, tracksQuery, playlistsQuery, repostsQuery, followersQuery, followingsQuery]
  );

  const status: 'loading' | 'ready' | 'error' = profile.isPending
    ? 'loading'
    : profile.isError
      ? 'error'
      : 'ready';

  return {
    uid,
    artist: profile.data ?? seed ?? null,
    status,
    heroError: profile.isError ? mapArtistError(profile.error) : null,
    tab,
    sections,
    popular,
    tracks,
    tracksPopular,
    visibleTracks,
    tracksSort,
    releases,
    playlists,
    reposts,
    repostPlaylists,
    followers,
    followings,
    plays,
    setTab,
    setTracksSort,
    saveScrollTop,
    loadMore,
    retrySection,
    retryHero: () => void profile.refetch(),
  };
}
