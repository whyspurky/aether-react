// временно не используется в ui: компонент и get_waveform сохранены для будущего подключения
import { useEffect, useMemo, useState } from 'react';
import { api } from '@lib/api';
import { useStore } from '@store/store';

const BARS = 96;

function downsample(samples: number[] | null, count: number): number[] {
  if (!samples || samples.length === 0) return [];
  let max = 1;
  for (const value of samples) {
    if (value > max) max = value;
  }
  const out: number[] = [];
  const step = samples.length / count;
  for (let i = 0; i < count; i += 1) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    let peak = 0;
    for (let j = start; j < end && j < samples.length; j += 1) {
      if (samples[j] > peak) peak = samples[j];
    }
    out.push(peak / max);
  }
  return out;
}

interface Props {
  url?: string;
  duration: number;
  onSeek: (pos: number) => void;
}

// рисует пики волны и даёт перемотку кликом; позицию читает только этот компонент,
// чтобы тик плеера не перерисовывал всю страницу
export function Waveform({ url, duration, onSeek }: Props) {
  const position = useStore((s) => s.player.position);
  const [samples, setSamples] = useState<number[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSamples(null);
    if (!url) return;
    api
      .getWaveform(url)
      .then((list) => {
        if (!cancelled) setSamples(list);
      })
      .catch(() => {
        if (!cancelled) setSamples(null);
      });
    return () => {
      cancelled = true;
    };
  }, [url]);

  const bars = useMemo(() => downsample(samples, BARS), [samples]);
  if (!url || bars.length === 0 || duration <= 0) return null;

  const progress = Math.min(1, Math.max(0, position / duration));
  const seekByRatio = (clientX: number, rect: DOMRect) => {
    if (rect.width <= 0) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    onSeek(ratio * duration);
  };

  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label="волна трека"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(Math.min(duration, Math.max(0, position)))}
      onClick={(event) => seekByRatio(event.clientX, event.currentTarget.getBoundingClientRect())}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const delta = event.key === 'ArrowRight' ? 5 : -5;
        onSeek(Math.min(duration, Math.max(0, position + delta)));
      }}
      className="mb-1 flex h-8 w-full cursor-pointer items-center gap-[2px] rounded-md outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
    >
      {bars.map((value, index) => {
        const played = (index + 0.5) / bars.length <= progress;
        return (
          <span
            key={index}
            className="min-w-0 flex-1 rounded-full"
            style={{
              height: `${Math.max(8, Math.min(100, value * 100))}%`,
              backgroundColor: played ? 'var(--accent-primary)' : 'rgba(255,255,255,0.18)',
            }}
          />
        );
      })}
    </div>
  );
}
