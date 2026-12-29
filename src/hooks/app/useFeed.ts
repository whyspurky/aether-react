import { useCallback, useMemo } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { api } from '@lib/api';
import { useStore } from '@store/store';
import type { FeedItem } from '@store/types';

const PAGE = 20;
// лента копится только вниз, старые страницы за пределом просто режем
const FEED_ITEMS_MAX = 200;

interface FeedPage {
  items: FeedItem[];
  cursor: string | null;
  hasMore: boolean;
}

function dedupe(items: FeedItem[]): FeedItem[] {
  const seen = new Set<string>();
  const out: FeedItem[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

export function useFeed() {
  const loggedIn = useStore((s) => s.auth.soundcloud.loggedIn);

  const query = useInfiniteQuery({
    queryKey: ['feed'],
    queryFn: async ({ pageParam }) => {
      const page = await api.myFeed(pageParam ?? undefined, PAGE);
      return { items: page.collection, cursor: page.cursor, hasMore: page.hasMore } as FeedPage;
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.hasMore ? last.cursor : undefined),
    enabled: loggedIn,
    // показываем не больше FEED_ITEMS_MAX, старые страницы в кэше не нужны
    maxPages: FEED_ITEMS_MAX / PAGE,
  });

  const items = useMemo(
    () => dedupe(query.data?.pages.flatMap((page) => page.items) ?? []).slice(0, FEED_ITEMS_MAX),
    [query.data]
  );

  const refresh = useCallback(() => {
    void query.refetch();
  }, [query]);

  const loadMore = useCallback(() => {
    if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage();
  }, [query]);

  return {
    items,
    loading: query.isPending || query.isFetching,
    error: query.isError ? (query.error instanceof Error ? query.error.message : 'лента не загрузилась') : null,
    hasMore: !!query.hasNextPage,
    refresh,
    loadMore,
  };
}
