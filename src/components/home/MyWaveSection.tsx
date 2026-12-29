import { useState } from 'react';
import { Icon } from '@components/ui/Icon';
import { MyWaveTrackItem } from './MyWaveTrackItem';
import type { Track } from '@store/types';

interface Props {
  tracks: Track[];
  isLoading: boolean;
  error: string | null;
  onRefresh: () => void;
  onDrop: (trackId: number) => void;
}

const WAVE_ROWS = 6;
const SKELETON_WIDTHS = ['w-3/4', 'w-2/3', 'w-5/6', 'w-1/2', 'w-4/5', 'w-3/5'];

// волна сеткой 2x3: заполняет ширину и не превращается в длинную простыню
export function MyWaveSection({ tracks, isLoading, error, onRefresh, onDrop }: Props) {
  // волна приходит с запасом: сетка показывает первые строки, остальное по кнопке
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? tracks : tracks.slice(0, WAVE_ROWS);
  const hiddenCount = tracks.length - shown.length;

  return (
    <section>
      <div className="mb-2.5 flex items-center justify-between">
        <h2 className="text-sm font-medium text-text-primary">моя волна</h2>
        <button
          type="button"
          onClick={onRefresh}
          disabled={isLoading}
          aria-label="обновить волну"
          className="flex h-7 w-7 items-center justify-center rounded-full border border-border-subtle text-text-tertiary transition-colors hover:border-border-visible hover:bg-white/[0.06] hover:text-text-primary disabled:opacity-40"
        >
          <Icon
            name="rotate-ccw"
            size={14}
            className={`text-[var(--text-tertiary)] ${isLoading ? 'animate-spin' : ''}`}
          />
        </button>
      </div>

      {isLoading && !tracks.length ? (
        <div className="grid grid-cols-1 gap-x-4 md:grid-cols-2">
          {SKELETON_WIDTHS.map((width, i) => (
            <div key={i} className="flex items-center gap-2.5 px-2 py-2">
              <div className="h-9 w-9 shrink-0 rounded-md bg-white/[0.05]" />
              <div className="min-w-0 flex-1">
                <div className={`h-3 rounded bg-white/[0.05] ${width}`} />
                <div className="mt-1.5 h-2 w-1/3 rounded bg-white/[0.04]" />
              </div>
            </div>
          ))}
        </div>
      ) : error && !tracks.length ? (
        <div className="flex flex-col items-start gap-2 py-6">
          <p className="text-xs text-text-tertiary">{error}</p>
          <button
            type="button"
            onClick={onRefresh}
            className="rounded-lg bg-white/[0.06] px-2.5 py-1 text-[11px] text-text-secondary transition-colors hover:bg-white/[0.1]"
          >
            повторить
          </button>
        </div>
      ) : shown.length ? (
        <div className="grid grid-cols-1 gap-x-4 gap-y-0.5 md:grid-cols-2">
          {shown.map((track, index) => (
            <MyWaveTrackItem
              key={track.id}
              track={track}
              tracks={tracks}
              index={index}
              onDrop={() => onDrop(track.id)}
            />
          ))}
        </div>
      ) : (
        <p className="py-6 text-xs text-text-tertiary">нет рекомендаций</p>
      )}

      {hiddenCount > 0 && (
        <div className="mt-2 flex">
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="rounded-lg bg-white/[0.06] px-2.5 py-1 text-[11px] text-text-secondary transition-colors hover:bg-white/[0.1]"
          >
            показать ещё {hiddenCount}
          </button>
        </div>
      )}
    </section>
  );
}
