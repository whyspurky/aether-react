import { useEffect, useState } from 'react';
import { PlayMorphIcon } from './PlayMorphIcon';

// короткая загрузка не должна мигать кругом: он выезжает только если ждем дольше
const LOADING_DELAY_MS = 500;

// иконка и круг живут вместе: один уезжает в масштаб, второй наезжает
const fade = 'transition-[opacity,transform] duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)]';

export function PlayPauseGlyph({
  playing,
  loading,
  size = 18,
}: {
  playing: boolean;
  loading: boolean;
  size?: number;
}) {
  const [spinning, setSpinning] = useState(false);

  useEffect(() => {
    if (!loading) {
      setSpinning(false);
      return;
    }
    const timer = window.setTimeout(() => setSpinning(true), LOADING_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [loading]);

  return (
    <span
      className="relative inline-flex items-center justify-center"
      style={{ width: size, height: size }}
    >
      <span
        className={`absolute inset-0 grid place-items-center ${fade} ${
          spinning ? 'scale-[0.45] opacity-0' : 'scale-100 opacity-100'
        }`}
      >
        {/* пока грузим, морф держим на паузе: после старта не будет лишнего перехода */}
        <PlayMorphIcon playing={loading || playing} size={size} />
      </span>
      <span
        className={`absolute inset-0 grid place-items-center ${fade} ${
          spinning ? 'scale-100 opacity-100' : 'scale-[0.45] opacity-0'
        }`}
      >
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          aria-hidden
          className="play-spinner-ring"
        >
          <circle
            cx="12"
            cy="12"
            r="9.5"
            pathLength={100}
            fill="none"
            stroke="currentColor"
            strokeWidth={2.6}
            strokeLinecap="round"
          />
        </svg>
      </span>
    </span>
  );
}
