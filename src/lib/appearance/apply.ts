import { invoke } from '@tauri-apps/api/core';
import type { ThemeColors } from '@/theme/themes';
import type { AppearanceSettings } from '@store/slices/appearance';
import { ensureFontFaces, resolveFontStack } from './fonts';
import { artworkUrl } from '@lib/artwork';
import { cachedCoverPixels, coverPixels } from '@lib/coverPalette';
import { deriveAccent, parseColor } from './color';

// применение оформления: цвета и размеры живут в css-переменных на html,
// компоненты читают их через tailwind, перерисовки компонентов не нужны

const FOCUS_COLORS: Record<string, string> = {
  accent: 'var(--accent-primary)',
  white: '#FFFFFF',
  amber: '#FBBF24',
};

export function applyThemeVars(colors: ThemeColors) {
  const root = document.documentElement;

  root.style.setProperty('--bg-primary', colors.background.primary);
  root.style.setProperty('--bg-secondary', colors.background.secondary);
  root.style.setProperty('--bg-tertiary', colors.background.tertiary);
  root.style.setProperty('--bg-card', colors.background.card);
  root.style.setProperty('--bg-elevated', colors.background.elevated);

  root.style.setProperty('--text-primary', colors.text.primary);
  root.style.setProperty('--text-secondary', colors.text.secondary);
  root.style.setProperty('--text-tertiary', colors.text.tertiary);
  root.style.setProperty('--text-inverse', colors.text.inverse);

  root.style.setProperty('--accent-primary', colors.accent.primary);
  root.style.setProperty('--accent-secondary', colors.accent.secondary);
  root.style.setProperty('--accent-hover', colors.accent.hover);
  root.style.setProperty('--accent-active', colors.accent.active);
  root.style.setProperty('--accent-muted', colors.accent.muted);

  root.style.setProperty('--border-subtle', colors.border.subtle);
  root.style.setProperty('--border-visible', colors.border.visible);

  root.style.setProperty('--glass-bg', colors.glass.background);
  root.style.setProperty('--glass-border', colors.glass.border);

  cacheThemeVars(colors);
}

const THEME_CACHE_KEY = 'aether-theme';

// копия цветов в localStorage нужна до первого кадра: стор гидрируется
// асинхронно и экран загрузки иначе рисуется дефолтной темой
function cacheThemeVars(colors: ThemeColors) {
  try {
    localStorage.setItem(
      THEME_CACHE_KEY,
      JSON.stringify({
        bg: colors.background.primary,
        text: colors.text.primary,
        accent: colors.accent.primary,
      })
    );
  } catch {}
}

export function applyCachedThemeVars() {
  try {
    const raw = localStorage.getItem(THEME_CACHE_KEY);
    if (!raw) return;
    const cached = JSON.parse(raw) as { bg?: string; text?: string; accent?: string };
    const root = document.documentElement;
    if (cached.bg) root.style.setProperty('--bg-primary', cached.bg);
    if (cached.text) root.style.setProperty('--text-primary', cached.text);
    if (cached.accent) root.style.setProperty('--accent-primary', cached.accent);
  } catch {}
}

export function applyAppearanceVars(appearance: AppearanceSettings) {
  const root = document.documentElement;
  const style = root.style;

  // форма
  style.setProperty('--ui-radius', `${appearance.shape.radius}px`);
  style.setProperty('--ui-density', String(appearance.shape.density));
  style.setProperty('--ui-icon-scale', String(appearance.shape.iconScale));
  style.setProperty('--ui-icon-stroke', String(appearance.shape.iconStroke));

  // типографика
  style.setProperty('--ui-font-base', `${appearance.type.baseSize}px`);
  style.setProperty('--ui-font-small', `${appearance.type.smallSize}px`);
  style.setProperty('--ui-font-heading', `${appearance.type.headingSize}px`);
  style.setProperty('--ui-tracking', `${appearance.type.tracking}px`);
  style.setProperty('--ui-weight', String(appearance.type.weight));
  style.setProperty('--ui-line-height', String(appearance.type.lineHeight));
  style.setProperty('--ui-numeric', appearance.type.tabular ? 'tabular-nums' : 'normal');
  ensureFontFaces();
  style.setProperty('--ui-font', resolveFontStack(appearance.type.fontId));

  // доступность и фокус
  style.setProperty('--ui-focus-width', `${appearance.access.focusWidth}px`);
  style.setProperty('--ui-focus-color', FOCUS_COLORS[appearance.access.focusColor] ?? FOCUS_COLORS.accent);

  // скроллбары и анимации
  style.setProperty('--ui-scrollbar-width', `${appearance.player.scrollbarWidth}px`);
  style.setProperty('--ui-anim', String(appearance.motion.speed || 0));

  root.classList.toggle('ui-calm', appearance.access.calm);
  root.classList.toggle('ui-scrollbar-always', appearance.player.scrollbar === 'always');
  root.classList.toggle('ui-scrollbar-hidden', appearance.player.scrollbar === 'hidden');
  root.classList.toggle('ui-no-motion', appearance.motion.speed === 0);
  root.classList.toggle('ui-caps-headings', appearance.type.headingsCaps);
  root.classList.toggle('ui-no-press', !appearance.motion.micro.press);
  root.classList.toggle('ui-no-hover', !appearance.motion.micro.hover);
  root.classList.toggle('ui-glow', appearance.motion.micro.glow && appearance.background.mode !== 'none');
  // чистая тема без фона: сплошные цвета, без размытий, свечений и градиентов
  root.classList.toggle('ui-clean', appearance.background.mode === 'none');
  root.classList.toggle(
    'ui-focus-custom',
    appearance.access.focusWidth !== 2 || appearance.access.focusColor !== 'accent'
  );
  root.classList.toggle('ui-density-compact', appearance.shape.density === 'compact');
  root.classList.toggle('ui-density-wide', appearance.shape.density === 'wide');
}

// акцент из обложки: пиксели читает rust и отдаёт картинку data-адресом,
// иначе canvas не отдаёт их с чужого домена и акцент молчит
const accentCache = new Map<string, string | null>();

function accentFromPixels(data: Uint8ClampedArray): string | null {
  try {
    // берём доминирующий оттенок, а не средний цвет: среднее по пёстрой
    // обложке уходит в серый и акцент перестаёт меняться
    const bins = Array.from({ length: 24 }, () => ({ r: 0, g: 0, b: 0, weight: 0 }));
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let count = 0;

    for (let index = 0; index < data.length; index += 4) {
      const alpha = data[index + 3];
      if (alpha < 128) continue;
      const r = data[index];
      const g = data[index + 1];
      const b = data[index + 2];
      const luma = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
      // слишком тёмные и слишком светлые пиксели не задают характер обложки
      if (luma < 0.12 || luma > 0.94) continue;
      sumR += r;
      sumG += g;
      sumB += b;
      count += 1;

      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const delta = max - min;
      // серое не задаёт оттенок
      if (delta < 18) continue;
      let hue: number;
      if (max === r) hue = ((g - b) / delta + 6) % 6;
      else if (max === g) hue = (b - r) / delta + 2;
      else hue = (r - g) / delta + 4;

      const bin = bins[Math.floor(hue * 4) % 24];
      bin.r += r * delta;
      bin.g += g * delta;
      bin.b += b * delta;
      bin.weight += delta;
    }

    if (!count) return null;

    const top = bins.reduce((best, bin) => (bin.weight > best.weight ? bin : best), bins[0]);
    const red = top.weight > 0 ? top.r / top.weight : sumR / count;
    const green = top.weight > 0 ? top.g / top.weight : sumG / count;
    const blue = top.weight > 0 ? top.b / top.weight : sumB / count;

    const parsed = parseColor(
      `rgb(${Math.round(red)}, ${Math.round(green)}, ${Math.round(blue)})`
    );
    if (!parsed) return null;
    return deriveAccent(`hsl(${parsed.h} ${Math.max(28, parsed.s)}% ${Math.min(66, Math.max(42, parsed.l))}%)`).primary;
  } catch {
    return null;
  }
}

async function extractCoverAccentLegacy(raw: string): Promise<string | null> {
  if (!raw) return null;
  const cached = accentCache.get(raw);
  if (cached) return cached;

  // картинку тянет rust: canvas не отдаёт пиксели чужого домена, а клиент
  // приложения уже знает про прокси и dns. без команды остаётся прямая загрузка
  let source = raw;
  try {
    const small = artworkUrl(raw, 240) ?? raw;
    source = await invoke<string>('fetch_cover_data', { url: small });
  } catch {
    source = raw;
  }

  const result = await new Promise<string | null>((resolve) => {
    const image = new Image();
    image.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        const size = 24;
        canvas.width = size;
        canvas.height = size;
        const context = canvas.getContext('2d');
        if (!context) return resolve(null);
        context.drawImage(image, 0, 0, size, size);
        const data = context.getImageData(0, 0, size, size).data;

        // берём доминирующий оттенок, а не средний цвет: среднее по пёстрой
        // обложке уходит в серый и акцент перестаёт меняться
        const bins = Array.from({ length: 24 }, () => ({ r: 0, g: 0, b: 0, weight: 0 }));
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let count = 0;

        for (let index = 0; index < data.length; index += 4) {
          const alpha = data[index + 3];
          if (alpha < 128) continue;
          const r = data[index];
          const g = data[index + 1];
          const b = data[index + 2];
          const luma = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
          // слишком тёмные и слишком светлые пиксели не задают характер обложки
          if (luma < 0.12 || luma > 0.94) continue;
          sumR += r;
          sumG += g;
          sumB += b;
          count += 1;

          const max = Math.max(r, g, b);
          const min = Math.min(r, g, b);
          const delta = max - min;
          // серое не задаёт оттенок
          if (delta < 18) continue;
          let hue: number;
          if (max === r) hue = ((g - b) / delta + 6) % 6;
          else if (max === g) hue = (b - r) / delta + 2;
          else hue = (r - g) / delta + 4;

          const bin = bins[Math.floor(hue * 4) % 24];
          bin.r += r * delta;
          bin.g += g * delta;
          bin.b += b * delta;
          bin.weight += delta;
        }

        if (!count) return resolve(null);

        const top = bins.reduce((best, bin) => (bin.weight > best.weight ? bin : best), bins[0]);
        const red = top.weight > 0 ? top.r / top.weight : sumR / count;
        const green = top.weight > 0 ? top.g / top.weight : sumG / count;
        const blue = top.weight > 0 ? top.b / top.weight : sumB / count;

        const parsed = parseColor(
          `rgb(${Math.round(red)}, ${Math.round(green)}, ${Math.round(blue)})`
        );
        if (!parsed) return resolve(null);
        resolve(deriveAccent(`hsl(${parsed.h} ${Math.max(28, parsed.s)}% ${Math.min(66, Math.max(42, parsed.l))}%)`).primary);
      } catch {
        resolve(null);
      }
    };
    image.onerror = () => resolve(null);
    image.src = source;
  });

  // отказ не запоминаем: прокси могли включить позже, и обложка станет доступна
  if (result) accentCache.set(raw, result);
  return result;
}

export async function extractCoverAccent(raw: string): Promise<string | null> {
  if (!raw) return null;
  const cached = accentCache.get(raw);
  if (cached) return cached;

  // сначала используем уже декодированные пиксели фона или палитры
  let pixels = cachedCoverPixels(raw);
  if (pixels === undefined) pixels = await coverPixels(raw).catch(() => null);
  const result = pixels ? accentFromPixels(pixels) : null;
  if (result) {
    accentCache.set(raw, result);
    return result;
  }
  return extractCoverAccentLegacy(raw);
}
