import { useRef, useState, useCallback, useEffect } from 'react';

interface Params {
  trackRef: React.MutableRefObject<HTMLElement | null>;
  effectiveDuration: number;
  onSeek: (pos: number) => void;
}

interface Result {
  isDragging: boolean;
  dragPosRef: React.MutableRefObject<number>;
  handleMouseDown: (e: React.MouseEvent<HTMLElement>) => void;
}

export function useSeekDrag({ trackRef, effectiveDuration, onSeek }: Params): Result {
  const [isDragging, setIsDragging] = useState(false);
  const draggingRef = useRef(false);
  const dragPosRef = useRef(0);
  const rectRef = useRef<DOMRect | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const durationRef = useRef(effectiveDuration);
  durationRef.current = effectiveDuration;

  // если размонтироваться в середине драга, listeners на document не должны остаться
  useEffect(() => () => {
    cleanupRef.current?.();
  }, []);

  const posFromClientX = useCallback((clientX: number): number | null => {
    const el = trackRef.current;
    if (!el) return null;
    const d = durationRef.current;
    if (!d) return null;
    // геометрию мерим один раз на mousedown, иначе reflow на каждое движение
    const rect = rectRef.current ?? el.getBoundingClientRect();
    // скрытая или схлопнутая полоса дает 0 ширины: процент был бы NaN
    if (!(rect.width > 0)) return null;
    let percent = (clientX - rect.left) / rect.width;
    percent = Math.max(0, Math.min(1, percent));
    const pos = percent * d;
    return Number.isFinite(pos) ? pos : null;
  }, [trackRef]);

  const handleMouseDown = useCallback((e: React.MouseEvent<HTMLElement>) => {
    if (!durationRef.current) return;
    const el = trackRef.current;
    if (el) rectRef.current = el.getBoundingClientRect();
    const pos = posFromClientX(e.clientX);
    if (pos === null) return;

    draggingRef.current = true;
    setIsDragging(true);
    dragPosRef.current = pos;
    e.preventDefault();

    const onMove = (ev: MouseEvent) => {
      if (!draggingRef.current) return;
      const p = posFromClientX(ev.clientX);
      if (p !== null) dragPosRef.current = p;
    };

    const onUp = (ev: MouseEvent) => {
      cleanup();
      if (!draggingRef.current) return;
      draggingRef.current = false;

      const p = posFromClientX(ev.clientX);
      rectRef.current = null;
      setIsDragging(false);
      if (p !== null) {
        // setPosition сам отправит seek в движок, если трек уже готов,
        // или положит позицию в pendingSeek, пока трек грузится
        onSeek(p);
      }
    };

    // окно потеряло фокус посреди драга: mouseup мог не прийти, отменяем без seek
    const onBlur = () => {
      cleanup();
      draggingRef.current = false;
      rectRef.current = null;
      setIsDragging(false);
    };

    const cleanup = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onBlur);
      cleanupRef.current = null;
    };

    cleanupRef.current = cleanup;
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onBlur);
  }, [posFromClientX, onSeek]);

  return { isDragging, dragPosRef, handleMouseDown };
}
