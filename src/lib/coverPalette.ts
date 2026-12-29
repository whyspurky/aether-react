// палитра обложки: два цвета, из которых собирается подсветка фона.
// считается один раз на url, canvas держим крошечным, чтобы не тратить кадр

export interface CoverPalette {
  primary: string;
  secondary: string;
}

const SIZE = 24;
const PIXELS_CACHE_LIMIT = 64;
const cache = new Map<string, CoverPalette | null>();
const inflight = new Map<string, Promise<CoverPalette | null>>();
const pixelsCache = new Map<string, Uint8ClampedArray | null>();
const pixelsInflight = new Map<string, Promise<Uint8ClampedArray | null>>();

interface Bucket {
  weight: number;
  r: number;
  g: number;
  b: number;
}

const toHex = (value: number): string => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0');

// цвет должен читаться на темном фоне: низкая яркость поднимается,
// почти серый не считается цветом обложки
const usable = (r: number, g: number, b: number): boolean => {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return max - min > 18 && max > 32;
};

// одни и те же 24x24 пикселя нужны палитре, акценту и не требуют повторного декодирования
export function sampleCoverPixels(source: CanvasImageSource): Uint8ClampedArray | null {
  const canvas = document.createElement('canvas');
  canvas.width = SIZE;
  canvas.height = SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.drawImage(source, 0, 0, SIZE, SIZE);
    return ctx.getImageData(0, 0, SIZE, SIZE).data;
  } catch {
    // canvas запачкался из-за cors: пиксели не отдаем
    return null;
  }
}

export function cachedCoverPixels(url: string): Uint8ClampedArray | null | undefined {
  return pixelsCache.get(url);
}

export function rememberCoverPixels(
  urls: Array<string | null | undefined>,
  pixels: Uint8ClampedArray | null
): void {
  if (!pixels) return;
  for (const url of urls) {
    if (!url) continue;
    pixelsCache.delete(url);
    pixelsCache.set(url, pixels);
    if (pixelsCache.size > PIXELS_CACHE_LIMIT) {
      const oldest = pixelsCache.keys().next().value;
      if (oldest) pixelsCache.delete(oldest);
    }
  }
}

const isAssetUrl = (url: string): boolean => url.includes('asset.localhost');

async function sampleBitmap(bitmap: ImageBitmap): Promise<Uint8ClampedArray | null> {
  const pixels = sampleCoverPixels(bitmap);
  bitmap.close();
  return pixels;
}

// локальная копия живет в asset protocol: img с crossOrigin пачкает canvas,
// поэтому байты берем через fetch и декодируем сразу уменьшенным bitmap
async function loadAssetPixels(url: string): Promise<Uint8ClampedArray | null> {
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const blob = await response.blob();
    const bitmap = await createImageBitmap(blob, {
      resizeWidth: SIZE,
      resizeHeight: SIZE,
      resizeQuality: 'medium',
    });
    return await sampleBitmap(bitmap);
  } catch {
    return null;
  }
}

function loadRemotePixels(url: string): Promise<Uint8ClampedArray | null> {
  return new Promise((resolve) => {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.decoding = 'async';
    image.onload = () => {
      if (typeof createImageBitmap === 'function') {
        void createImageBitmap(image, {
          resizeWidth: SIZE,
          resizeHeight: SIZE,
          resizeQuality: 'medium',
        })
          .then((bitmap) => sampleBitmap(bitmap))
          .catch(() => sampleCoverPixels(image))
          .then(resolve);
        return;
      }
      resolve(sampleCoverPixels(image));
    };
    image.onerror = () => resolve(null);
    image.src = url;
  });
}

export function coverPixels(url: string | null | undefined): Promise<Uint8ClampedArray | null> {
  if (!url) return Promise.resolve(null);
  const asset = isAssetUrl(url);
  if (!asset && !url.startsWith('http')) return Promise.resolve(null);
  if (pixelsCache.has(url)) return Promise.resolve(pixelsCache.get(url) ?? null);
  const running = pixelsInflight.get(url);
  if (running) return running;

  const task = (asset ? loadAssetPixels(url) : loadRemotePixels(url)).then((pixels) => {
    pixelsInflight.delete(url);
    rememberCoverPixels([url], pixels);
    return pixels;
  });

  pixelsInflight.set(url, task);
  return task;
}

function paletteFromPixels(data: Uint8ClampedArray): CoverPalette | null {
  try {
    const buckets = new Map<number, Bucket>();
    for (let i = 0; i < data.length; i += 4) {
      const alpha = data[i + 3];
      if (alpha < 128) continue;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (!usable(r, g, b)) continue;
      // квантование по 32: похожие оттенки складываются в один бакет
      const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
      const bucket = buckets.get(key) ?? { weight: 0, r: 0, g: 0, b: 0 };
      bucket.weight += 1;
      bucket.r += r;
      bucket.g += g;
      bucket.b += b;
      buckets.set(key, bucket);
    }
    const ranked = [...buckets.values()]
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 2)
      .map((bucket) => {
        const weight = Math.max(1, bucket.weight);
        return { r: bucket.r / weight, g: bucket.g / weight, b: bucket.b / weight };
      });
    if (!ranked.length) return null;
    const [first, second] = ranked;
    return {
      primary: `#${toHex(first.r)}${toHex(first.g)}${toHex(first.b)}`,
      secondary: `#${toHex(second?.r ?? first.r)}${toHex(second?.g ?? first.g)}${toHex(second?.b ?? first.b)}`,
    };
  } catch {
    return null;
  }
}

export function coverPalette(url: string | null | undefined): Promise<CoverPalette | null> {
  if (!url) return Promise.resolve(null);
  if (cache.has(url)) return Promise.resolve(cache.get(url) ?? null);
  const running = inflight.get(url);
  if (running) return running;

  const task = coverPixels(url).then((pixels) => {
    const palette = pixels ? paletteFromPixels(pixels) : null;
    cache.set(url, palette);
    inflight.delete(url);
    if (cache.size > 64) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
    return palette;
  });

  inflight.set(url, task);
  return task;
}
