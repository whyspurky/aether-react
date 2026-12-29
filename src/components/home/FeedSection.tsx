import { useMemo, useState } from 'react';
import type { MouseEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@components/ui/Icon';
import { Artwork } from '@components/ui/Artwork';
import { SourceBadge } from '@components/track/SourceBadge';
import { useStore } from '@store/store';
import { formatMs } from '@lib/format';
import { useCoverShapeClass } from '@lib/coverShape';
import { useTrackContextMenu } from '@hooks/ui/useTrackContextMenu';
import { useHoverPrefetch } from '@hooks/ui/useHoverPrefetch';
import { usePlaylistDrawer } from '@components/playlist/PlaylistDrawerProvider';
import { CacheIndicator } from '@components/track/CacheIndicator';
import type { FeedItem, Playlist, Track } from '@store/types';

export interface FeedController {
  items: FeedItem[];
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  refresh: () => void;
  loadMore: () => void;
}

const INITIAL_ROWS = 6;
const VISIBLE_STEP = 12;
const SKELETON_ROWS = 4;
const GENRE_CHIPS = 5;

function normalizeGenre(value: string | undefined | null): string | null {
  if (!value) return null;
  const genre = value.trim().toLowerCase();
  return genre.length ? genre : null;
}

function itemGenre(item: FeedItem): string | null {
  return normalizeGenre(item.track?.genre ?? item.playlist?.genre);
}

function playlistCover(playlist: Playlist): string | null {
  return (
    playlist.artwork_url ||
    playlist.tracks?.[0]?.artwork_url ||
    playlist.tracks?.[0]?.user?.avatar_url ||
    null
  );
}

function Cover({ src, icon }: { src: string | null; icon: string }) {
  const coverShape = useCoverShapeClass();
  return (
    <span className="relative flex-shrink-0">
      <Artwork
        src={src}
        px={36}
        fallbackIcon={icon}
        iconSize={14}
        fallbackClassName="bg-white/[0.05]"
        className={`h-9 w-9 shrink-0 object-cover ${coverShape}`}
      />
    </span>
  );
}

function Note({ reposter, separator }: { reposter: string; separator?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1">
      <Icon name="repeat" size={9} className="text-[var(--text-tertiary)]" />
      {reposter}
      {separator && <span className="mx-1 opacity-50">·</span>}
    </span>
  );
}

function TrackRow({ item, queue }: { item: FeedItem; queue: Track[] }) {
  const navigate = useNavigate();
  const playTrack = useStore((s) => s.playTrack);
  const cacheEntry = useStore((s) => (item.track ? s.offline.entries[item.track.id] : undefined));
  const showSource = useStore((s) => s.appearance.player.rowFields.source);
  const { openTrackMenu } = useTrackContextMenu();
  const { onHover, cancel: cancelHover } = useHoverPrefetch();
  const track = item.track;
  if (!track) return null;

  const handleArtist = (e: MouseEvent) => {
    e.stopPropagation();
    if (track.user?.id) navigate(`/artist/${track.user.id}`);
  };

  return (
    <div
      onClick={() => playTrack(track, queue, Math.max(0, queue.findIndex((t) => t.id === track.id)), 'Лента')}
      onPointerEnter={() => onHover(track)}
      onPointerLeave={cancelHover}
      onContextMenu={(e) => {
        e.preventDefault();
        openTrackMenu(track, e);
      }}
      className="group flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 transition-colors duration-100 ease-out hover:bg-white/[0.06]"
    >
      <Cover src={track.artwork_url || track.user?.avatar_url || null} icon="music" />

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center">
          <CacheIndicator entry={cacheEntry} size={10} />
          <h4 className="min-w-0 truncate text-[13px] font-medium text-text-primary">
            {track.title || 'без названия'}
          </h4>
          {showSource && <SourceBadge source={track.source} size={11} className="ml-2" />}
        </div>
        <p className="truncate text-[11px] text-text-tertiary">
          {item.reposter && <Note reposter={item.reposter} separator />}
          {track.user?.id ? (
            <span onClick={handleArtist} className="cursor-pointer transition-colors hover:text-text-secondary">
              {track.user.username}
            </span>
          ) : (
            track.user?.username || ''
          )}
        </p>
      </div>

      <span className="text-[11px] tabular-nums text-text-tertiary">{formatMs(track.duration || 0)}</span>

      <button
        type="button"
        aria-label="меню трека"
        onClick={(e) => {
          e.stopPropagation();
          openTrackMenu(track, e, { below: true });
        }}
        className="rounded-md p-1 text-text-tertiary opacity-0 transition-opacity duration-100 hover:bg-white/[0.08] hover:text-text-primary focus-visible:opacity-100 group-hover:opacity-100"
      >
        <Icon name="ellipsis-vertical" size={14} />
      </button>
    </div>
  );
}

function PlaylistRow({ item }: { item: FeedItem }) {
  const { openPlaylist } = usePlaylistDrawer();
  const playlist = item.playlist;
  if (!playlist) return null;

  const title = playlist.title || playlist.name || 'без названия';
  const count = playlist.track_count ?? playlist.tracks?.length ?? 0;

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => openPlaylist(playlist)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openPlaylist(playlist);
        }
      }}
      className="group flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 outline-none transition-colors hover:bg-[var(--accent-muted)] focus-visible:bg-[var(--accent-muted)]"
    >
      <div className="relative shrink-0">
        <Cover src={playlistCover(playlist)} icon="folder" />
        <span className="absolute -bottom-1 -right-1 flex h-3.5 w-3.5 items-center justify-center rounded-sm border border-border-subtle bg-bg-primary/90">
          <Icon name="folder" size={8} className="text-[var(--text-tertiary)]" />
        </span>
      </div>

      <div className="min-w-0 flex-1">
        <h4 className="min-w-0 truncate text-[13px] font-medium text-text-primary transition-colors group-hover:text-[var(--accent-primary)]">
          {title}
        </h4>
        <p className="truncate text-[11px] text-text-tertiary">
          {item.reposter && <Note reposter={item.reposter} separator />}
          {playlist.user?.username || 'soundcloud'}
          <span className="mx-1 opacity-50">·</span>
          плейлист
          <span className="mx-1 opacity-50">·</span>
          {count} треков
        </p>
      </div>
    </div>
  );
}

export function FeedSection({ feed }: { feed: FeedController }) {
  const { items, loading, error, hasMore, refresh, loadMore } = feed;
  const genres = useStore((s) => s.profile.genres);
  const [genre, setGenre] = useState<string | null>(null);
  const [visible, setVisible] = useState(INITIAL_ROWS);

  const chips = useMemo(
    () =>
      Object.entries(genres)
        .filter(([, value]) => value.w > 0)
        .sort((a, b) => b[1].w - a[1].w)
        .slice(0, GENRE_CHIPS)
        .map(([name]) => name),
    [genres]
  );

  const filtered = useMemo(
    () => (genre ? items.filter((item) => itemGenre(item) === genre) : items),
    [items, genre]
  );

  const tracks = useMemo(
    () => filtered.map((item) => item.track).filter((track): track is Track => Boolean(track)),
    [filtered]
  );

  const shown = filtered.slice(0, visible);
  const canRevealMore = visible < filtered.length;

  const handleGenre = (next: string | null) => {
    setGenre(next);
    setVisible(INITIAL_ROWS);
  };

  return (
    <section>
      <div className="mb-2.5 flex items-center">
        <h2 className="text-sm font-medium text-text-primary">лента</h2>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        {chips.length > 0 && (
          <>
            <button
              type="button"
              onClick={() => handleGenre(null)}
              className={`rounded-full border px-3 py-1.5 text-xs transition-colors ${
                genre === null
                  ? 'border-transparent bg-[var(--accent-primary)] font-medium text-[var(--bg-primary)]'
                  : 'border-border-subtle text-text-secondary hover:border-border-visible hover:text-text-primary'
              }`}
            >
              всё
            </button>
            {chips.map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => handleGenre(name)}
                className={`rounded-full border px-3 py-1.5 text-xs transition-colors ${
                  genre === name
                    ? 'border-transparent bg-[var(--accent-primary)] font-medium text-[var(--bg-primary)]'
                    : 'border-border-subtle text-text-secondary hover:border-border-visible hover:text-text-primary'
                }`}
              >
                {name}
              </button>
            ))}
          </>
        )}

        <button
          type="button"
          onClick={() => refresh()}
          disabled={loading}
          aria-label="обновить ленту"
          className="ml-auto flex h-8 w-8 items-center justify-center rounded-full border border-border-subtle text-text-tertiary transition-colors hover:border-border-visible hover:bg-white/[0.06] hover:text-text-primary disabled:opacity-40"
        >
          <Icon
            name="rotate-ccw"
            size={14}
            className={`text-[var(--text-tertiary)] ${loading ? 'animate-spin' : ''}`}
          />
        </button>
      </div>

      {items.length === 0 && loading && (
        <div className="flex flex-col gap-0.5">
          {[...Array(SKELETON_ROWS)].map((_, i) => (
            <div key={i} className="flex items-center gap-2.5 px-2 py-1.5">
              <div className="h-9 w-9 shrink-0 rounded-md bg-white/[0.05]" />
              <div className="min-w-0 flex-1">
                <div className="h-3 w-3/4 rounded bg-white/[0.05]" />
                <div className="mt-1.5 h-2 w-1/2 rounded bg-white/[0.04]" />
              </div>
            </div>
          ))}
        </div>
      )}

      {items.length === 0 && !loading && error && (
        <div className="flex flex-col items-start gap-2 py-4">
          <p className="text-xs text-text-tertiary">{error}</p>
          <button
            type="button"
            onClick={refresh}
            className="rounded-lg bg-white/[0.06] px-2.5 py-1 text-[11px] text-text-secondary transition-colors hover:bg-white/[0.1]"
          >
            повторить
          </button>
        </div>
      )}

      {items.length === 0 && !loading && !error && (
        <p className="py-4 text-xs text-text-tertiary">
          тут появятся треки и плейлисты тех, на кого ты подписан
        </p>
      )}

      {filtered.length > 0 && (
        <div className="grid grid-cols-1 gap-x-5 xl:grid-cols-2">
          {shown.map((item) =>
            item.kind === 'track' && item.track ? (
              <TrackRow key={item.id} item={item} queue={tracks} />
            ) : (
              <PlaylistRow key={item.id} item={item} />
            )
          )}
        </div>
      )}

      {genre && filtered.length === 0 && (
        <p className="py-4 text-xs text-text-tertiary">в этом жанре пока пусто</p>
      )}

      {(canRevealMore || hasMore) && filtered.length > 0 && (
        <div className="mt-2 flex">
          <button
            type="button"
            onClick={() => {
              if (canRevealMore) setVisible((value) => value + VISIBLE_STEP);
              else loadMore();
            }}
            disabled={loading}
            className="rounded-lg bg-white/[0.06] px-2.5 py-1 text-[11px] text-text-secondary transition-colors hover:bg-white/[0.1] disabled:opacity-40"
          >
            {loading ? 'загружаю' : 'показать ещё'}
          </button>
        </div>
      )}
    </section>
  );
}
