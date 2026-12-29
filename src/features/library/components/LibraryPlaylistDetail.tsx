import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@components/ui/Icon';
import { Artwork } from '@components/ui/Artwork';
import { TrackList } from '@components/track/TrackList';
import { formatDuration, formatTracks } from '@lib/format';
import { playlistTypeLabel } from '@lib/playlist';
import type { Playlist } from '@store/types';
import { useCoverShapeClass } from '@lib/coverShape';
import { playlistCoverStyle } from '@lib/coverCrop';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';
import { useScrollFade } from '@hooks/ui/useScrollFade';
import { playlistArtwork, playlistSourceArtwork } from '../selectors';

interface Props {
  playlist: Playlist;
  typeLabel?: string;
  icon?: string;
  coverFromTracks?: boolean;
  closing?: boolean;
  loading?: boolean;
  isImported?: boolean;
  // id плейлиста в библиотеке: меню строки предложит удалить из него
  playlistId?: string | number;
  onAddToLibrary?: () => void;
  onClear?: () => void;
  onClose: () => void;
  onPlay: (playlist: Playlist, shuffled?: boolean) => void;
}

export function LibraryPlaylistDetail({
  playlist,
  typeLabel,
  icon = 'folder',
  coverFromTracks = false,
  closing = false,
  loading = false,
  isImported = false,
  playlistId,
  onAddToLibrary,
  onClear,
  onClose,
  onPlay,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  useScrollFade(overlayRef, 'playlist-detail');
  const coverShape = useCoverShapeClass();
  const transparent = usePanelsTransparent();
  const [skeletonRows, setSkeletonRows] = useState(6);
  const tracks = playlist.tracks ?? [];
  const cover = playlistArtwork(playlist, coverFromTracks);
  // если свой файл обложки пропал с диска, показываем исходную картинку источника
  const fallbackCover = playlistSourceArtwork(playlist, coverFromTracks);
  const title = playlist.name || playlist.title || 'без названия';
  const canPlay = tracks.length > 0 && !loading;
  const totalMs = tracks.reduce((sum, track) => sum + (track.duration || 0), 0);
  const duration = totalMs > 0 ? formatDuration(totalMs) : '';
  const displayCount = playlist.track_count ?? tracks.length;
  const countLoading = loading && playlist.track_count === undefined;
  const durationLoading = loading && !duration;
  const skeletonCount = Math.min(Math.max(displayCount, 1), skeletonRows);

  useLayoutEffect(() => {
    if (!loading) return;
    const element = scrollRef.current;
    if (!element) return;

    const update = () => {
      // одна строка списка вместе с отступом это примерно 60 px
      setSkeletonRows(Math.max(1, Math.ceil(element.clientHeight / 60)));
    };

    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [loading]);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', handleKey);

    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', handleKey);
    };
  }, [onClose]);

  return createPortal(
    <div
      ref={overlayRef}
      className={`fixed inset-0 z-[80] flex justify-end bg-black/60 ${
        transparent ? 'backdrop-blur-sm' : ''
      } ${closing ? 'animate-library-backdrop-out' : 'animate-library-backdrop'}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`${typeLabel || 'плейлист'} ${title}`}
        className={`relative flex h-full w-full max-w-[560px] flex-col overflow-hidden border-l border-white/[0.08] shadow-2xl ${
          transparent ? 'bg-bg-primary/95' : 'bg-bg-primary'
        } ${closing ? 'animate-library-drawer-out' : 'animate-library-drawer'}`}
      >
        <div className="glow-blob pointer-events-none absolute -right-24 -top-28 h-72 w-72 rounded-full bg-[var(--accent-muted)] blur-3xl" />
        <div className="glow-blob pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[var(--accent-primary)] to-transparent opacity-50" />

        <header className="relative flex items-start gap-4 border-b border-border-subtle p-5 pr-14">
          <div className="relative flex-shrink-0">
            <div className="glow-blob absolute inset-0 rounded-2xl bg-[var(--accent-muted)] blur-xl" />
            <div className={`relative flex h-24 w-24 items-center justify-center overflow-hidden bg-white/[0.05] shadow-2xl ring-1 ring-white/[0.08] ${coverShape}`}>
              <Artwork
                src={cover}
                fallbackSrc={fallbackCover}
                px={96}
                style={playlistCoverStyle(playlist)}
                fallbackIcon={icon}
                fallbackIconClassName="text-text-tertiary"
                iconSize={28}
                className="h-full w-full object-cover"
              />
            </div>
          </div>

          <div className="min-w-0 flex-1 pt-1">
            <p className="text-[10px] uppercase tracking-[0.12em] text-text-tertiary">
              {typeLabel || playlistTypeLabel(playlist)}
            </p>
            <h2 className="mt-1 truncate text-xl font-semibold tracking-tight text-text-primary">
              {title}
            </h2>
            <p className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-text-tertiary">
              {countLoading ? (
                <span className="inline-block h-3 w-14 skeleton-shimmer rounded bg-white/[0.06]" />
              ) : (
                <span>{formatTracks(displayCount)}</span>
              )}
              {durationLoading ? (
                <span className="inline-block h-3 w-10 skeleton-shimmer rounded bg-white/[0.06]" />
              ) : duration ? (
                <span>· {duration}</span>
              ) : null}
              {playlist.user?.username ? <span>· {playlist.user.username}</span> : null}
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="absolute right-4 top-4 flex h-8 w-8 items-center justify-center rounded-lg text-text-tertiary transition-ui duration-200 hover:bg-white/[0.08] hover:text-text-primary active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            aria-label="закрыть плейлист"
          >
            <Icon name="x" size={16} />
          </button>
        </header>

        <div className="relative flex items-center gap-2 border-b border-border-subtle px-5 py-3">
          <button
            type="button"
            onClick={() => onPlay(playlist)}
            disabled={!canPlay}
            className="flex items-center gap-2 rounded-xl bg-white/[0.1] px-4 py-2 text-xs font-medium text-text-primary shadow-[0_0_24px_var(--accent-muted)] transition-ui duration-200 hover:bg-white/[0.16] hover:shadow-[0_0_32px_var(--accent-muted)] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Icon name="play" size={14} />
            слушать
          </button>

          <button
            type="button"
            onClick={() => onPlay(playlist, true)}
            disabled={!canPlay}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-border-subtle bg-white/[0.03] text-text-secondary transition-ui duration-200 hover:border-border-visible hover:bg-white/[0.07] hover:text-text-primary active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
            aria-label="перемешать"
          >
            <Icon name="shuffle" size={14} />
          </button>

          {onAddToLibrary && (
            <button
              type="button"
              onClick={onAddToLibrary}
              disabled={isImported || !canPlay}
              className="flex items-center gap-2 rounded-xl border border-border-subtle bg-white/[0.03] px-3 py-2 text-xs text-text-secondary transition-ui duration-200 hover:border-border-visible hover:bg-white/[0.07] hover:text-text-primary active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-default disabled:opacity-45"
            >
              <Icon name={isImported ? 'check' : 'plus'} size={14} />
            </button>
          )}

          {onClear && (
            <button
              type="button"
              onClick={onClear}
              disabled={!tracks.length}
              className="flex items-center gap-2 rounded-xl border border-red-500/30 bg-white/[0.03] px-3 py-2 text-xs text-text-tertiary transition-ui duration-200 hover:border-red-500/30 hover:bg-red-500/10 hover:text-red-400 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Icon name="trash-2" size={13} />
            </button>
          )}

          <span className="ml-auto text-[10px] tabular-nums text-text-tertiary">
            {countLoading ? (
              <span className="inline-block h-2.5 w-12 skeleton-shimmer rounded bg-white/[0.06]" />
            ) : (
              formatTracks(displayCount)
            )}
          </span>
        </div>

        <div
          ref={scrollRef}
          data-scroll-fade
          className="relative min-h-0 flex-1 overflow-y-auto p-2 scrollbar-hidden overscroll-contain animate-content-fade-in"
        >
          {loading ? (
            <div className="space-y-1 p-2">
              {Array.from({ length: skeletonCount }, (_, index) => (
                <div key={index} className="flex items-center gap-3 rounded-lg p-2">
                  <span className="h-10 w-10 flex-shrink-0 skeleton-shimmer rounded bg-white/[0.06]" />
                  <span className="min-w-0 flex-1 space-y-2">
                    <span className="block h-3 w-1/2 skeleton-shimmer rounded bg-white/[0.06]" />
                    <span className="block h-2.5 w-1/3 skeleton-shimmer rounded bg-white/[0.04]" />
                  </span>
                  <span className="h-2.5 w-8 skeleton-shimmer rounded bg-white/[0.05]" />
                </div>
              ))}
            </div>
          ) : (
            <TrackList tracks={tracks} virtualize scrollRef={scrollRef} showQueueButton playlistId={playlistId} />
          )}
        </div>
      </aside>
    </div>,
    document.body
  );
}
