import { Icon } from '@components/ui/Icon';
import type { TrackSource } from '@store/types';

interface Props {
  source?: TrackSource;
  size?: number;
  className?: string;
}

// знак источника живёт строкой рядом с названием: на обложке он мельче 12 px и не читается
export function SourceBadge({ source, size = 12, className = '' }: Props) {
  const yt = source === 'ytmusic';
  return (
    <span
      role="img"
      aria-label={yt ? 'youtube music' : 'soundcloud'}
      className={`pointer-events-none inline-flex shrink-0 items-center justify-center ${className}`}
      style={{ width: size, height: size }}
    >
      <Icon name={yt ? 'youtubemusic' : 'soundcloud'} size={size} className="text-white/80" />
    </span>
  );
}
