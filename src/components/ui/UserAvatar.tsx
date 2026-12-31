import { useState } from 'react';
import type { CSSProperties } from 'react';
import { artworkMirrorUrls, artworkUrl } from '@lib/artwork';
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
  // аватар просим под dpr 2: круг рисуется крупно, мыло заметно
  const sized = artworkUrl(url && !DEFAULT_AVATAR_RE.test(url) ? url : null, (size ?? 40) * 2);
  const cached = useCachedCover(sized);
  const box = size ? { width: size, height: size } : undefined;
  // ошибка сети на прямом url не должна прятать локальную копию,
  // которую rust скачал через прокси уже после неудачной попытки webview;
  // последними идут зеркала sndcdn i1..i4
  const candidates = [cached, sized, ...artworkMirrorUrls(sized)].filter(
    (value, index, list): value is string => !!value && list.indexOf(value) === index
  );
  const head = candidates[0] ?? '';
  const [attempts, setAttempts] = useState({ head, index: 0 });
  const index = attempts.head === head ? attempts.index : 0;
  const src = candidates[index] ?? null;

  if (src) {
    return (
      <img
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        className={`rounded-full object-cover ${className}`}
        style={{ ...box, ...style }}
        onError={() => setAttempts({ head, index: index + 1 })}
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
