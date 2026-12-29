import { useMemo } from 'react';

interface IconProps {
  name: string;
  className?: string;
  size?: number;
  filled?: boolean;
  strokeWidth?: number;
}

const modules = import.meta.glob('/src/assets/icons/lucide/*.svg', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const icons: Record<string, string> = {};
for (const [path, raw] of Object.entries(modules)) {
  const name = path.split('/').pop()!.replace('.svg', '');
  icons[name] = raw;
}

const cache = new Map<string, string>();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    cache.clear();
  });
}

function prepare(
  svg: string,
  size: number,
  className: string,
  filled: boolean,
  strokeWidth?: number,
): string {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const el = doc.querySelector('svg');
  if (!el) return '';
  el.removeAttribute('width');
  el.removeAttribute('height');
  el.setAttribute('width', String(size));
  el.setAttribute('height', String(size));
  if (className) el.setAttribute('class', className);
  if (strokeWidth) el.setAttribute('stroke-width', String(strokeWidth));

  if (filled) {
    el.setAttribute('fill', 'currentColor');
    const shapes = el.querySelectorAll('path, circle, rect, polygon, ellipse');
    shapes.forEach((shape) => {
      const currentFill = shape.getAttribute('fill');
      if (!currentFill || currentFill === 'none') {
        shape.setAttribute('fill', 'currentColor');
      }
    });
  }

  return el.outerHTML;
}

// явные цвета уважаем, приглушённые меняем на акцент
const KEEP_COLOR = /^text-(bg-|red-|green-|amber-|white|black|transparent|\[)/;

function resolveColor(name: string, className: string): string {
  const parts = className.split(/\s+/).filter(Boolean);

  // удаление всегда красное
  if (name.startsWith('trash')) {
    if (parts.some((cls) => /^text-red-/.test(cls))) return className;
    const rest = parts.filter((cls) => !/^text-text-/.test(cls)).join(' ');
    return `text-red-400 ${rest}`.trim();
  }

  if (parts.some((cls) => KEEP_COLOR.test(cls))) return className;

  const rest = parts.filter((cls) => !/^text-text-/.test(cls)).join(' ');
  return `text-[var(--accent-primary)] ${rest}`.trim();
}

export function Icon({
  name,
  className = '',
  size = 20,
  filled = false,
  strokeWidth,
}: IconProps) {
  const html = useMemo(() => {
    const raw = icons[name];
    if (!raw) return '';

    const finalClassName = resolveColor(name, className);
    const key = `${name}|${size}|${finalClassName}|${filled ? 'f' : 's'}|${strokeWidth ?? ''}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const result = prepare(raw, size, finalClassName, filled, strokeWidth);
    if (cache.size > 500) cache.clear();
    cache.set(key, result);
    return result;
  }, [name, size, className, filled, strokeWidth]);

  if (!html) {
    return (
      <span
        className={`inline-block ${className} bg-[var(--accent-muted)] rounded skeleton-shimmer`}
        style={{ width: size, height: size }}
      />
    );
  }

  return <span className="icon-motion" dangerouslySetInnerHTML={{ __html: html }} />;
}