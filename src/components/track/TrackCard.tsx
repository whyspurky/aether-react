import { useNavigate } from 'react-router-dom';
import { Icon } from '@components/ui/Icon';
import { Artwork } from '@components/ui/Artwork';
import { useStore } from '@store/store';
import { useTrackContextMenu } from '@hooks/ui/useTrackContextMenu';
import { CacheIndicator } from './CacheIndicator';
import { SourceBadge } from './SourceBadge';
import type { Track } from '@store/types';
import { formatMs } from '@lib/format';
import { useCoverShapeClass } from '@lib/coverShape';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';
import { useHoverPrefetch } from '@hooks/ui/useHoverPrefetch';

interface TrackCardProps {
  track: Track;
  index?: number;
  tracks?: Track[];
  // ширина обложки: главная рисует плитки мельче, страница артиста крупнее
  width?: number;
}

export function TrackCard({ track, index = 0, tracks, width = 160 }: TrackCardProps) {
  const navigate = useNavigate();
  const playTrack = useStore((s) => s.playTrack);
  const cacheEntry = useStore((s) => s.offline.entries[track.id]);
  const showSource = useStore((s) => s.appearance.player.rowFields.source);
  const coverShape = useCoverShapeClass();
  const transparent = usePanelsTransparent();
  const { openTrackMenu } = useTrackContextMenu();
  const { onHover, cancel: cancelHover } = useHoverPrefetch();

  const handlePlay = async () => {
    const list = tracks ?? [track];
    const i = tracks ? index : 0;
    await playTrack(track, list.slice(i), 0, 'trackcard');
  };

  const handleArtistClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    const id = track.user?.id;
    if (id) navigate(`/artist/${id}`);
  };

  return (
    <div
      className="group relative flex-shrink-0 cursor-pointer rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
      style={{ width }}
      role="button"
      tabIndex={0}
      aria-label={`воспроизвести ${track.title || 'трек'}`}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          void handlePlay();
        }
      }}
      onClick={handlePlay}
      onPointerEnter={() => onHover(track)}
      onPointerLeave={cancelHover}
      onContextMenu={(e) => {
        e.preventDefault();
        openTrackMenu(track, e);
      }}
    >
      <div
        className={`relative aspect-square overflow-hidden ${transparent ? 'bg-bg-secondary/60' : 'bg-bg-secondary'} ${coverShape}`}
      >
        <Artwork
          src={track.artwork_url || track.user?.avatar_url}
          px={width}
          alt={track.title}
          iconSize={28}
          className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.04]"
        />

        {/* внутренняя обводка: тёмные обложки не сливаются с фоном */}
        <span
          aria-hidden
          className={`pointer-events-none absolute inset-0 ${coverShape}`}
          style={{ boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.1)' }}
        />

        {/* кнопка play выезжает из правого нижнего угла */}
        <span
          aria-hidden
          className="pointer-events-none absolute bottom-2 right-2 flex h-9 w-9 translate-y-1 items-center justify-center rounded-full bg-[var(--accent-primary)] text-[var(--bg-primary)] opacity-0 shadow-lg transition-[opacity,transform] duration-200 ease-out group-hover:translate-y-0 group-hover:opacity-100"
        >
          <Icon name="play" size={13} filled className="text-[var(--bg-primary)]" />
        </span>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            openTrackMenu(track, e, { below: true });
          }}
          aria-label="меню трека"
          className="absolute right-1.5 top-1.5 z-10 flex h-7 w-7 items-center justify-center rounded-md bg-black/45 text-white opacity-0 backdrop-blur-sm transition-opacity duration-150 hover:bg-black/65 focus-visible:opacity-100 group-hover:opacity-100"
        >
          <Icon name="ellipsis-vertical" size={14} className="text-white" />
        </button>
      </div>

      <div className="mt-2 space-y-0.5">
        <div className="flex min-w-0 items-center">
          <CacheIndicator entry={cacheEntry} size={12} />
          <h4 className="min-w-0 truncate text-[13px] font-medium leading-tight text-text-primary transition-colors group-hover:text-[var(--accent-primary)]">
            {track.title || 'без названия'}
          </h4>
          {showSource && <SourceBadge source={track.source} size={12} className="ml-2" />}
        </div>
        <p className="truncate text-[11px] leading-tight text-text-tertiary">
          {track.user?.id ? (
            <span
              onClick={handleArtistClick}
              className="cursor-pointer underline-offset-2 transition-colors hover:text-text-primary hover:underline"
            >
              {track.user.username}
            </span>
          ) : (
            track.user?.username || ''
          )}
          {track.user?.username && <span className="mx-1 opacity-50">·</span>}
          <span className="tabular-nums">{formatMs(track.duration || 0)}</span>
        </p>
      </div>
    </div>
  );
}
