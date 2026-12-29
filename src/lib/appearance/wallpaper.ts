import { api } from '@lib/api';

// фон растянут на весь экран и размыт: картинка крупнее экрана это лишние
// десятки мегабайт в памяти. режем до физического размера экрана при импорте
function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('картинка не открылась'));
    image.src = src;
  });
}

// возвращает путь готового файла: либо исходный, если он уже не больше экрана
export async function fitWallpaperToScreen(path: string): Promise<string> {
  const dpr = window.devicePixelRatio || 1;
  const limit = Math.round(
    Math.max(window.screen.width, window.screen.height) * dpr
  );
  if (!limit) return path;

  // base64 на входе это разовый пик на время импорта, зато дальше файл маленький
  const dataUrl = await api.readWallpaperData(path);
  const image = await loadImage(dataUrl);
  const longest = Math.max(image.naturalWidth, image.naturalHeight);
  if (!longest || longest <= limit) return path;

  const scale = limit / longest;
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return path;
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, 0, 0, width, height);

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/webp', 0.92)
  );
  if (!blob) return path;

  const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
  return await api.saveWallpaperBytes(bytes, 'webp');
}
