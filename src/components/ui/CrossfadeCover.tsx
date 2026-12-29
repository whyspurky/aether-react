import { useCallback, useEffect, useRef, useState } from 'react';
import { Artwork } from './Artwork';

// смена трека: входящая обложка проявляется поверх уходящей, старая снимается
// только когда новая уже пришла. переход не ждет загрузку: 250 мс идут от смены
// трека, поэтому на медленной сети обложка не отстает от текста
const SWAP_MS = 250;
// дольше не ждем: битую обложку держать под старой дальше нельзя
const LOAD_TIMEOUT_MS = 4000;

interface Layer {
  url: string;
  loaded: boolean;
  // слой добавлен после монтирования: только он получает анимацию входа
  enter: boolean;
}

interface CrossfadeCoverProps {
  src?: string | null;
  px: number;
  priority?: boolean;
  iconSize?: number;
  imageClassName?: string;
  durationMs?: number;
  // входящий уже показан слоем кроссфейда: менять обложку без своей анимации,
  // иначе два перехода накладываются и визуал кроссфейда ломается
  instant?: boolean;
}

function CoverLayer({
  layer,
  top,
  px,
  priority,
  iconSize,
  imageClassName,
  durationMs,
  onLoaded,
  onSettled,
}: {
  layer: Layer;
  top: boolean;
  px: number;
  priority?: boolean;
  iconSize?: number;
  imageClassName: string;
  durationMs: number;
  onLoaded: (url: string) => void;
  onSettled: (url: string) => void;
}) {
  const { url, loaded, enter } = layer;
  const [faded, setFaded] = useState(!enter);

  useEffect(() => {
    if (!enter) return;
    const timer = window.setTimeout(() => setFaded(true), durationMs + 20);
    return () => window.clearTimeout(timer);
  }, [enter, durationMs]);

  useEffect(() => {
    if (loaded) return;
    const timer = window.setTimeout(() => onLoaded(url), LOAD_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [loaded, url, onLoaded]);

  // старую обложку снимаем, когда новая и загрузилась, и уже проявилась:
  // иначе при медленной картинке в слоте остается пустота
  useEffect(() => {
    if (!top || !loaded || !faded) return;
    const timer = window.setTimeout(() => onSettled(url), 60);
    return () => window.clearTimeout(timer);
  }, [top, loaded, faded, url, onSettled]);

  return (
    <div
      className={`absolute inset-0 ${enter ? 'cover-swap-in' : ''}`}
      style={enter ? { animationDuration: `${durationMs}ms` } : undefined}
    >
      <Artwork
        src={url}
        px={px}
        priority={priority}
        iconSize={iconSize}
        className={imageClassName}
        onLoad={() => onLoaded(url)}
      />
    </div>
  );
}

export function CrossfadeCover({
  src,
  px,
  priority,
  iconSize,
  imageClassName = 'h-full w-full object-cover',
  durationMs = SWAP_MS,
  instant = false,
}: CrossfadeCoverProps) {
  const [layers, setLayers] = useState<Layer[]>(() =>
    src ? [{ url: src, loaded: true, enter: false }] : []
  );
  const lastUrlRef = useRef<string | null>(src ?? null);

  useEffect(() => {
    if (!src) {
      lastUrlRef.current = null;
      setLayers([]);
      return;
    }
    if (lastUrlRef.current === src) return;
    lastUrlRef.current = src;
    // оставляем только видимый слой: при быстром переключении треков
    // недогруженные слои копить незачем
    setLayers((prev) => {
      const visible = [...prev].reverse().find((layer) => layer.loaded);
      // вернулись к уже показанной обложке: незачем гасить и проявлять заново
      if (visible?.url === src) return [visible];
      return [
        ...(visible ? [visible] : []),
        { url: src, loaded: false, enter: !instant },
      ];
    });
  }, [src, instant]);

  const markLoaded = useCallback((url: string) => {
    setLayers((prev) => {
      if (!prev.some((layer) => layer.url === url && !layer.loaded)) return prev;
      return prev.map((layer) =>
        layer.url === url ? { ...layer, loaded: true } : layer
      );
    });
  }, []);

  const dropBelow = useCallback((url: string) => {
    setLayers((prev) => {
      const index = prev.findIndex((layer) => layer.url === url);
      return index > 0 ? prev.slice(index) : prev;
    });
  }, []);

  return (
    <>
      {layers.length === 0 && (
        <Artwork
          src={null}
          px={px}
          priority={priority}
          iconSize={iconSize}
          className={imageClassName}
        />
      )}
      {layers.map((layer, index) => (
        <CoverLayer
          key={layer.url}
          layer={layer}
          top={index === layers.length - 1}
          px={px}
          priority={priority}
          iconSize={iconSize}
          imageClassName={imageClassName}
          durationMs={durationMs}
          onLoaded={markLoaded}
          onSettled={dropBelow}
        />
      ))}
    </>
  );
}
