import { useEffect, useRef, useState } from 'react';

interface Params {
  containerRef: React.RefObject<HTMLElement | null>;
  centerRef: React.RefObject<HTMLElement | null>;
}

export interface RightSlots {
  speedCompact: boolean;
  plus: boolean;
  cache: boolean;
  heart: boolean;
}

interface Result {
  volumeWidth: number;
  volumeMode: 'full' | 'icon';
  right: RightSlots;
}

const MIN_VOLUME_WIDTH = 40;
const ICON_MODE_THRESHOLD = 100;
const MAX_VOLUME_WIDTH = 400;
const GAP = 16;
// кнопка справа: h-8 w-8 (32)
const ICON_BUTTON_WIDTH = 32;
// плашка скорости: px-2 (8) + иконка 18 + gap 4 + бейдж до пяти символов
const SPEED_WIDTH = 64;
// та же плашка без бейджа, только иконка
const SPEED_COMPACT_WIDTH = 34;
const RIGHT_GAP = 8;

const ALL_RIGHT: RightSlots = { speedCompact: false, plus: true, cache: true, heart: true };

// gauge всегда в приоритете: при тесноте теряет бейдж, но не уступает плюсу
// остальной порядок справа: плюс, кэш, сердечко
function pickRight(available: number): RightSlots {
  const slots: RightSlots = { speedCompact: false, plus: false, cache: false, heart: false };
  const compact = available < SPEED_WIDTH;
  slots.speedCompact = compact;
  let used = compact ? SPEED_COMPACT_WIDTH : SPEED_WIDTH;

  const add = (key: 'plus' | 'cache' | 'heart', width: number): void => {
    const need = used + RIGHT_GAP + width;
    if (need > available) return;
    used = need;
    slots[key] = true;
  };

  add('plus', ICON_BUTTON_WIDTH);
  add('cache', ICON_BUTTON_WIDTH);
  add('heart', ICON_BUTTON_WIDTH);
  return slots;
}

function sameResult(a: Result, b: Result): boolean {
  return (
    a.volumeWidth === b.volumeWidth &&
    a.volumeMode === b.volumeMode &&
    a.right.speedCompact === b.right.speedCompact &&
    a.right.plus === b.right.plus &&
    a.right.cache === b.right.cache &&
    a.right.heart === b.right.heart
  );
}

export function usePlayerControlsLayout({ containerRef, centerRef }: Params): Result {
  const [result, setResult] = useState<Result>({
    volumeWidth: MAX_VOLUME_WIDTH,
    volumeMode: 'full',
    right: ALL_RIGHT,
  });
  // последний результат в ref: во время анимации сайдбара колонка едет целиком,
  // абсолютные края меняются каждый кадр, а разницы те же и ререндер не нужен
  const resultRef = useRef(result);

  useEffect(() => {
    let raf: number | null = null;

    const measure = () => {
      raf = null;
      const container = containerRef.current;
      const center = centerRef.current;
      if (!container || !center) return;
      const box = container.getBoundingClientRect();
      if (box.width === 0) return;
      const middle = center.getBoundingClientRect();

      const volumeWidth = Math.round(
        Math.max(
          MIN_VOLUME_WIDTH,
          Math.min(MAX_VOLUME_WIDTH, middle.left - box.left - GAP)
        )
      );
      const volumeMode: 'full' | 'icon' = volumeWidth < ICON_MODE_THRESHOLD ? 'icon' : 'full';
      // справа считаем от правого края группы управления, иначе она уезжает под кнопки
      const right = pickRight(box.right - middle.right - GAP);

      const next = { volumeWidth, volumeMode, right };
      if (sameResult(resultRef.current, next)) return;
      resultRef.current = next;
      setResult(next);
    };

    const schedule = () => {
      if (raf !== null) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };

    schedule();

    const observer = new ResizeObserver(schedule);
    if (containerRef.current) observer.observe(containerRef.current);
    if (centerRef.current) observer.observe(centerRef.current);

    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);

    return () => {
      if (raf !== null) cancelAnimationFrame(raf);
      observer.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
    };
  }, [containerRef, centerRef]);

  return result;
}
