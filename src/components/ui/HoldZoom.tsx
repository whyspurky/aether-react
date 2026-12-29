import { useCallback, useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { Artwork } from './Artwork';

const HOLD_MS = 250;
const MOVE_TOLERANCE_PX = 8;

// зажал обложку: через 250 мс по центру появляется крупное превью, отпустил - закрылось.
// короткий клик проходит как раньше, после удержания клик гасим, иначе он открыл бы плеер
export function useHoldZoom(src?: string | null) {
  const [open, setOpen] = useState(false);
  const timerRef = useRef<number | null>(null);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const heldRef = useRef(false);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startRef.current = null;
  }, []);

  const close = useCallback(() => {
    clearTimer();
    setOpen(false);
  }, [clearTimer]);

  useEffect(() => {
    window.addEventListener('pointerup', close);
    window.addEventListener('pointercancel', close);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('pointerup', close);
      window.removeEventListener('pointercancel', close);
      window.removeEventListener('blur', close);
      clearTimer();
    };
  }, [close, clearTimer]);

  useEffect(() => {
    close();
  }, [src, close]);

  const bind = {
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0 || !src) return;
      clearTimer();
      heldRef.current = false;
      startRef.current = { x: event.clientX, y: event.clientY };
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        heldRef.current = true;
        setOpen(true);
      }, HOLD_MS);
    },
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
      if (timerRef.current === null || !startRef.current) return;
      const dx = event.clientX - startRef.current.x;
      const dy = event.clientY - startRef.current.y;
      // сдвинул курсор, значит это не удержание, а перетаскивание или обычное движение
      if (Math.hypot(dx, dy) > MOVE_TOLERANCE_PX) clearTimer();
    },
    onClickCapture: (event: ReactMouseEvent<HTMLElement>) => {
      if (!heldRef.current) return;
      heldRef.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };

  const preview =
    open && src
      ? createPortal(
          <div
            aria-hidden
            className="pointer-events-none fixed inset-0 z-[95] flex items-center justify-center bg-black/55 backdrop-blur-sm animate-content-fade-in"
          >
            <div className="h-[min(320px,70vw)] w-[min(320px,70vw)] overflow-hidden rounded-2xl bg-bg-secondary shadow-2xl ring-1 ring-white/[0.12]">
              <Artwork
                src={src}
                px={500}
                priority
                className="h-full w-full object-cover"
                iconSize={56}
              />
            </div>
          </div>,
          document.body
        )
      : null;

  return { bind, preview };
}
