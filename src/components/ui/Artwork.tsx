import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { useStore } from '@store/store';
import { artworkHeroChain, artworkMirrorUrls, artworkSrcSet, artworkUrl, coverCapPx } from '@lib/artwork';
import { isLocalCover } from '@lib/format';
import { fallbackArtStyle } from '@lib/coverFallback';
import { useCachedCover } from '@hooks/ui/useCachedCover';
import { Icon } from './Icon';

// хосты youtube-превью: именно они висят, если провайдер режет google
const YTIMG_HOST = /^https?:\/\/(?:i\.ytimg\.com|img\.youtube\.com)\//i;

interface ArtworkProps {
  src?: string | null;
  // сторона отрисовки в css px: из неё собирается srcset, поэтому размер
  // приходит числом, а не только классом w-10 h-10
  px: number;
  alt?: string;
  className?: string;
  // обложка первого экрана: грузится сразу и без потолка качества
  priority?: boolean;
  iconSize?: number;
  fallbackIcon?: string;
  fallbackClassName?: string;
  fallbackIconClassName?: string;
  // другая картинка, если своя не открылась: свой файл обложки плейлиста
  // мог пропасть с диска, тогда показываем исходную обложку источника
  fallbackSrc?: string | null;
  // обложка проявилась: нужно кроссфейду смены трека
  onLoad?: () => void;
  // нет обложки: детерминированный градиент из seed вместо серой ноты
  fallbackSeed?: string | number;
  // кадр картинки: сдвиг и зум своей обложки плейлиста, на заглушки не влияет
  style?: CSSProperties;
}

// обложка: размер в url считает artwork.ts, второй шанс получает исходный url
// (он пришёл из api и существует), третий это fallbackSrc, дальше заглушка
export function Artwork({
  src,
  px,
  alt = '',
  className = '',
  priority = false,
  iconSize = 16,
  fallbackIcon = 'music',
  fallbackClassName = 'bg-bg-secondary',
  fallbackIconClassName = 'text-[var(--text-tertiary)]',
  fallbackSrc,
  onLoad,
  fallbackSeed,
  style,
}: ArtworkProps) {
  const quality = useStore((s) => s.perf.coverQuality);
  const cap = priority ? Number.POSITIVE_INFINITY : coverCapPx(quality);
  // первый экран перебирает варианты ютуба по убыванию: 404 на hq720 не должен
  // оставлять маленький кадр из строки
  const chain = priority ? artworkHeroChain(src, px) : [];
  const sized = priority ? chain[0] ?? null : artworkUrl(src, px, cap);
  const srcSet = priority ? undefined : artworkSrcSet(src, px, cap);
  const raw = src && !isLocalCover(src) ? src : null;
  // локальная копия важнее сети: она уже на диске и не требует запроса
  const cached = useCachedCover(sized);
  // зеркала sndcdn пробуем сразу после основной ссылки, до сырого url и заглушки
  const candidates = [
    cached,
    sized,
    ...artworkMirrorUrls(sized),
    ...chain,
    raw,
    ...artworkMirrorUrls(raw),
    fallbackSrc,
  ].filter((url, index, list): url is string => !!url && list.indexOf(url) === index);

  const head = candidates[0] ?? null;
  const [attempts, setAttempts] = useState<{ head: string | null; index: number }>({
    head,
    index: 0,
  });
  const index = attempts.head === head ? attempts.index : 0;
  const url = candidates[index] ?? null;

  // ytimg в россии молчит: без таймаута квадрат обложки висит десятки секунд.
  // по таймауту пропускаем все оставшиеся ytimg-кандидаты, они с того же хоста,
  // и уходим на fallbackSrc или заглушку. остальные хосты не трогаем.
  // кандидаты читаем через ref: новый массив на каждый рендер сбрасывал бы таймер
  const candidatesRef = useRef(candidates);
  candidatesRef.current = candidates;
  const loaded = useRef(false);
  useEffect(() => {
    loaded.current = false;
    if (!url || !YTIMG_HOST.test(url)) return;
    const timer = window.setTimeout(() => {
      if (loaded.current) return;
      setAttempts((prev) => {
        if (prev.head !== head || prev.index !== index) return prev;
        const list = candidatesRef.current;
        let next = index + 1;
        while (next < list.length && YTIMG_HOST.test(list[next] ?? '')) next += 1;
        return { head, index: next };
      });
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [url, head, index]);

  if (!url) {
    if (fallbackSeed !== undefined) {
      return (
        <span
          aria-hidden
          className={`block ${className}`}
          style={fallbackArtStyle(fallbackSeed)}
        />
      );
    }
    return (
      <span aria-hidden className={`grid place-items-center ${fallbackClassName} ${className}`}>
        <Icon name={fallbackIcon} size={iconSize} className={fallbackIconClassName} />
      </span>
    );
  }

  return (
    <img
      src={url}
      srcSet={index === 0 && !cached ? srcSet : undefined}
      alt={alt}
      className={className}
      style={style}
      loading={priority ? 'eager' : 'lazy'}
      decoding="async"
      fetchPriority={priority ? 'high' : 'auto'}
      draggable={false}
      onLoad={() => {
        loaded.current = true;
        // показ уже скачал картинку в webview: второй запрос ради диска не нужен,
        // на диск греют только явные prefetch-сценарии
        onLoad?.();
      }}
      onError={() => setAttempts({ head, index: index + 1 })}
    />
  );
}
