import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from '@store/store';
import { artworkBackgroundUrl, coverCapPx } from '@lib/artwork';
import { rememberCoverPixels, sampleCoverPixels } from '@lib/coverPalette';
import { useCachedCover } from '@hooks/ui/useCachedCover';

export interface CoverLayer {
  url: string;
  // маленькая текстура для размытого фона: полноразмерный растр через фильтр гонять дорого
  texture: string | null;
}

export interface OutgoingCoverLayer {
  id: number;
  layer: CoverLayer;
  fadeMs: number;
}

interface CoverBackgroundState {
  current: CoverLayer | null;
  // выходящие слои живут, пока не закончится их собственная анимация
  outgoing: OutgoingCoverLayer[];
  // сколько длится смена: обычная смена 320 мс, при кроссфейде столько же, сколько фейд
  fadeMs: number;
}

interface CoverBackgroundResult extends CoverBackgroundState {
  retire: (id: number) => void;
}

// столько же, сколько длится анимация выхода старого слоя
export const COVER_FADE_MS = 320;

const EMPTY: CoverBackgroundState = {
  current: null,
  outgoing: [],
  fadeMs: COVER_FADE_MS,
};

// обложка печется в 128 px jpeg: размытому фону деталей не нужно, а растр дешевле
const TEXTURE_SIDE = 128;
const TEXTURE_CACHE_LIMIT = 24;
const textureCache = new Map<string, string>();

let bakeCanvas: HTMLCanvasElement | null = null;
let bakeCtx: CanvasRenderingContext2D | null = null;

function rememberTexture(url: string, texture: string): string {
  textureCache.delete(url);
  textureCache.set(url, texture);
  if (textureCache.size > TEXTURE_CACHE_LIMIT) {
    const oldest = textureCache.keys().next().value;
    if (oldest) textureCache.delete(oldest);
  }
  return texture;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function bakeCoverTextureLegacy(url: string, image: HTMLImageElement): string | null {
  try {
    if (!bakeCanvas) {
      bakeCanvas = document.createElement('canvas');
      bakeCanvas.width = TEXTURE_SIDE;
      bakeCanvas.height = TEXTURE_SIDE;
      bakeCtx = bakeCanvas.getContext('2d', { alpha: false });
    }
    if (!bakeCtx) return null;
    bakeCtx.imageSmoothingEnabled = true;
    bakeCtx.imageSmoothingQuality = 'medium';
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    const sx = (image.naturalWidth - side) / 2;
    const sy = (image.naturalHeight - side) / 2;
    bakeCtx.drawImage(
      image,
      sx,
      sy,
      side,
      side,
      -8,
      -8,
      TEXTURE_SIDE + 16,
      TEXTURE_SIDE + 16
    );
    return rememberTexture(url, bakeCanvas.toDataURL('image/jpeg', 0.78));
  } catch {
    // картинка без cors-заголовков пачкает canvas: остаемся на исходном url
    return null;
  }
}

// уменьшение и jpeg-кодирование уводим с главного потока через bitmap + OffscreenCanvas
async function bakeCoverTexture(url: string, image: HTMLImageElement): Promise<string | null> {
  if (typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function') {
    try {
      // обложка бывает не квадратной (ютюб): берем центральный квадрат, как cover,
      // иначе текстура растянется и фон перекосит
      const side = Math.min(image.naturalWidth, image.naturalHeight);
      const sx = (image.naturalWidth - side) / 2;
      const sy = (image.naturalHeight - side) / 2;
      const bitmap = await createImageBitmap(image, sx, sy, side, side, {
        resizeWidth: TEXTURE_SIDE + 16,
        resizeHeight: TEXTURE_SIDE + 16,
        resizeQuality: 'medium',
      });
      const canvas = new OffscreenCanvas(TEXTURE_SIDE, TEXTURE_SIDE);
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) {
        bitmap.close();
        return null;
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'medium';
      // подложка по краям: иначе размытие выедает рамку у текстуры
      ctx.drawImage(bitmap, -8, -8);
      bitmap.close();
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.78 });
      return rememberTexture(url, await blobToDataUrl(blob));
    } catch {
      // старые движки или закрытый cors: ниже пробуем обычный canvas
    }
  }
  return bakeCoverTextureLegacy(url, image);
}

// грузит обложку фоном и держит предыдущую для кроссфейда
export function useCoverBackground(
  raw: string | null,
  fadeMs = COVER_FADE_MS,
  bake = false
): CoverBackgroundResult {
  const [state, setState] = useState<CoverBackgroundState>(EMPTY);
  const quality = useStore((s) => s.perf.coverQuality);
  const preferred = artworkBackgroundUrl(raw, coverCapPx(quality));
  // rust уже умеет достать обложку через прокси и положить на диск:
  // локальная копия должна быть первым кандидатом и для фонового слоя
  const localCover = useCachedCover(preferred);
  // длительность снимаем в момент смены: она же уходит в css-анимацию слоев
  const fadeRef = useRef(fadeMs);
  fadeRef.current = fadeMs;
  // печем только когда фон реально размыт: при нуле размытия нужна целая картинка,
  // поэтому флаг читаем в момент загрузки и в зависимости эффекта не тащим
  const bakeRef = useRef(bake);
  bakeRef.current = bake;
  const seqRef = useRef(0);

  const retire = useCallback((id: number) => {
    setState((s) => {
      const outgoing = s.outgoing.filter((item) => item.id !== id);
      return outgoing.length === s.outgoing.length ? s : { ...s, outgoing };
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    let probe: HTMLImageElement | null = null;

    // фон размыт, деталей не видно: 480 хватает; локальная копия уже на диске
    const candidates = [localCover, preferred, raw].filter(
      (url, index, list): url is string => !!url && list.indexOf(url) === index
    );

    if (!candidates.length) {
      setState((s) => (s.current || s.outgoing.length ? EMPTY : s));
      return;
    }

    const load = (index: number) => {
      if (cancelled) return;
      if (index >= candidates.length) {
        setState(EMPTY);
        return;
      }

      const url = candidates[index];

      const applyLayer = (next: CoverLayer) => {
        const fade = fadeRef.current;
        seqRef.current += 1;
        const id = seqRef.current;
        setState((s) => {
          if (s.current?.url === next.url) return s;
          const outgoing = s.outgoing.filter((item) => item.layer.url !== next.url);
          if (s.current) outgoing.push({ id, layer: s.current, fadeMs: fade });
          return { current: next, outgoing, fadeMs: fade };
        });
      };

      // текстура уже испечена: картинку не грузим, браузер подтянет ее сам,
      // если пользователь потом уменьшит размытие ниже порога
      const readyTexture = textureCache.get(url) ?? null;
      if (readyTexture) {
        applyLayer({ url, texture: readyTexture });
        return;
      }

      const attempt = (cors: boolean) => {
        if (cancelled) return;
        const image = new Image();
        probe = image;
        image.decoding = 'async';
        if (cors) image.crossOrigin = 'anonymous';

        const fail = () => {
          if (cancelled) return;
          // адрес без cors-заголовков: пробуем тот же без cors, текстуру просто не печем
          if (cors) attempt(false);
          else load(index + 1);
        };

        const done = () => {
          if (cancelled) return;
          if (cors) {
            const pixels = sampleCoverPixels(image);
            if (pixels) rememberCoverPixels([url, raw], pixels);
            void bakeCoverTexture(url, image).then((texture) => {
              if (!cancelled) applyLayer({ url, texture });
            });
          } else {
            applyLayer({ url, texture: null });
          }
        };

        image.onload = done;
        image.onerror = fail;
        image.src = url;
      };

      attempt(bakeRef.current);
    };

    load(0);

    return () => {
      cancelled = true;
      if (probe) {
        probe.onload = null;
        probe.onerror = null;
      }
    };
  }, [raw, quality, localCover]);

  return { ...state, retire };
}
