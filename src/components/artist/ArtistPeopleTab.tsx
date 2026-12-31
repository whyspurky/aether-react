import { useEffect, useRef } from 'react';
import { SearchArtistCard } from '@components/search/SearchArtistCard';
import { ArtistEmpty, ArtistSectionError } from './ArtistEmpty';
import { ArtistRowsSkeleton } from './ArtistSkeletons';
import type { ArtistSectionMeta, User } from '@store/types';

interface Props {
  people: User[];
  meta: ArtistSectionMeta;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  onLoadMore: () => void;
  onRetry: () => void;
  emptyTitle: string;
}

// подписчики и подписки: тот же Page, лениво и с догрузкой у края скролла
export function ArtistPeopleTab({
  people,
  meta,
  scrollRef,
  onLoadMore,
  onRetry,
  emptyTitle,
}: Props) {
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const root = scrollRef.current;
    const sentinel = sentinelRef.current;
    if (!root || !sentinel) return;
    if (meta.status !== 'ready' || !meta.hasMore) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) onLoadMore();
      },
      { root, rootMargin: '400px 0px' }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [scrollRef, onLoadMore, meta.status, meta.hasMore, people.length]);

  const hasPeople = people.length > 0;
  const isLoading = meta.status === 'loading' || meta.status === 'idle';
  const showSkeleton = !hasPeople && isLoading;
  const showError = !hasPeople && meta.status === 'error';
  const showEmpty = !hasPeople && meta.status === 'ready' && !meta.hasMore;

  return (
    <div className="px-6 pb-2">
      {showSkeleton && <ArtistRowsSkeleton count={8} />}
      {showError && (
        <ArtistSectionError message={meta.error || 'не удалось загрузить список'} onRetry={onRetry} />
      )}
      {showEmpty && <ArtistEmpty icon="user" title={emptyTitle} />}

      {hasPeople && (
        <div className="grid grid-cols-1 gap-3 pb-2 md:grid-cols-2">
          {people.map((person) => (
            <SearchArtistCard key={person.id} artist={person} />
          ))}
        </div>
      )}

      {meta.hasMore && meta.status !== 'error' && !showSkeleton && (
        <div ref={sentinelRef} className="flex justify-center py-4">
          {meta.status === 'loading' ? (
            <div
              role="status"
              aria-label="догрузка списка"
              className="h-6 w-6 animate-spin rounded-full border-2 border-text-secondary border-t-transparent"
            />
          ) : (
            <button
              type="button"
              onClick={onLoadMore}
              className="text-xs text-text-tertiary transition-colors hover:text-text-primary"
            >
              загрузить ещё
            </button>
          )}
        </div>
      )}

      {hasPeople && meta.status === 'error' && (
        <ArtistSectionError
          message={meta.error || 'не удалось загрузить ещё'}
          onRetry={meta.hasMore ? onLoadMore : onRetry}
          compact
        />
      )}
    </div>
  );
}
