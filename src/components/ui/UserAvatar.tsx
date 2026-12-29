import { useState } from 'react';
import type { CSSProperties } from 'react';
import { artworkUrl } from '@lib/artwork';
import { useCachedCover } from '@hooks/ui/useCachedCover';

// soundcloud отдаёт серую заглушку своим url, считаем её отсутствием аватара
const DEFAULT_AVATAR_RE = /default/i;

interface UserAvatarProps {
  url?: string | null;
  size?: number;
  className?: string;
  style?: CSSProperties;
}

// кружок юзера: реальный аватар или та же заглушка силуэтом, но в цветах темы
export function UserAvatar({ url, size, className = '', style }: UserAvatarProps) {
  const [failed, setFailed] = useState<string | null>(null);
  const box = size ? { width: size, height: size } : undefined;
  const usable = url && !DEFAULT_AVATAR_RE.test(url) ? url : null;
  // аватар просим под dpr 2: круг рисуется крупно, мыло заметно
  const sized = artworkUrl(usable, (size ?? 40) * 2);
  const cached = useCachedCover(sized);
  // ошибка сети на прямом url не должна прятать локальную копию,
  // которую rust скачал через прокси уже после неудачной попытки webview
  const src = cached ?? sized;

  if (src && failed !== src) {
    return (
      <img
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        className={`rounded-full object-cover ${className}`}
        style={{ ...box, ...style }}
        onError={() => setFailed(src)}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className={`grid place-items-center overflow-hidden rounded-full ${className}`}
      style={{
        ...box,
        background:
          'linear-gradient(160deg, var(--accent-secondary), var(--accent-primary))',
        ...style,
      }}
    >
      <svg viewBox="0 0 32 32" className="h-full w-full" fill="var(--accent-active)">
        <circle cx="16" cy="12.6" r="6" />
        <path d="M16 21c-7.2 0-13 5.8-13 13h26c0-7.2-5.8-13-13-13z" />
      </svg>
    </span>
  );
}
