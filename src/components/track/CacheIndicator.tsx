import { Icon } from '@components/ui/Icon';
import type { TrackCacheEntry } from '@store/types';

interface Props {
  entry?: TrackCacheEntry | null;
  size?: number;
  className?: string;
}

export function CacheIndicator({ entry, size = 13, className = '' }: Props) {
  const offline = entry?.offline ?? false;
  const visible = !!entry;

  return (
    <span
      className={`inline-flex flex-shrink-0 items-center justify-center overflow-hidden transition-[width,margin,opacity] duration-100 ease-out ${
        visible ? 'opacity-100' : 'opacity-0'
      } ${offline ? 'text-[var(--accent-primary)]' : 'text-text-tertiary'} ${className}`}
      style={{ width: visible ? size : 0, marginRight: visible ? 6 : 0 }}
      aria-label={visible ? (offline ? 'сохранено офлайн' : 'в кэше') : undefined}
      aria-hidden={!visible}
    >
      <Icon
        key={offline ? 'offline' : 'temp'}
        name={offline ? 'download-cloud' : 'database'}
        size={size}
        className={`animate-content-fade-in transition-transform duration-100 ease-out ${
          visible ? 'scale-100' : 'scale-75'
        }`}
      />
    </span>
  );
}
