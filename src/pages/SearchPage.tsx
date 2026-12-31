import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '@store/store';
import { useSearchPage } from '@hooks/search/useSearchPage';
import type { Track } from '@store/types';
import { Icon } from '@components/ui/Icon';
import { SearchInput } from '@components/search/SearchInput';
import { SearchFilters } from '@components/search/SearchFilters';
import { SearchSourceFilter } from '@components/search/SearchSourceFilter';
import { TrackList } from '@components/track/TrackList';
import { SearchArtistCard } from '@components/search/SearchArtistCard';
import { SearchPlaylistCard } from '@components/search/SearchPlaylistCard';
import { SearchSkeletons } from '@components/search/SearchSkeletons';
import { api } from '@lib/api';
import { isSoundcloudLink } from '@lib/soundcloudLink';
import type { SearchHistoryItem } from '@lib/api/listening';

function cardAnimation(index: number) {
  return {
    marginBottom: 4,
    animation: 'contentFadeIn 0.2s ease-out backwards',
    animationDelay: `${Math.min(index, 15) * 25}ms`,
  };
}

export default function SearchPage() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement>(null);

  const {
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
    isLoading,
    error,
    retry,
    sentinelRef,
    link,
  } = useSearchPage();

  const setSearchPage = useStore((s) => s.setSearchPage);
  const playTrack = useStore((s) => s.playTrack);

  const [inputFocused, setInputFocused] = useState(false);
  const [history, setHistory] = useState<SearchHistoryItem[]>([]);
  const historyKind = `${source}:${filter}`;

  const refreshHistory = useCallback(() => {
    void api
      .searchHistoryList()
      .then(setHistory)
      .catch(() => {});
  }, []);

  useEffect(() => {
    refreshHistory();
  }, [refreshHistory, filter, source]);

  useEffect(() => {
    const text = debouncedQuery.trim();
    // ссылки не сохраняем в историю запросов
    if (text.length < 2 || isSoundcloudLink(text)) return;
    const timer = window.setTimeout(() => {
      void api
        .searchHistoryAdd(text, `${source}:${filter}`)
        .then(refreshHistory)
        .catch(() => {});
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [debouncedQuery, filter, source, refreshHistory]);

  useEffect(() => {
    const st = useStore.getState().searchPage;
    if (containerRef.current && st.scrollTop > 0) {
      containerRef.current.scrollTop = st.scrollTop;
    }
  }, []);

  useEffect(() => {
    return () => {
      const el = containerRef.current;
      if (el) setSearchPage({ scrollTop: el.scrollTop });
    };
  }, [setSearchPage]);

  useEffect(() => {
    if (!inputFocused) return;
    const onClick = (e: MouseEvent) => {
      if (!headerRef.current?.contains(e.target as Node)) {
        setInputFocused(false);
      }
    };
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, [inputFocused]);

  // enter из любого места страницы ведёт в строку поиска
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.metaKey || e.ctrlKey || e.altKey) return;
      if (inputFocused) return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.closest('input, textarea, select, button, a, [role="button"], [contenteditable="true"]')) {
        return;
      }
      const el = document.querySelector<HTMLInputElement>('input[data-search-input]');
      if (!el) return;
      e.preventDefault();
      el.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [inputFocused]);

  const handlePlay = useCallback(
    async (track: Track) => {
      const index = tracks.findIndex((x) => x.id === track.id);
      const queue = tracks.slice(index >= 0 ? index : 0);
      if (!queue.length) return;
      await playTrack(track, queue, 0, useStore.getState().searchPage.query);
    },
    [playTrack, tracks]
  );

  const handlePlayResolved = useCallback(
    async (track: Track) => {
      await playTrack(track, [track], 0, 'ссылка soundcloud');
    },
    [playTrack]
  );

  const focusSearchInput = useCallback(() => {
    document.querySelector<HTMLInputElement>('input[data-search-input]')?.focus();
  }, []);

  const handleClearSearch = useCallback(() => {
    setQuery('');
    setFilter('tracks');
    requestAnimationFrame(() => focusSearchInput());
  }, [setQuery, setFilter, focusSearchInput]);

  const items = filter === 'tracks' ? tracks : filter === 'artists' ? artists : filter === 'albums' ? albums : playlists;
  const hasQuery = query.trim().length > 0;
  const pendingQuery = hasQuery && !debouncedQuery.trim();
  const showSkeletons = !link.isLink && (isLoading || pendingQuery) && items.length === 0;
  const isEmpty =
    !link.isLink && !isLoading && !pendingQuery && !error && items.length === 0 && !!debouncedQuery;

  // эвристика: похоже, что выбрана не та раскладка
  const looksLikeWrongLayout = useMemo(() => {
    const q = debouncedQuery.replace(/\s+/g, '');
    if (q.length < 4) return false;
    const hasCyr = /[а-яё]/i.test(q);
    const hasLat = /[a-z]/i.test(q);
    const mixed = hasCyr && hasLat;
    const longConsonantRun = /[бвгджзйклмнпрстфхцчшщbcdfghjklmnpqrstvwxz]{6,}/i.test(q);
    return mixed || longConsonantRun;
  }, [debouncedQuery]);

  return (
    <div
      ref={containerRef}
      data-scroll-fade
      className="flex-1 min-h-0 overflow-auto scrollbar-hidden overscroll-contain [overflow-anchor:none]"
    >
      <div
        ref={headerRef}
        className={`sticky top-0 z-30 px-1 pt-2 transition-[margin-top] duration-300 ease-out ${
          hasQuery ? 'mt-0' : 'mt-[28vh]'
        }`}
      >
        <div
          className={`group/search relative mx-auto w-full transition-[max-width] duration-300 ease-out ${
            hasQuery ? 'max-w-full' : 'max-w-[680px]'
          }`}
        >
          <SearchInput value={query} onChange={setQuery} onFocusChange={setInputFocused} />

          {/* фильтры в потоке: по наведению раздвигают список, а не висят поверх */}
          <div className="grid grid-rows-[0fr] opacity-0 transition-all duration-200 ease-out group-hover/search:grid-rows-[1fr] group-hover/search:opacity-100 focus-within:grid-rows-[1fr] focus-within:opacity-100">
            <div className="overflow-hidden">
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1.5 pb-0.5">
                <SearchSourceFilter source={source} onChange={setSource} />
                <SearchFilters
                  filter={filter}
                  onChange={setFilter}
                  available={source === 'ytmusic' ? ['tracks', 'playlists'] : undefined}
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="px-1 pt-2 pb-6">
        {!hasQuery ? (
          (() => {
            const recent = history.filter((item) => item.kind === historyKind).slice(0, 8);
            if (recent.length === 0) return null;
            return (
              <div className="mx-auto max-w-[680px] animate-content-fade-in">
                <div className="mb-2 flex items-center justify-between px-1 text-[11px] text-text-tertiary">
                  <span>недавние запросы</span>
                  <button
                    type="button"
                    onClick={() => {
                      void api
                        .searchHistoryClear(historyKind)
                        .then(refreshHistory)
                        .catch(() => {});
                    }}
                    className="transition-colors hover:text-text-primary"
                  >
                    очистить
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {recent.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center gap-0.5 rounded-lg border border-border-subtle bg-white/[0.03] pr-1 text-xs text-text-secondary transition-colors hover:bg-white/[0.06] hover:text-text-primary"
                    >
                      <button
                        type="button"
                        onClick={() => setQuery(item.query)}
                        className="py-1.5 pl-2.5 pr-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                      >
                        {item.query}
                      </button>
                      <button
                        type="button"
                        aria-label={`удалить запрос ${item.query}`}
                        onClick={() => {
                          void api
                            .searchHistoryDelete(item.id)
                            .then(refreshHistory)
                            .catch(() => {});
                        }}
                        className="flex h-5 w-5 items-center justify-center rounded text-text-tertiary transition-colors hover:bg-white/[0.08] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                      >
                        <Icon name="x" size={10} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            );
          })()
        ) : link.isLink ? (
          <div className="mx-auto max-w-[680px] animate-content-fade-in">
            {link.loading ? (
              <div className="flex items-center justify-center gap-3 py-16 text-xs text-text-tertiary">
                <div
                  role="status"
                  aria-label="открытие ссылки soundcloud"
                  className="h-5 w-5 animate-spin rounded-full border-2 border-text-secondary border-t-transparent"
                />
                открываю ссылку soundcloud
              </div>
            ) : link.track ? (
              <>
                <p className="mb-1 px-1 text-[11px] text-text-tertiary">трек по ссылке soundcloud</p>
                <TrackList tracks={[link.track]} onTrackClick={handlePlayResolved} />
              </>
            ) : (
              <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-white/[0.08] bg-white/[0.04]">
                  <Icon name="alert-circle" size={24} />
                </div>
                <p className="text-sm text-text-secondary">
                  не удалось открыть ссылку: нужна публичная ссылка на трек soundcloud
                </p>
                <button
                  type="button"
                  onClick={link.retry}
                  className="flex items-center gap-2 rounded-lg border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-sm text-text-primary outline-none transition-colors hover:bg-white/[0.08] focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-primary)_35%,transparent)]"
                >
                  <Icon name="rotate-ccw" size={14} />
                  повторить
                </button>
              </div>
            )}
          </div>
        ) : error && items.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 py-24 text-center animate-content-fade-in">
            <div className="w-14 h-14 rounded-2xl flex items-center justify-center border border-white/[0.08] bg-white/[0.04]">
              <Icon name="alert-circle" size={24} />
            </div>
            <p className="text-sm text-text-secondary">{error}</p>
            <button
              type="button"
              onClick={retry}
              className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm text-text-primary border border-white/[0.1] bg-white/[0.04] hover:bg-white/[0.08] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-primary)_35%,transparent)]"
            >
              <Icon name="rotate-ccw" size={14} />
              повторить
            </button>
          </div>
        ) : showSkeletons ? (
          <SearchSkeletons filter={filter} />
        ) : isEmpty ? (
          <div className="flex flex-col items-center py-20 text-center animate-content-fade-in">
            <div aria-live="polite">
              <p className="mt-5 text-base font-medium text-text-primary">ничего не найдено</p>
            </div>

            {looksLikeWrongLayout && (
              <p className="mt-2 text-xs text-text-tertiary">
                возможно, выбрана не та раскладка клавиатуры
              </p>
            )}

            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={handleClearSearch}
                className="rounded-lg border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-xs text-text-primary hover:bg-white/[0.08] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-primary)_35%,transparent)]"
              >
                очистить поиск
              </button>
              {filter !== 'tracks' && (
                <button
                  type="button"
                  onClick={() => setFilter('tracks')}
                  className="rounded-lg border border-white/[0.1] bg-white/[0.04] px-3 py-1.5 text-xs text-text-primary hover:bg-white/[0.08] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-primary)_35%,transparent)]"
                >
                  искать только треки
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            {filter === 'tracks' ? (
              <TrackList
                tracks={tracks}
                onTrackClick={handlePlay}
                virtualize
                scrollRef={containerRef}
                highlight={debouncedQuery}
              />
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 animate-content-fade-in">
                {filter === 'artists'
                  ? artists.map((artist, index) => (
                      <div key={artist.id} style={cardAnimation(index)}>
                        <SearchArtistCard artist={artist} />
                      </div>
                    ))
                  : (filter === 'albums' ? albums : playlists).map((pl, index) => (
                      <div key={pl.id} style={cardAnimation(index)}>
                        <SearchPlaylistCard playlist={pl} />
                      </div>
                    ))}
              </div>
            )}

            <div ref={sentinelRef} className="h-1" />

            {isLoading && (
              <div className="flex justify-center py-4">
                <div className="w-6 h-6 border-2 border-text-secondary border-t-transparent rounded-full animate-spin" />
              </div>
            )}

            {error && items.length > 0 && (
              <div className="flex items-center justify-center gap-3 py-4 text-sm text-text-tertiary">
                <Icon name="alert-circle" size={16} />
                <span>не удалось загрузить ещё</span>
                <button
                  type="button"
                  onClick={retry}
                  className="hover:text-[var(--accent-primary)] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-primary)_35%,transparent)] rounded-sm"
                >
                  повторить
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
