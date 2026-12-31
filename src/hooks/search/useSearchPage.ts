import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api } from '@lib/api';
import { isSoundcloudLink } from '@lib/soundcloudLink';
import { useStore } from '@store/store';
import type { FilterType } from '@components/search/SearchFilters';
import type { SearchSource } from '@store/slices/cache';
import type { Playlist, Track, User } from '@store/types';

const DEBOUNCE_MS = 250;
const OBSERVER_MARGIN = '0px 0px 600px 0px';

const PER_PAGE: Record<FilterType, number> = {
  tracks: 20,
  artists: 30,
  playlists: 20,
  albums: 12,
};

type ResultItem = Track | User | Playlist;

interface SearchPageParam {
  offset: number;
  // continuation token yt music, у soundcloud страницы двигаются offset
  cursor?: string;
}

interface SearchPage {
  items: ResultItem[];
  offset: number;
  cursor?: string;
}

function fetchPage(
  tab: FilterType,
  source: SearchSource,
  query: string,
  offset: number,
  perPage: number,
  cursor?: string
): Promise<SearchPage> {
  if (source === 'ytmusic') {
    if (tab === 'tracks') {
      return api
        .ytSearchTracks(query, perPage, cursor)
        .then((page) => ({ items: page.items.filter((t) => t?.id), offset, cursor: page.cursor }));
    }
    if (tab === 'playlists') {
      return api
        .ytSearchPlaylists(query, perPage, cursor)
        .then((page) => ({ items: page.items, offset, cursor: page.cursor }));
    }
    // артисты youtube music пока не поддержаны: вкладка скрыта
    return Promise.resolve({ items: [], offset });
  }

  if (tab === 'tracks') {
    return api
      .searchTracks(query, perPage, offset)
      .then((list) => ({ items: list.filter((t) => t?.id), offset }));
  }
  if (tab === 'artists') {
    return api.searchUsers(query, offset, perPage).then((items) => ({ items, offset }));
  }
  if (tab === 'albums') {
    return api.searchAlbums(query, perPage, offset).then((items) => ({ items, offset }));
  }
  return api.searchPlaylists(query, perPage, offset).then((items) => ({ items, offset }));
}

// склеивает страницы без дублей, soundcloud иногда отдаёт повторы между offset
function dedupeById(items: ResultItem[]): ResultItem[] {
  const seen = new Set<string>();
  const out: ResultItem[] = [];
  for (const item of items) {
    const id = item?.id;
    if (id === undefined || id === null) continue;
    const key = String(id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function useSearchSection(tab: FilterType, source: SearchSource, text: string, active: boolean) {
  const perPage = PER_PAGE[tab];
  return useInfiniteQuery({
    queryKey: ['search', source, tab, text],
    queryFn: async ({ pageParam }) => {
      return await fetchPage(
        tab,
        source,
        text,
        pageParam.offset,
        perPage,
        pageParam.cursor
      );
    },
    initialPageParam: { offset: 0 } as SearchPageParam,
    getNextPageParam: (last, all) => {
      // стоп, если страница неполная или целиком состояла из дублей
      if (last.items.length < perPage) return undefined;
      if (source === 'ytmusic') {
        return last.cursor
          ? ({ offset: last.offset + last.items.length, cursor: last.cursor } as SearchPageParam)
          : undefined;
      }
      const prev = new Set(
        all.slice(0, -1).flatMap((page) => page.items.map((item) => String(item?.id)))
      );
      const fresh = last.items.some((item) => !prev.has(String(item?.id)));
      if (!fresh) return undefined;
      return { offset: last.offset + last.items.length } as SearchPageParam;
    },
    // грузим только активную вкладку: три запроса на каждый ввод это лишний трафик и 429
    enabled: !!text && active,
    // каждый введённый запрос это отдельная запись в кэше: держим её недолго
    gcTime: 3 * 60 * 1000,
    maxPages: 10,
  });
}

export function useSearchPage() {
  const setSearchPage = useStore((s) => s.setSearchPage);

  const storeQuery = useStore((s) => s.searchPage.query);
  const storeFilter = useStore((s) => s.searchPage.filter);
  const storeSource = useStore((s) => s.searchPage.source);

  const [query, setQueryState] = useState(storeQuery);
  const [filter, setFilterState] = useState<FilterType>(storeFilter);
  const [source, setSourceState] = useState<SearchSource>(storeSource);
  const [debouncedQuery, setDebouncedQuery] = useState(storeQuery.trim());

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  // ссылка soundcloud открывается resolve-командой, обычный поиск по ней не нужен
  const linkText = source === 'soundcloud' ? debouncedQuery : '';
  const isLink = isSoundcloudLink(linkText);
  const linkQuery = useQuery({
    queryKey: ['resolve', 'soundcloud', linkText],
    queryFn: () => api.resolveTrackUrl(linkText),
    enabled: isLink,
    retry: false,
  });

  const tracksQuery = useSearchSection(
    'tracks',
    source,
    debouncedQuery,
    filter === 'tracks' && !isLink
  );
  const artistsQuery = useSearchSection(
    'artists',
    source,
    debouncedQuery,
    filter === 'artists' && source === 'soundcloud' && !isLink
  );
  const playlistsQuery = useSearchSection(
    'playlists',
    source,
    debouncedQuery,
    filter === 'playlists' && !isLink
  );
  const albumsQuery = useSearchSection(
    'albums',
    source,
    debouncedQuery,
    filter === 'albums' && source === 'soundcloud' && !isLink
  );

  const activeQuery =
    filter === 'tracks'
      ? tracksQuery
      : filter === 'artists'
        ? artistsQuery
        : filter === 'albums'
          ? albumsQuery
          : playlistsQuery;

  const itemsOf = (data?: { pages: SearchPage[] }): ResultItem[] =>
    dedupeById(data?.pages.flatMap((page) => page.items) ?? []);

  const tracksData = tracksQuery.data;
  const artistsData = artistsQuery.data;
  const playlistsData = playlistsQuery.data;
  const albumsData = albumsQuery.data;
  const tracks = useMemo(() => itemsOf(tracksData) as Track[], [tracksData]);
  const artists = useMemo(() => itemsOf(artistsData) as User[], [artistsData]);
  const playlists = useMemo(() => itemsOf(playlistsData) as Playlist[], [playlistsData]);
  const albums = useMemo(() => itemsOf(albumsData) as Playlist[], [albumsData]);

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const activeQueryRef = useRef(activeQuery);
  activeQueryRef.current = activeQuery;
  const activeFetching = activeQuery.isFetching;
  const activeError = activeQuery.isError;
  const activeHasNext = activeQuery.hasNextPage;

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return;
        const query = activeQueryRef.current;
        if (query.isFetching || query.isError) return;
        if (!query.hasNextPage) return;
        void query.fetchNextPage();
      },
      { threshold: 0, rootMargin: OBSERVER_MARGIN }
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, [activeFetching, activeError, activeHasNext]);

  const retry = useCallback(() => {
    // ошибка следующей страницы не должна заново тянуть все уже загруженные
    if (activeQuery.isFetchNextPageError) void activeQuery.fetchNextPage();
    else void activeQuery.refetch();
  }, [activeQuery]);

  const setQuery = useCallback(
    (q: string) => {
      setQueryState(q);
      setSearchPage({ query: q });
    },
    [setSearchPage]
  );

  const setFilter = useCallback(
    (f: FilterType) => {
      setFilterState(f);
      setSearchPage({ filter: f });
    },
    [setSearchPage]
  );

  const setSource = useCallback(
    (next: SearchSource) => {
      setSourceState(next);
      setSearchPage({ source: next });
      // у youtube music нет вкладок артистов и альбомов: не оставляем пустой экран
      if (next === 'ytmusic' && (filter === 'artists' || filter === 'albums')) {
        setFilter('tracks');
      }
    },
    [filter, setFilter, setSearchPage]
  );

  const hasItems = activeQuery.data?.pages.some((page) => page.items.length > 0) ?? false;

  return {
    query,
    setQuery,
    filter,
    setFilter,
    source,
    setSource,
    debouncedQuery,
    tracks,
    artists,
    playlists,
    albums,
    isLoading: !!debouncedQuery && (activeQuery.isPending || activeQuery.isFetching),
    hasMore: !!activeQuery.hasNextPage,
    isEmpty: !!debouncedQuery && activeQuery.isSuccess && !hasItems,
    error: activeQuery.isError ? 'не удалось загрузить результаты' : null,
    retry,
    sentinelRef,
    link: {
      isLink,
      track: linkQuery.data ?? null,
      loading: isLink && (linkQuery.isPending || linkQuery.isFetching),
      error: isLink && !linkQuery.isPending && !linkQuery.isFetching && !linkQuery.data,
      retry: () => void linkQuery.refetch(),
    },
  };
}
