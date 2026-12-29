import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@components/ui/Icon';
import { Artwork } from '@components/ui/Artwork';
import { SourceBadge } from '@components/track/SourceBadge';
import { useStore } from '@store/store';
import { useTrackContextMenu } from '@hooks/ui/useTrackContextMenu';
import { useHoverPrefetch } from '@hooks/ui/useHoverPrefetch';
import { formatDuration, formatMs, formatTracks } from '@lib/format';
import type { Track } from '@store/types';

const MAX_ROWS = 10;

// снимок живёт весь запуск приложения: новая история появится здесь только после перезапуска
let sessionHistory: Track[] | null = null;

// нижний уровень: спокойный статический список возврата в две колонки
export function RecentTracks({ tracks }: { tracks: Track[] }) {
  const navigate = useNavigate();
  const playTrack = useStore((state) => state.playTrack);
  const hydrated = useStore((state) => state.libraryHydrated);
  const totalTracks = useStore((state) => state.tracksCompletedCount);
  const totalListenedMs = useStore((state) => state.totalListenedMs);
  const { openTrackMenu } = useTrackContextMenu();
  const { onHover, cancel: cancelHover } = useHoverPrefetch();
  const [frozen, setFrozen] = useState<Track[] | null>(() => sessionHistory);

  useEffect(() => {
    if (frozen || !hydrated) return;
    const snapshot = sessionHistory ?? tracks;
    sessionHistory = snapshot;
    setFrozen(snapshot);
  }, [frozen, hydrated, tracks]);

  const shown = useMemo(() => (frozen ?? []).slice(0, MAX_ROWS), [frozen]);
  const lifetime = formatDuration(totalListenedMs);

  if (frozen === null) {
    return (
      <section aria-label="Недавно слушали" aria-busy="true">
        <h2 className="mb-3 text-lg font-medium text-text-primary">Недавно слушали</h2>
        <div aria-hidden className="grid grid-cols-1 gap-x-5 gap-y-1 md:grid-cols-2">
          {[...Array(6)].map((_, index) => (
            <div key={index} className="flex items-center gap-2.5 px-2 py-1.5">
              <div className="h-9 w-9 shrink-0 rounded-md bg-white/[0.05]" />
              <div className="min-w-0 flex-1">
                <div className="h-3 w-2/5 rounded bg-white/[0.05]" />
                <div className="mt-1.5 h-2 w-1/4 rounded bg-white/[0.035]" />
              </div>
            </div>
          ))}
        </div>
      </section>
    );
  }

  if (!shown.length) return null;

  const play = (track: Track) => {
    const queue = frozen ?? [];
    const index = Math.max(0, queue.findIndex((item) => item.id === track.id));
    void playTrack(track, queue, index, 'Недавно слушали');
  };

  return (
    <section aria-labelledby="home-recent-title">
      <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="home-recent-title" className="text-lg font-medium text-text-primary">
          Недавно слушали
        </h2>
        {totalTracks > 0 && (
          <p className="text-xs tabular-nums text-text-tertiary">
            {formatTracks(totalTracks)}
            {lifetime ? ` · ${lifetime}` : ''}
          </p>
        )}
      </div>

      <div className="grid grid-cols-1 gap-x-5 md:grid-cols-2">
        {shown.map((track) => {
          const title = track.title || 'без названия';
          return (
            <div
              key={track.id}
              role="button"
              tabIndex={0}
              onClick={() => play(track)}
              onPointerEnter={() => onHover(track)}
              onPointerLeave={cancelHover}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  play(track);
                }
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                openTrackMenu(track, event);
              }}
              className="group flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 outline-none transition-colors hover:bg-white/[0.05] focus-visible:bg-white/[0.05] focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            >
              <Artwork
                src={track.artwork_url || track.user?.avatar_url}
                px={36}
                fallbackSeed={track.id}
                iconSize={14}
                className="h-9 w-9 shrink-0 rounded-md object-cover"
              />

              <div className="min-w-0 flex-1">
                <h3 className="truncate text-[13px] font-medium text-text-primary">{title}</h3>
                <p className="flex min-w-0 items-center gap-1.5 truncate text-[11px] text-text-tertiary">
                  {track.user?.id ? (
                    <span
                      onClick={(event) => {
                        event.stopPropagation();
                        navigate(`/artist/${track.user!.id}`);
                      }}
                      className="cursor-pointer truncate transition-colors hover:text-text-secondary"
                    >
                      {track.user.username}
                    </span>
                  ) : (
                    <span className="truncate">{track.user?.username || ''}</span>
                  )}
                  {track.source && <SourceBadge source={track.source} size={10} />}
                </p>
              </div>

              <span className="shrink-0 text-[11px] tabular-nums text-text-tertiary">
                {formatMs(track.duration || 0)}
              </span>

              <button
                type="button"
                aria-label="меню трека"
                onClick={(event) => {
                  event.stopPropagation();
                  openTrackMenu(track, event, { below: true });
                }}
                className="rounded-md p-1 text-text-tertiary opacity-0 transition-opacity duration-100 hover:bg-white/[0.08] hover:text-text-primary focus-visible:opacity-100 group-hover:opacity-100"
              >
                <Icon name="ellipsis-vertical" size={14} />
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
