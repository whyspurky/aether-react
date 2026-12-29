import { useNavigate } from 'react-router-dom';
import { Icon } from '@components/ui/Icon';
import { Artwork } from '@components/ui/Artwork';
import { useStore } from '@store/store';
import { useTrackContextMenu } from '@hooks/ui/useTrackContextMenu';
import { formatMs } from '@lib/format';
import { useCoverShapeClass } from '@lib/coverShape';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';
import { useHoverPrefetch } from '@hooks/ui/useHoverPrefetch';
import type { Track } from '@store/types';

interface Props {
  track: Track;
  tracks: Track[];
  index: number;
  // подпись очереди: у волны одна, у ленты другая
  label?: string;
  onDrop?: () => void;
}

export function MyWaveTrackItem({ track, tracks, index, label = 'Моя Волна', onDrop }: Props) {
  const navigate = useNavigate();
  const playTrack = useStore((s) => s.playTrack);
  const { openTrackMenu } = useTrackContextMenu();
  const { onHover, cancel: cancelHover } = useHoverPrefetch();
  const coverShape = useCoverShapeClass();
  const transparent = usePanelsTransparent();

  const startIndex = tracks.findIndex((t) => t.id === track.id);
  const queue = tracks.slice(startIndex >= 0 ? startIndex : 0);

  const handleArtistClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    const id = track.user?.id;
    if (id) navigate(`/artist/${id}`);
  };

  const handlePlay = () => {
    void playTrack(track, queue, 0, label);
  };

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={handlePlay}
      onPointerEnter={() => onHover(track)}
      onPointerLeave={cancelHover}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handlePlay();
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        openTrackMenu(track, e, { onDropFromWave: onDrop });
      }}
      className="group relative flex cursor-pointer items-center gap-2.5 rounded-xl px-2 py-2 outline-none transition-colors hover:bg-white/[0.06] focus-visible:bg-white/[0.06]"
    >
      <span className="relative flex h-4 w-4 shrink-0 items-center justify-center">
        <span className="text-[11px] tabular-nums text-text-tertiary transition-opacity group-hover:opacity-0">
          {index + 1}
        </span>
        <Icon
          name="play"
          size={10}
          filled
          className="absolute inset-0 m-auto text-[var(--text-primary)] opacity-0 transition-opacity group-hover:opacity-100"
        />
      </span>

      <Artwork
        src={track.artwork_url || track.user?.avatar_url}
        px={36}
        alt=""
        iconSize={14}
        className={`h-9 w-9 shrink-0 object-cover ${coverShape}`}
      />

      <div className="min-w-0 flex-1">
        <h4 className="min-w-0 truncate text-[13px] font-medium text-text-primary transition-colors group-hover:text-[var(--accent-primary)]">
          {track.title || 'без названия'}
        </h4>
        <p className="truncate text-[11px] text-text-tertiary">
          {track.user?.id ? (
            <span
              onClick={handleArtistClick}
              className="cursor-pointer transition-colors hover:text-text-primary hover:underline hover:underline-offset-2"
            >
              {track.user.username}
            </span>
          ) : (
            track.user?.username || ''
          )}
        </p>
      </div>

      <span className="shrink-0 text-[11px] tabular-nums text-text-tertiary transition-opacity group-hover:opacity-0">
        {formatMs(track.duration || 0)}
      </span>

      {/* действия лежат поверх длительности: строка не дёргается при наведении */}
      <div
        className={`pointer-events-none absolute right-2 top-1/2 flex -translate-y-1/2 items-center rounded-lg bg-white/[0.08] px-1 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 ${
          transparent ? 'backdrop-blur-sm' : ''
        }`}
      >
        <button
          type="button"
          aria-label="меню трека"
          onClick={(e) => {
            e.stopPropagation();
            openTrackMenu(track, e, { below: true, onDropFromWave: onDrop });
          }}
          className="flex h-6 w-6 items-center justify-center rounded-md text-text-tertiary transition-colors hover:bg-white/[0.08] hover:text-text-primary"
        >
          <Icon name="ellipsis-vertical" size={13} />
        </button>
      </div>
    </div>
  );
}
