import { useMemo, useState } from 'react';
import { Icon } from '@components/ui/Icon';
import { Artwork } from '@components/ui/Artwork';
import { formatTracks } from '@lib/format';
import type { Playlist, Track } from '@store/types';
import type { SmartPlaylist } from '@lib/smartPlaylists';
import { playlistArtwork, playlistSourceArtwork } from '../selectors';
import { useCoverShapeClass } from '@lib/coverShape';
import { playlistCoverStyle } from '@lib/coverCrop';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';

interface Props {
  playlists: Playlist[];
  favorites: Track[];
  historyCount: number;
  smartPlaylists?: SmartPlaylist[];
  onOpenSmart?: (playlist: SmartPlaylist) => void;
  onCreate: () => void;
  onOpenFavorites: () => void;
  onOpenHistory: () => void;
  onImport?: () => void;
  onOpenPlaylist: (playlist: Playlist) => void;
  onContextMenuPlaylist?: (
    event: React.MouseEvent<HTMLElement>,
    playlist: Playlist
  ) => void;
}

export function LibraryCollections({
  playlists,
  favorites,
  historyCount,
  smartPlaylists = [],
  onOpenSmart,
  onCreate,
  onOpenFavorites,
  onOpenHistory,
  onImport,
  onOpenPlaylist,
  onContextMenuPlaylist,
}: Props) {
  const [query, setQuery] = useState('');
  const coverShape = useCoverShapeClass();
  const transparent = usePanelsTransparent();

  const ordered = useMemo(
    () =>
      [...playlists].sort(
        (a, b) => Number(!!b.pinned) - Number(!!a.pinned)
      ),
    [playlists]
  );

  const value = query.trim().toLowerCase();
  const showFavorites =
    !value || 'любимое'.includes(value) || 'избранное'.includes(value);

  const filtered = useMemo(() => {
    if (!value) return ordered;
    return ordered.filter((playlist) =>
      (playlist.name || playlist.title || '').toLowerCase().includes(value)
    );
  }, [ordered, value]);

  const favoriteCover = favorites[0]
    ? favorites[0].artwork_url || favorites[0].user?.avatar_url || null
    : null;
  const nothingFound = !showFavorites && filtered.length === 0;

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      <div data-scroll-fade className="flex-1 min-h-0 space-y-5 overflow-y-auto scrollbar-hidden overscroll-contain p-1 pb-6 animate-content-fade-in">
        {!value && onOpenSmart && smartPlaylists.some((item) => item.tracks.length > 0) && (
          <section aria-label="умные подборки" className="min-w-0">
            <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
              {smartPlaylists
                .filter((item) => item.tracks.length > 0)
                .map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onOpenSmart(item)}
                    aria-label={`открыть подборку: ${item.title}, ${formatTracks(item.tracks.length)}`}
                    className={`flex min-w-0 items-center gap-3 rounded-xl border border-border-subtle p-2.5 text-left outline-none transition-colors hover:border-[color-mix(in_srgb,var(--accent-primary)_40%,transparent)] hover:bg-[var(--accent-muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                      transparent ? 'bg-bg-card/60 backdrop-blur-sm' : 'bg-bg-card'
                    }`}
                  >
                    <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-white/[0.06] text-[var(--accent-primary)]">
                      <Icon name="music" size={18} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-text-primary">
                        {item.title}
                      </span>
                      <span className="mt-0.5 block truncate text-[11px] text-text-tertiary">
                        {formatTracks(item.tracks.length)}
                      </span>
                    </span>
                  </button>
                ))}
            </div>
          </section>
        )}

        {nothingFound ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-subtle px-4 py-14 text-center">
            <Icon name="search" size={22} className="text-text-tertiary opacity-60" />
            <p className="mt-2 text-xs text-text-secondary">ничего не найдено</p>
            <button
              type="button"
              onClick={() => setQuery('')}
              className="mt-3 rounded-lg bg-white/[0.06] px-3 py-1.5 text-[11px] text-text-secondary transition-ui duration-200 hover:bg-white/[0.1] hover:text-text-primary"
            >
              сбросить поиск
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-x-5 gap-y-7 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-7">
            {showFavorites && (
              <button
                type="button"
                onClick={onOpenFavorites}
                className="group min-w-0 rounded-xl animate-settings-in text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] focus-visible:ring-offset-2 focus-visible:ring-offset-bg-primary"
              >
                <span className={`relative block aspect-square overflow-hidden bg-white/[0.04] shadow-lg shadow-black/20 ring-1 ring-white/[0.04] transition-[transform,box-shadow] duration-300 group-hover:-translate-y-0.5 group-hover:shadow-[0_0_34px_var(--accent-muted)] group-hover:ring-white/[0.1] ${coverShape}`}>
                  <Artwork
                    src={favoriteCover}
                    px={200}
                    fallbackIcon="heart"
                    iconSize={34}
                    fallbackIconClassName="text-[var(--accent-primary)]"
                    fallbackClassName="bg-[radial-gradient(circle_at_30%_20%,var(--accent-muted),transparent_65%)]"
                    className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.03]"
                  />

                  <span className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/35 via-transparent to-transparent opacity-0 transition-opacity duration-300 group-hover:opacity-100" />
                  <span className="absolute left-2.5 top-2.5 flex h-6 w-6 items-center justify-center rounded-md bg-black/55 text-white backdrop-blur-md">
                    <Icon name="heart" size={12} />
                  </span>
                </span>

                <span className="mt-2 block truncate text-[13px] font-medium text-text-primary transition-colors duration-200 group-hover:text-[var(--accent-primary)]">
                  любимое
                </span>
                <span className="mt-0.5 block truncate text-[11px] text-text-tertiary">
                  избранное
                </span>
                <span className="mt-0.5 block text-[10px] tabular-nums text-text-tertiary">
                  {formatTracks(favorites.length)}
                </span>
              </button>
            )}

            {filtered.map((playlist, index) => {
              const cover = playlistArtwork(playlist);
              // если свой файл обложки пропал с диска, показываем исходную картинку источника
              const fallbackCover = playlistSourceArtwork(playlist);
              const count = playlist.tracks?.length ?? 0;
              const subtitle = playlist.user?.username || 'плейлист';
              // без своей обложки плейлист все равно узнаваем: коллаж из четырех треков
              const collage =
                !cover && !fallbackCover
                  ? (playlist.tracks ?? [])
                      .map((track) => track.artwork_url || track.user?.avatar_url)
                      .filter((src): src is string => Boolean(src))
                      .slice(0, 4)
                  : [];

              return (
                <button
                  key={playlist.id}
                  type="button"
                  onClick={() => onOpenPlaylist(playlist)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    onContextMenuPlaylist?.(event, playlist);
                  }}
                  style={{ animationDelay: `${Math.min(index, 12) * 24}ms` }}
                  className="group min-w-0 rounded-xl animate-settings-in text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] focus-visible:ring-offset-2 focus-visible:ring-offset-bg-primary"
                >
                  <span className={`relative block aspect-square overflow-hidden bg-white/[0.04] shadow-lg shadow-black/20 ring-1 ring-white/[0.04] transition-[transform,box-shadow] duration-300 group-hover:-translate-y-0.5 group-hover:shadow-[0_0_34px_var(--accent-muted)] group-hover:ring-white/[0.1] ${coverShape}`}>
                    {collage.length >= 2 ? (
                      <span aria-hidden className="grid h-full w-full grid-cols-2 grid-rows-2 gap-px bg-white/[0.04]">
                        {collage.map((src) => (
                          <img
                            key={src}
                            src={src}
                            alt=""
                            loading="lazy"
                            className="h-full w-full object-cover"
                          />
                        ))}
                      </span>
                    ) : (
                      <Artwork
                        src={cover}
                        fallbackSrc={fallbackCover}
                        px={200}
                        style={playlistCoverStyle(playlist)}
                        fallbackIcon="folder"
                        iconSize={30}
                        fallbackClassName="text-text-tertiary"
                        className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.03]"
                      />
                    )}

                    <span className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/35 via-transparent to-transparent opacity-0 transition-opacity duration-300 group-hover:opacity-100" />
                    {playlist.pinned && (
                      <span className="absolute left-2.5 top-2.5 flex h-6 w-6 items-center justify-center rounded-md bg-black/55 text-white backdrop-blur-md">
                        <Icon name="bookmark" size={12} />
                      </span>
                    )}
                  </span>

                  <span className="mt-2 block truncate text-[13px] font-medium text-text-primary transition-colors duration-200 group-hover:text-[var(--accent-primary)]">
                    {playlist.name || playlist.title || 'без названия'}
                  </span>
                  <span className="mt-0.5 block truncate text-[11px] text-text-tertiary">
                    {subtitle}
                  </span>
                  <span className="mt-0.5 block text-[10px] tabular-nums text-text-tertiary">
                    {formatTracks(count)}
                  </span>
                </button>
              );
            })}

            {!value && playlists.length === 0 && (
              <button
                type="button"
                onClick={onCreate}
                className="group flex aspect-square min-w-0 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border-subtle text-text-tertiary transition-ui duration-200 hover:border-border-visible hover:bg-white/[0.03] hover:text-text-secondary"
              >
                <Icon name="plus" size={22} />
                <span className="text-[11px]">новый плейлист</span>
              </button>
            )}
          </div>
        )}
      </div>

      <footer className="flex items-center justify-end px-1 pb-1 pt-3">
        <div
          className={`flex items-center gap-1 rounded-full border border-border-subtle p-1 shadow-lg shadow-black/25 transition-colors focus-within:border-border-visible ${
            transparent ? 'bg-bg-primary/85 backdrop-blur-xl' : 'bg-bg-primary'
          }`}
        >
          <label className="flex items-center gap-1.5 pl-2 pr-1 text-text-tertiary">
            <Icon name="search" size={12} />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="поиск"
              aria-label="найти плейлист"
              className="w-24 bg-transparent py-1.5 text-[11px] text-text-primary outline-none placeholder:text-text-tertiary sm:w-32"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="очистить поиск"
                className="flex h-5 w-5 items-center justify-center rounded-full text-text-tertiary transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
              >
                <Icon name="x" size={10} />
              </button>
            )}
          </label>

          {onImport && (
            <button
              type="button"
              onClick={onImport}
              aria-label="импорт плейлиста из файла"
              className="flex h-7 w-7 items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-white/[0.08] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            >
              <Icon name="download" size={14} />
            </button>
          )}

          <button
            type="button"
            onClick={onOpenHistory}
            aria-label="история прослушиваний"
            className="relative flex h-7 w-7 items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-white/[0.08] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
          >
            <Icon name="history" size={14} />
            {historyCount > 0 && (
              <span className="absolute right-1 top-1 h-1 w-1 rounded-full bg-[var(--accent-primary)]" />
            )}
          </button>

          <button
            type="button"
            onClick={onCreate}
            aria-label="новый плейлист"
            className="flex h-7 w-7 items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-white/[0.08] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
          >
            <Icon name="plus" size={14} />
          </button>
        </div>
      </footer>
    </div>
  );
}
