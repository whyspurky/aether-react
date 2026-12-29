import type { ThemeColors } from '@/theme/themes';

// цветовые утилиты оформления: тема приходит строками, а светлую версию,
// акцент и контраст надо считать на лету, без библиотек

export interface HslColor {
  h: number;
  s: number;
  l: number;
  a: number;
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

export function parseColor(input: string): HslColor | null {
  const value = input.trim().toLowerCase();
  if (!value) return null;

  if (value.startsWith('#')) {
    let hex = value.slice(1);
    if (hex.length === 3) {
      hex = hex
        .split('')
        .map((char) => char + char)
        .join('');
    }
    if (hex.length !== 6) return null;
    const r = parseInt(hex.slice(0, 2), 16) / 255;
    const g = parseInt(hex.slice(2, 4), 16) / 255;
    const b = parseInt(hex.slice(4, 6), 16) / 255;
    if ([r, g, b].some((channel) => Number.isNaN(channel))) return null;
    return rgbToHsl(r, g, b, 1);
  }

  const rgba = value.match(/^rgba?\(([^)]+)\)$/);
  if (rgba) {
    const parts = rgba[1].split(',').map((part) => part.trim());
    if (parts.length < 3) return null;
    const r = Number(parts[0]) / 255;
    const g = Number(parts[1]) / 255;
    const b = Number(parts[2]) / 255;
    const a = parts[3] === undefined ? 1 : Number(parts[3]);
    if ([r, g, b, a].some((channel) => Number.isNaN(channel))) return null;
    return rgbToHsl(r, g, b, a);
  }

  const hsla = value.match(/^hsla?\(([^)]+)\)$/);
  if (hsla) {
    // toCss пишет современный синтаксис через пробел и слэш, а не через запятую:
    // без этого свои же цвета не читались обратно и акцент всегда падал в запасной
    const [main, alpha] = hsla[1].split('/');
    const parts = main
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean);
    if (parts.length < 3) return null;
    const h = Number(parts[0]);
    const s = parseFloat(parts[1]);
    const l = parseFloat(parts[2]);
    const a =
      alpha !== undefined
        ? parseFloat(alpha)
        : parts[3] !== undefined
          ? parseFloat(parts[3])
          : 1;
    if ([h, s, l, a].some((channel) => Number.isNaN(channel))) return null;
    return { h, s, l, a };
  }

  return null;
}

function rgbToHsl(r: number, g: number, b: number, a: number): HslColor {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0;

  if (delta !== 0) {
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
  }

  const l = (max + min) / 2;
  const s = delta === 0 ? 0 : delta / (1 - Math.abs(2 * l - 1));

  return {
    h: Math.round(((h * 60) + 360) % 360),
    s: Math.round(s * 100),
    l: Math.round(l * 100),
    a,
  };
}

export function toCss(color: HslColor): string {
  const { h, s, l, a } = color;
  if (a >= 1) return `hsl(${h} ${clamp(s, 0, 100)}% ${clamp(l, 0, 100)}%)`;
  return `hsl(${h} ${clamp(s, 0, 100)}% ${clamp(l, 0, 100)}% / ${Math.round(a * 1000) / 1000})`;
}

export function toHex(color: HslColor): string {
  const h = clamp(color.h, 0, 360) / 360;
  const s = clamp(color.s, 0, 100) / 100;
  const l = clamp(color.l, 0, 100) / 100;
  const hue = (p: number, q: number, t: number) => {
    let value = t;
    if (value < 0) value += 1;
    if (value > 1) value -= 1;
    if (value < 1 / 6) return p + (q - p) * 6 * value;
    if (value < 1 / 2) return q;
    if (value < 2 / 3) return p + (q - p) * (2 / 3 - value) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channels = [hue(p, q, h + 1 / 3), hue(p, q, h), hue(p, q, h - 1 / 3)];
  return `#${channels
    .map((channel) =>
      Math.round(clamp(channel, 0, 1) * 255)
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`;
}

export function withLightness(color: string, l: number): string {
  const parsed = parseColor(color);
  if (!parsed) return color;
  return toCss({ ...parsed, l: clamp(l, 0, 100) });
}

export function withAlpha(color: string, a: number): string {
  const parsed = parseColor(color);
  if (!parsed) return color;
  return toCss({ ...parsed, a: clamp(a, 0, 1) });
}

// акцент из одного цвета: остальные состояния выводим сдвигом светлоты
export function deriveAccent(base: string): ThemeColors['accent'] {
  const parsed = parseColor(base) ?? { h: 220, s: 40, l: 60, a: 1 };
  const primary = clamp(parsed.l, 30, 78);
  return {
    primary: toCss({ ...parsed, l: primary, a: 1 }),
    secondary: toCss({ ...parsed, l: clamp(primary + 14, 0, 92), a: 1 }),
    hover: toCss({ ...parsed, l: clamp(primary + 7, 0, 88), a: 1 }),
    active: toCss({ ...parsed, l: clamp(primary - 12, 12, 70), a: 1 }),
    muted: toCss({ ...parsed, l: primary, a: 0.14 }),
  };
}

// светлая версия любой темы: фон в верх шкалы, текст в низ, акцент темнее
export function lightThemeColors(colors: ThemeColors): ThemeColors {
  const base = parseColor(colors.background.primary) ?? { h: 220, s: 8, l: 10, a: 1 };
  const accent = parseColor(colors.accent.primary) ?? { h: 220, s: 30, l: 55, a: 1 };
  const hue = base.h;
  const sat = clamp(base.s, 4, 40);
  const accentLightness = clamp(accent.l, 26, 44);

  return {
    background: {
      primary: toCss({ h: hue, s: sat * 0.35, l: 97, a: 1 }),
      secondary: toCss({ h: hue, s: sat * 0.45, l: 94, a: 1 }),
      tertiary: toCss({ h: hue, s: sat * 0.55, l: 89, a: 1 }),
      card: toCss({ h: hue, s: sat * 0.3, l: 99, a: 1 }),
      elevated: toCss({ h: hue, s: sat * 0.5, l: 86, a: 1 }),
    },
    text: {
      primary: toCss({ h: hue, s: 16, l: 12, a: 1 }),
      secondary: toCss({ h: hue, s: 10, l: 34, a: 1 }),
      tertiary: toCss({ h: hue, s: 8, l: 48, a: 1 }),
      inverse: toCss({ h: hue, s: 12, l: 98, a: 1 }),
    },
    accent: {
      primary: toCss({ ...accent, l: accentLightness, a: 1 }),
      secondary: toCss({ ...accent, l: clamp(accentLightness - 8, 0, 100), a: 1 }),
      hover: toCss({ ...accent, l: clamp(accentLightness - 4, 0, 100), a: 1 }),
      active: toCss({ ...accent, l: clamp(accentLightness - 14, 0, 100), a: 1 }),
      muted: toCss({ ...accent, l: accentLightness, a: 0.16 }),
    },
    border: {
      subtle: 'rgba(0,0,0,0.08)',
      visible: 'rgba(0,0,0,0.16)',
    },
    glass: {
      background: 'rgba(255,255,255,0.55)',
      border: 'rgba(0,0,0,0.06)',
    },
  };
}

// насыщенность и контраст считаем по каждому токену, а не фильтром на корне:
// фильтр задел бы обложки и картинки
export function toneColors(
  colors: ThemeColors,
  saturationPct: number,
  contrastPct: number
): ThemeColors {
  const map = (value: string): string => {
    const parsed = parseColor(value);
    if (!parsed) return value;
    const s = clamp(parsed.s * (saturationPct / 100), 0, 100);
    const l = clamp(50 + (parsed.l - 50) * (contrastPct / 100), 0, 100);
    return toCss({ ...parsed, s, l });
  };

  return {
    background: {
      primary: map(colors.background.primary),
      secondary: map(colors.background.secondary),
      tertiary: map(colors.background.tertiary),
      card: map(colors.background.card),
      elevated: map(colors.background.elevated),
    },
    text: {
      primary: map(colors.text.primary),
      secondary: map(colors.text.secondary),
      tertiary: map(colors.text.tertiary),
      inverse: map(colors.text.inverse),
    },
    accent: {
      primary: map(colors.accent.primary),
      secondary: map(colors.accent.secondary),
      hover: map(colors.accent.hover),
      active: map(colors.accent.active),
      muted: map(colors.accent.muted),
    },
    border: {
      subtle: map(colors.border.subtle),
      visible: map(colors.border.visible),
    },
    glass: {
      background: map(colors.glass.background),
      border: map(colors.glass.border),
    },
  };
}

export function borderAlphaColors(colors: ThemeColors, alpha: number): ThemeColors {
  return {
    ...colors,
    border: {
      subtle: withAlpha(colors.border.subtle, alpha),
      visible: withAlpha(colors.border.visible, Math.min(1, alpha * 1.7)),
    },
    glass: {
      background: colors.glass.background,
      border: withAlpha(colors.glass.border, Math.min(1, alpha * 1.2)),
    },
  };
}

// запасной акцент, когда обложку не прочитать: стабильный оттенок от id трека
export function accentFromSeed(seed: string): string {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) % 360;
  }
  return toCss({ h: hash, s: 45, l: 62, a: 1 });
}
