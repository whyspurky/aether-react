import type { SliceCreator } from './root';
import type { ThemeColors } from '@/theme/themes';
import { themes } from '@/theme/themes';
import { accentFromSeed } from '@/lib/appearance/color';

// оформление: один срез на все настройки вида, чтобы пресеты и сброс
// работали со снимком целиком, а не с набором разрозненных полей

export type AppearanceNav = 'left' | 'top';
export type AppearanceDensity = 'compact' | 'normal' | 'wide';
export type BackgroundMode = 'cover' | 'image' | 'none';
export type BackgroundBlurType = 'soft' | 'glass' | 'fog';
export type AccentMode = 'theme' | 'custom' | 'cover';
export type CoverCrop = 'fill' | 'fit' | 'center';
export type VisualizerStyle = 'bars' | 'wave' | 'ring';
export type TrackAnim = 'slide' | 'fade' | 'none';
export type CoverShape = 'square' | 'rounded' | 'circle' | 'frame';
export type ScrollbarMode = 'auto' | 'always' | 'hidden';
export type SeparatorStyle = 'lines' | 'zebra' | 'none';
export type PageTransition = 'fade' | 'slide' | 'none';
export type PlayerVariant = 'full' | 'mini' | 'progress';
export type PlayerProgressPos = 'bottom' | 'inline';
export type SidebarMode = 'normal' | 'push';
// скрытый заголовок: кнопки окна выкушены в угол рабочей области,
// обычный: тонкая полоса над рабочей областью со своей рамкой
export type TitleBarMode = 'hidden' | 'normal';
export type FocusColor = 'accent' | 'white' | 'amber';
// id встроенных семейств, файлов из src/assets/fonts и своего шрифта
export type FontId = string;

export const APPEARANCE_LIMITS = {
  accentSaturation: [0, 160],
  accentContrast: [80, 140],
  dim: [0, 90],
  vignette: [0, 100],
  blur: [0, 120],
  baseSize: [11, 18],
  smallSize: [9, 14],
  headingSize: [13, 24],
  tracking: [-1, 2],
  weight: [300, 700],
  lineHeight: [1.2, 2],
  radius: [0, 24],
  borderAlpha: [0, 0.24],
  iconScale: [0.9, 1.25],
  iconStroke: [1, 3],
  trackAnimSpeed: [100, 600],
  rowHeight: [40, 80],
  scrollbarWidth: [3, 14],
  motionSpeed: [0, 2],
  focusWidth: [1, 4],
} as const;

export const DENSITY_VALUES: Record<AppearanceDensity, { row: number; gap: number; pad: number }> = {
  compact: { row: 40, gap: 2, pad: 10 },
  normal: { row: 52, gap: 4, pad: 14 },
  wide: { row: 64, gap: 8, pad: 18 },
};

// стеки встроенных семейств и своего шрифта; файлы из src/assets/fonts
// подставляются через resolveFontStack, здесь их нет
export const FONT_STACKS: Record<string, string> = {
  system: 'system-ui, -apple-system, "Segoe UI", sans-serif',
  segoe: '"Segoe UI", system-ui, sans-serif',
  georgia: 'Georgia, "Times New Roman", serif',
  custom: '"AetherCustom", system-ui, sans-serif',
};

export interface CustomTheme {
  id: string;
  name: string;
  colors: ThemeColors;
  createdAt: number;
}

export interface AppearanceThemeSettings {
  accentMode: AccentMode;
  accentHex: string;
  accentSaturation: number;
  accentContrast: number;
  light: boolean;
  customThemes: CustomTheme[];
}

export interface AppearanceBackgroundSettings {
  mode: BackgroundMode;
  imagePath: string;
  imageUrl: string;
  crop: CoverCrop;
  dim: number;
  vignette: number;
  blur: number;
  blurType: BackgroundBlurType;
  // одно значение на все элементы интерфейса: сайдбар, заголовок, рабочая область, плеер
  elementBlur: number;
}

export interface AppearanceTypeSettings {
  fontId: FontId;
  customFontPath: string;
  customFontName: string;
  baseSize: number;
  smallSize: number;
  headingSize: number;
  tracking: number;
  weight: number;
  tabular: boolean;
  headingsCaps: boolean;
  lineHeight: number;
}

export interface AppearanceShapeSettings {
  radius: number;
  density: AppearanceDensity;
  borderAlpha: number;
  iconScale: number;
  iconStroke: number;
  separator: SeparatorStyle;
}

export interface AppearanceLayoutSettings {
  nav: AppearanceNav;
  // обычный рельс, плавающий поверх контента или выдвигающийся с поджатием области
  sidebarMode: SidebarMode;
  // обложки верхних плейлистов в рельсе
  sidebarPlaylists: boolean;
  titleBar: TitleBarMode;
  controlsAutoHide: boolean;
  // крестик прячет окно в трей, музыка при этом играет
  trayOnClose: boolean;
  // при сворачивании главного окна показывать мини-плеер поверх остальных, как в liner
  miniOnMinimize: boolean;
  hiddenPages: string[];
  playerButtons: string[];
}

export interface AppearancePlayerSettings {
  visualizer: VisualizerStyle;
  visualizerSensitivity: number;
  trackAnim: TrackAnim;
  trackAnimSpeed: number;
  coverShape: CoverShape;
  rowFields: { album: boolean; year: boolean; like: boolean; duration: boolean; source: boolean };
  rowHeight: number;
  scrollbar: ScrollbarMode;
  scrollbarWidth: number;
}

// мини плеер: основа и позиционирование как у riff,
// из настроек остались только прогресс и его подписи
export interface AppearanceMiniSettings {
  progress: PlayerProgressPos;
  progressTimes: boolean;
}

export interface AppearanceMotionSettings {
  speed: number;
  pageTransition: PageTransition;
  micro: { press: boolean; hover: boolean; glow: boolean };
  onTop: boolean;
  rememberSize: boolean;
  rememberPosition: boolean;
}

export interface AppearanceAccessSettings {
  highContrast: boolean;
  focusWidth: number;
  focusColor: FocusColor;
  calm: boolean;
}

export interface AppearanceRouletteSettings {
  onLaunch: boolean;
  theme: boolean;
  accent: boolean;
  background: boolean;
}

export interface AppearanceSettings {
  theme: AppearanceThemeSettings;
  background: AppearanceBackgroundSettings;
  type: AppearanceTypeSettings;
  shape: AppearanceShapeSettings;
  layout: AppearanceLayoutSettings;
  player: AppearancePlayerSettings;
  mini: AppearanceMiniSettings;
  motion: AppearanceMotionSettings;
  access: AppearanceAccessSettings;
  roulette: AppearanceRouletteSettings;
}

export interface AppearancePreset {
  id: string;
  name: string;
  createdAt: number;
  themeId: string;
  appearance: AppearanceSettings;
}

export const APPEARANCE_DEFAULTS: AppearanceSettings = {
  theme: {
    accentMode: 'theme',
    accentHex: '#60A5FA',
    accentSaturation: 100,
    accentContrast: 100,
    light: false,
    customThemes: [],
  },
  background: {
    mode: 'cover',
    imagePath: '',
    imageUrl: '',
    crop: 'fill',
    dim: 35,
    vignette: 0,
    blur: 60,
    blurType: 'soft',
    elementBlur: 24,
  },
  type: {
    fontId: 'system',
    customFontPath: '',
    customFontName: '',
    baseSize: 14,
    smallSize: 12,
    headingSize: 16,
    tracking: 0,
    weight: 400,
    tabular: true,
    headingsCaps: false,
    lineHeight: 1.5,
  },
  shape: {
    radius: 16,
    density: 'normal',
    borderAlpha: 0.08,
    iconScale: 1,
    iconStroke: 2,
    separator: 'none',
  },
  layout: {
    nav: 'left',
    sidebarMode: 'normal',
    sidebarPlaylists: true,
    titleBar: 'hidden',
    controlsAutoHide: false,
    trayOnClose: false,
    miniOnMinimize: true,
    hiddenPages: [],
    playerButtons: ['cover', 'like', 'shuffle', 'repeat', 'volume', 'queue'],
  },
  player: {
    visualizer: 'bars',
    visualizerSensitivity: 60,
    trackAnim: 'slide',
    trackAnimSpeed: 250,
    coverShape: 'rounded',
    rowFields: { album: true, year: false, like: true, duration: true, source: true },
    rowHeight: 52,
    scrollbar: 'auto',
    scrollbarWidth: 3,
  },
  mini: {
    progress: 'inline',
    progressTimes: true,
  },
  motion: {
    speed: 1,
    pageTransition: 'fade',
    micro: { press: true, hover: true, glow: false },
    onTop: false,
    rememberSize: true,
    rememberPosition: true,
  },
  access: {
    highContrast: false,
    focusWidth: 2,
    focusColor: 'accent',
    calm: false,
  },
  roulette: {
    onLaunch: false,
    theme: true,
    accent: true,
    background: false,
  },
};

const clamp = (value: number, min: number, max: number, fallback: number): number => {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
};

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? (value as T) : fallback;

const bool = (value: unknown, fallback: boolean): boolean =>
  typeof value === 'boolean' ? value : fallback;

const hex = (value: unknown, fallback: string): string =>
  typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;

// нормализация одна на стор, миграции и пресеты: битые поля не роняют приложение
export function normalizeAppearance(value?: Partial<AppearanceSettings> | null): AppearanceSettings {
  const raw = (value ?? {}) as Partial<AppearanceSettings>;
  const theme = { ...APPEARANCE_DEFAULTS.theme, ...(raw.theme ?? {}) };
  const background = { ...APPEARANCE_DEFAULTS.background, ...(raw.background ?? {}) };
  const type = { ...APPEARANCE_DEFAULTS.type, ...(raw.type ?? {}) };
  const shape = { ...APPEARANCE_DEFAULTS.shape, ...(raw.shape ?? {}) };
  const layout = { ...APPEARANCE_DEFAULTS.layout, ...(raw.layout ?? {}) };
  // сырой layout нужен миграциям: спред выше уже подставил дефолты
  const savedLayout = (raw.layout ?? {}) as { sidebarMode?: unknown; sidebarAutoHide?: unknown };
  // старое размытие по частям: берем силу панели, полностью выключенное оставляем нулем
  const savedBackground = (raw.background ?? {}) as {
    elementBlur?: unknown;
    partBlur?: { panel?: unknown };
    parts?: { sidebar?: unknown; panel?: unknown; player?: unknown };
  };
  const legacyBlur = Number(savedBackground.partBlur?.panel);
  const legacyBlurOff =
    !!savedBackground.parts &&
    savedBackground.parts.sidebar === false &&
    savedBackground.parts.panel === false &&
    savedBackground.parts.player === false;
  const elementBlurSource =
    savedBackground.elementBlur !== undefined
      ? Number(savedBackground.elementBlur)
      : legacyBlurOff
        ? 0
        : legacyBlur;
  const player = { ...APPEARANCE_DEFAULTS.player, ...(raw.player ?? {}) };
  const mini = { ...APPEARANCE_DEFAULTS.mini, ...(raw.mini ?? {}) };
  const motion = { ...APPEARANCE_DEFAULTS.motion, ...(raw.motion ?? {}) };
  const access = { ...APPEARANCE_DEFAULTS.access, ...(raw.access ?? {}) };
  const roulette = { ...APPEARANCE_DEFAULTS.roulette, ...(raw.roulette ?? {}) };

  return {
    theme: {
      accentMode: oneOf(theme.accentMode, ['theme', 'custom', 'cover'], 'theme'),
      accentHex: hex(theme.accentHex, APPEARANCE_DEFAULTS.theme.accentHex),
      accentSaturation: clamp(theme.accentSaturation, 0, 160, 100),
      accentContrast: clamp(theme.accentContrast, 80, 140, 100),
      light: bool(theme.light, false),
      customThemes: Array.isArray(theme.customThemes)
        ? theme.customThemes.filter((item) => item && item.id && item.colors)
        : [],
    },
    background: {
      mode: oneOf(background.mode, ['cover', 'image', 'none'], 'cover'),
      imagePath: typeof background.imagePath === 'string' ? background.imagePath : '',
      imageUrl: typeof background.imageUrl === 'string' ? background.imageUrl : '',
      crop: oneOf(background.crop, ['fill', 'fit', 'center'], 'fill'),
      dim: clamp(background.dim, 0, 90, 35),
      vignette: clamp(background.vignette, 0, 100, 0),
      blur: clamp(background.blur, 0, 120, 60),
      blurType: oneOf(background.blurType, ['soft', 'glass', 'fog'], 'soft'),
      elementBlur: clamp(elementBlurSource, 0, 48, 24),
    },
    type: {
      // id шрифта не ограничиваем списком: семейства приходят из src/assets/fonts
      fontId: typeof type.fontId === 'string' && type.fontId ? type.fontId : 'system',
      customFontPath: typeof type.customFontPath === 'string' ? type.customFontPath : '',
      customFontName: typeof type.customFontName === 'string' ? type.customFontName : '',
      baseSize: clamp(type.baseSize, 11, 18, 14),
      smallSize: clamp(type.smallSize, 9, 14, 12),
      headingSize: clamp(type.headingSize, 13, 24, 16),
      tracking: clamp(type.tracking, -1, 2, 0),
      weight: clamp(type.weight, 300, 700, 400),
      tabular: bool(type.tabular, true),
      headingsCaps: bool(type.headingsCaps, false),
      lineHeight: clamp(type.lineHeight, 1.2, 2, 1.5),
    },
    shape: {
      radius: clamp(shape.radius, 0, 24, 16),
      density: oneOf(shape.density, ['compact', 'normal', 'wide'], 'normal'),
      borderAlpha: clamp(shape.borderAlpha, 0, 0.24, 0.08),
      iconScale: clamp(shape.iconScale, 0.9, 1.25, 1),
      iconStroke: clamp(shape.iconStroke, 1, 3, 2),
      separator: oneOf(shape.separator, ['lines', 'zebra', 'none'], 'none'),
    },
    layout: {
      nav: oneOf(layout.nav, ['left', 'top'], 'left'),
      // плавающий режим убран: старые настройки переводим в выдвигающийся,
      // чтобы у тех, кто им пользовался, поведение автоскрытия не пропало
      sidebarMode: oneOf(
        savedLayout.sidebarMode,
        ['normal', 'push'],
        String(savedLayout.sidebarMode) === 'floating' || savedLayout.sidebarAutoHide === true
          ? 'push'
          : 'normal'
      ),
      sidebarPlaylists: bool(layout.sidebarPlaylists, true),
      titleBar: oneOf(layout.titleBar, ['hidden', 'normal'], 'hidden'),
      controlsAutoHide: bool(layout.controlsAutoHide, false),
      trayOnClose: bool(layout.trayOnClose, false),
      miniOnMinimize: bool(layout.miniOnMinimize, true),
      hiddenPages: Array.isArray(layout.hiddenPages)
        ? layout.hiddenPages.filter((page) => typeof page === 'string')
        : [],
      playerButtons: Array.isArray(layout.playerButtons)
        ? layout.playerButtons.filter((button) => typeof button === 'string')
        : [...APPEARANCE_DEFAULTS.layout.playerButtons],
    },
    player: {
      visualizer: oneOf(player.visualizer, ['bars', 'wave', 'ring'], 'bars'),
      visualizerSensitivity: clamp(player.visualizerSensitivity, 0, 100, 60),
      trackAnim: oneOf(player.trackAnim, ['slide', 'fade', 'none'], 'slide'),
      trackAnimSpeed: clamp(player.trackAnimSpeed, 100, 600, 250),
      coverShape: oneOf(player.coverShape, ['square', 'rounded', 'circle', 'frame'], 'rounded'),
      rowFields: {
        album: bool(player.rowFields?.album, true),
        year: bool(player.rowFields?.year, false),
        like: bool(player.rowFields?.like, true),
        duration: bool(player.rowFields?.duration, true),
        source: bool(player.rowFields?.source, true),
      },
      rowHeight: clamp(player.rowHeight, 40, 80, 52),
      scrollbar: oneOf(player.scrollbar, ['auto', 'always', 'hidden'], 'auto'),
      scrollbarWidth: clamp(player.scrollbarWidth, 4, 14, 8),
    },
    mini: {
      progress: oneOf(mini.progress, ['bottom', 'inline'], 'inline'),
      progressTimes: bool(mini.progressTimes, true),
    },
    motion: {
      speed: clamp(motion.speed, 0, 2, 1),
      pageTransition: oneOf(motion.pageTransition, ['fade', 'slide', 'none'], 'fade'),
      micro: {
        press: bool(motion.micro?.press, true),
        hover: bool(motion.micro?.hover, true),
        glow: bool(motion.micro?.glow, false),
      },
      onTop: bool(motion.onTop, false),
      rememberSize: bool(motion.rememberSize, true),
      rememberPosition: bool(motion.rememberPosition, true),
    },
    access: {
      highContrast: bool(access.highContrast, false),
      focusWidth: clamp(access.focusWidth, 1, 4, 2),
      focusColor: oneOf(access.focusColor, ['accent', 'white', 'amber'], 'accent'),
      calm: bool(access.calm, false),
    },
    roulette: {
      onLaunch: bool(roulette.onLaunch, false),
      theme: bool(roulette.theme, true),
      accent: bool(roulette.accent, true),
      background: bool(roulette.background, false),
    },
  };
}

export const BUILTIN_THEME_IDS = Object.keys(themes);

export interface AppearanceSlice {
  appearance: AppearanceSettings;
  appearancePresets: AppearancePreset[];
  appearanceUndo: AppearanceSettings | null;

  setAppearance: (patch: Partial<AppearanceSettings>) => void;
  updateAppearance: <K extends keyof AppearanceSettings>(
    section: K,
    patch: Partial<AppearanceSettings[K]>
  ) => void;
  undoAppearance: () => void;
  resetAppearanceSection: (section: keyof AppearanceSettings) => void;
  resetAppearance: () => void;

  saveAppearancePreset: (name: string) => void;
  applyAppearancePreset: (id: string) => void;
  deleteAppearancePreset: (id: string) => void;
  renameAppearancePreset: (id: string, name: string) => void;

  addCustomTheme: (name: string, colors: ThemeColors) => string;
  updateCustomTheme: (id: string, patch: Partial<CustomTheme>) => void;
  deleteCustomTheme: (id: string) => void;
  applyAppearanceSnapshot: (appearance: AppearanceSettings, themeId?: string) => void;
  selectTheme: (id: string) => void;

  spinAppearance: () => void;
}

export const createAppearanceSlice: SliceCreator<AppearanceSlice> = (set, get) => ({
  appearance: normalizeAppearance(null),
  appearancePresets: [],
  appearanceUndo: null,

  setAppearance: (patch) =>
    set((s) => ({
      appearanceUndo: s.appearance,
      appearance: normalizeAppearance({ ...s.appearance, ...patch }),
    })),

  updateAppearance: (section, patch) =>
    set((s) => ({
      appearanceUndo: s.appearance,
      appearance: normalizeAppearance({
        ...s.appearance,
        [section]: { ...s.appearance[section], ...patch },
      }),
    })),

  undoAppearance: () =>
    set((s) => {
      if (!s.appearanceUndo) return {};
      const current = s.appearance;
      return { appearance: s.appearanceUndo, appearanceUndo: current };
    }),

  // свои темы это данные, а не настройка: сброс раздела темы их не трогает
  resetAppearanceSection: (section) =>
    set((s) => {
      const fallback = normalizeAppearance({
        ...s.appearance,
        [section]: APPEARANCE_DEFAULTS[section],
      });
      return {
        appearanceUndo: s.appearance,
        appearance:
          section === 'theme'
            ? {
                ...fallback,
                theme: { ...fallback.theme, customThemes: s.appearance.theme.customThemes },
              }
            : fallback,
      };
    }),

  // свои темы при общем сбросе остаются: это данные, а не настройка
  resetAppearance: () =>
    set((s) => ({
      appearanceUndo: s.appearance,
      appearance: {
        ...normalizeAppearance(null),
        theme: { ...normalizeAppearance(null).theme, customThemes: s.appearance.theme.customThemes },
      },
    })),

  saveAppearancePreset: (name) => {
    const s = get();
    const preset: AppearancePreset = {
      id: `apreset-${Date.now()}`,
      name: name.slice(0, 24),
      createdAt: Date.now(),
      themeId: s.themeId,
      // снимок копией: правки оформления после сохранения не должны менять пресет
      appearance: normalizeAppearance(s.appearance),
    };
    set({ appearancePresets: [preset, ...s.appearancePresets] });
  },

  applyAppearancePreset: (id) => {
    const s = get();
    const preset = s.appearancePresets.find((item) => item.id === id);
    if (!preset) return;
    const restored = normalizeAppearance(preset.appearance);
    const own = s.appearance.theme.customThemes;
    set({
      themeId: preset.themeId,
      appearanceUndo: s.appearance,
      appearance: {
        ...restored,
        // свои темы это данные: пресет не стирает те, что созданы после него
        theme: {
          ...restored.theme,
          customThemes: [
            ...own,
            ...restored.theme.customThemes.filter(
              (item) => !own.some((mine) => mine.id === item.id)
            ),
          ],
        },
      },
    });
  },

  deleteAppearancePreset: (id) =>
    set((s) => ({ appearancePresets: s.appearancePresets.filter((item) => item.id !== id) })),

  renameAppearancePreset: (id, name) =>
    set((s) => ({
      appearancePresets: s.appearancePresets.map((item) =>
        item.id === id ? { ...item, name: name.slice(0, 24) } : item
      ),
    })),

  addCustomTheme: (name, colors) => {
    const id = `theme-${Date.now()}`;
    set((s) => ({
      appearanceUndo: s.appearance,
      appearance: {
        ...s.appearance,
        theme: {
          ...s.appearance.theme,
          customThemes: [
            { id, name: name.slice(0, 24), colors, createdAt: Date.now() },
            ...s.appearance.theme.customThemes,
          ],
        },
      },
    }));
    return id;
  },

  updateCustomTheme: (id, patch) =>
    set((s) => ({
      appearanceUndo: s.appearance,
      appearance: {
        ...s.appearance,
        theme: {
          ...s.appearance.theme,
          customThemes: s.appearance.theme.customThemes.map((item) =>
            item.id === id ? { ...item, ...patch } : item
          ),
        },
      },
    })),

  deleteCustomTheme: (id) =>
    set((s) => ({
      appearanceUndo: s.appearance,
      appearance: {
        ...s.appearance,
        theme: {
          ...s.appearance.theme,
          customThemes: s.appearance.theme.customThemes.filter((item) => item.id !== id),
        },
      },
    })),

  applyAppearanceSnapshot: (snapshot, themeId) =>
    set((s) => ({
      ...(themeId ? { themeId } : {}),
      appearanceUndo: s.appearance,
      appearance: normalizeAppearance(snapshot),
    })),

  // выбор темы это полный сброс акцента: тема должна примениться целиком,
  // а не смешаться с цветом, который остался от прошлой темы
  selectTheme: (id) =>
    set((s) => ({
      themeId: id,
      appearanceUndo: s.appearance,
      appearance: {
        ...s.appearance,
        theme: {
          ...s.appearance.theme,
          accentMode: 'theme',
          accentHex: APPEARANCE_DEFAULTS.theme.accentHex,
          accentSaturation: 100,
          accentContrast: 100,
        },
      },
    })),

  spinAppearance: () => {
    const s = get();
    const roulette = s.appearance.roulette;
    const themeIds = BUILTIN_THEME_IDS;
    const nextTheme = { ...s.appearance.theme };
    const nextBackground = { ...s.appearance.background };

    if (roulette.theme && themeIds.length) {
      const id = themeIds[Math.floor(Math.random() * themeIds.length)];
      set({ themeId: id });
      nextTheme.accentMode = 'theme';
    }
    if (roulette.accent) {
      nextTheme.accentMode = 'custom';
      nextTheme.accentHex = accentFromSeed(String(Math.random()));
    }
    if (roulette.background) {
      const modes: BackgroundMode[] = ['cover', 'image', 'none'];
      nextBackground.mode = modes[Math.floor(Math.random() * modes.length)];
    }

    set({
      appearanceUndo: s.appearance,
      appearance: { ...s.appearance, theme: nextTheme, background: nextBackground },
    });
  },
});
