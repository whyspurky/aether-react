import type { SliceCreator } from './root';
export const COVER_AMOUNT_MIN = 0;
export const COVER_AMOUNT_MAX = 120;
export const COVER_OPACITY_MAX = 0.5;
export const COVER_AMOUNT_DEFAULT = 60;
export const COVER_OPACITY_DEFAULT = 0.25;
export const PRESET_NAME_MAX = 24;

// масштаб интерфейса: нативный зум webview, раскладка пересчитывается сама
export const UI_SCALE_MIN = 0.8;
export const UI_SCALE_MAX = 1.4;
export const UI_SCALE_STEP = 0.05;
export const UI_SCALE_DEFAULT = 1;

export const clampUiScale = (scale: number): number => {
  if (!Number.isFinite(scale)) return UI_SCALE_DEFAULT;
  return Math.max(UI_SCALE_MIN, Math.min(UI_SCALE_MAX, scale));
};

export type PlaylistSort = 'added' | 'title' | 'artist' | 'duration' | 'duplicates';

// настройки запоминают раздел и прокрутку: пользователь возвращается туда же
export type SettingsTabId =
  | 'account'
  | 'data'
  | 'audio'
  | 'appearance'
  | 'performance'
  | 'proxy'
  | 'binds'
  | 'integrations'
  | 'about';
export type AudioSectionId = 'playback' | 'eq' | 'cache';
export type AppearanceSectionId =
  | 'theme'
  | 'background'
  | 'type'
  | 'shape'
  | 'layout'
  | 'player'
  | 'mini'
  | 'motion'
  | 'presets'
  | 'access';

export interface CoverBackgroundSettings {
  enabled: boolean;
  amount: number;
  opacity: number;
}

export type PotatoTrigger = 'blur' | 'minimized';

export interface PotatoSettings {
  enabled: boolean;
  trigger: PotatoTrigger;
}

export const POTATO_DEFAULTS: PotatoSettings = { enabled: false, trigger: 'blur' };

export interface DiscordSettings {
  enabled: boolean;
  showPaused: boolean;
  showButton: boolean;
}

export const DISCORD_DEFAULTS: DiscordSettings = {
  enabled: false,
  showPaused: false,
  showButton: true,
};

export const normalizeDiscord = (value: unknown): DiscordSettings => {
  const raw = (value ?? {}) as Partial<DiscordSettings>;
  return {
    enabled: Boolean(raw.enabled),
    showPaused: Boolean(raw.showPaused),
    showButton: raw.showButton !== false,
  };
};

export const clampCoverAmount = (amount: number): number => {
  if (!Number.isFinite(amount)) return COVER_AMOUNT_DEFAULT;
  return Math.max(COVER_AMOUNT_MIN, Math.min(COVER_AMOUNT_MAX, amount));
};

export const clampCoverOpacity = (opacity: number): number => {
  if (!Number.isFinite(opacity)) return COVER_OPACITY_DEFAULT;
  return Math.max(0, Math.min(COVER_OPACITY_MAX, opacity));
};

// единая нормализация для стора, миграций и пресетов
export const normalizeCoverBackground = (
  value?: Partial<CoverBackgroundSettings> | null
): CoverBackgroundSettings => ({
  enabled: value?.enabled !== false,
  amount: clampCoverAmount(value?.amount ?? COVER_AMOUNT_DEFAULT),
  opacity: clampCoverOpacity(value?.opacity ?? COVER_OPACITY_DEFAULT),
});

export interface CustomPreset {
  id: string;
  name: string;
  themeId: string;
  coverBackground: CoverBackgroundSettings;
  createdAt: number;
}

export const POSITION_TICK_OPTIONS = [100, 250];
export const PERSIST_SECS_OPTIONS = [1, 5];

export type CoverQuality = 't500x500' | 't300x300' | 't200x200';

// true значит эффект включён, тумблер в настройках читается буквально
export interface PerfFlags {
  // отрисовка
  motionTransitions: boolean;
  panelsBlur: boolean;
  noise: boolean;
  // данные
  coverQuality: CoverQuality;
  prefetchQueue: boolean;
  nextTrackPrep: boolean;
  // звук
  spectrum: boolean;
  positionTickMs: number;
  // хранение
  persistSecs: number;
}

export type PerfPresetId = 'all' | 'balanced' | 'max';

// дефолт это сбалансированный: бекенд уже экономит, оформление полное
export const PERF_DEFAULTS: PerfFlags = {
  motionTransitions: true,
  panelsBlur: true,
  noise: true,
  coverQuality: 't500x500',
  prefetchQueue: false,
  nextTrackPrep: false,
  spectrum: false,
  positionTickMs: 250,
  persistSecs: 5,
};

export const PERF_PRESETS: Record<
  PerfPresetId,
  { label: string; hint: string; values: PerfFlags; coverEnabled: boolean }
> = {
  balanced: {
    label: 'сбалансированный',
    hint: 'бекенд экономит, оформление полное',
    values: { ...PERF_DEFAULTS },
    coverEnabled: true,
  },
  all: {
    label: 'всё включено',
    hint: 'оформление и фоновые процессы без экономии',
    values: {
      motionTransitions: true,
      panelsBlur: true,
      noise: true,
      coverQuality: 't500x500',
      prefetchQueue: true,
      nextTrackPrep: true,
      spectrum: true,
      positionTickMs: 100,
      persistSecs: 1,
    },
    coverEnabled: true,
  },
  max: {
    label: 'максимум экономии',
    hint: 'бекенд и оформление: без размытия, шума и переходов, обложки t200',
    values: {
      ...PERF_DEFAULTS,
      motionTransitions: false,
      panelsBlur: false,
      noise: false,
      coverQuality: 't200x200',
    },
    coverEnabled: false,
  },
};

export type PerfResource = 'gpu' | 'cpu' | 'ram';

export const PERF_RESOURCES: { id: PerfResource; title: string; hint: string; icon: string }[] = [
  { id: 'gpu', title: 'gpu', hint: 'кадры, размытие и слои', icon: 'gpu' },
  { id: 'cpu', title: 'cpu', hint: 'события, таймеры и запись', icon: 'cpu' },
  { id: 'ram', title: 'ram', hint: 'обложки, очередь и предзагрузка', icon: 'memory-stick' },
];

export type PerfRowId = keyof PerfFlags | 'coverBackground';

export interface PerfImpact {
  resource: PerfResource;
  // примерная экономия в процентах от своего ресурса, это оценка, а не замер
  saving: (perf: PerfFlags, coverEnabled: boolean) => number;
}

export const PERF_IMPACTS: Record<PerfRowId, PerfImpact> = {
  panelsBlur: { resource: 'gpu', saving: (p) => (p.panelsBlur ? 0 : 35) },
  noise: { resource: 'gpu', saving: (p) => (p.noise ? 0 : 12) },
  motionTransitions: { resource: 'gpu', saving: (p) => (p.motionTransitions ? 0 : 8) },
  coverBackground: { resource: 'gpu', saving: (_, cover) => (cover ? 0 : 20) },
  positionTickMs: { resource: 'cpu', saving: (p) => (p.positionTickMs >= 250 ? 8 : 0) },
  spectrum: { resource: 'cpu', saving: (p) => (p.spectrum ? 0 : 12) },
  persistSecs: { resource: 'cpu', saving: (p) => (p.persistSecs >= 5 ? 8 : 0) },
  coverQuality: {
    resource: 'ram',
    saving: (p) => (p.coverQuality === 't200x200' ? 50 : p.coverQuality === 't300x300' ? 25 : 0),
  },
  prefetchQueue: { resource: 'ram', saving: (p) => (p.prefetchQueue ? 0 : 15) },
  nextTrackPrep: { resource: 'ram', saving: (p) => (p.nextTrackPrep ? 0 : 10) },
};

export const perfSavings = (
  perf: PerfFlags,
  coverEnabled: boolean
): Record<PerfResource, number> => {
  const totals: Record<PerfResource, number> = { gpu: 0, cpu: 0, ram: 0 };
  for (const impact of Object.values(PERF_IMPACTS)) {
    totals[impact.resource] += impact.saving(perf, coverEnabled);
  }
  return totals;
};

export interface UiSlice {
  themeId: string;
  uiScale: number;
  playlistSorts: Record<string, PlaylistSort>;
  coverBackground: CoverBackgroundSettings;
  potato: PotatoSettings;
  discord: DiscordSettings;
  perf: PerfFlags;
  customPresets: CustomPreset[];
  hideBindsWarning: boolean;
  settingsTab: SettingsTabId;
  settingsAudioSection: AudioSectionId;
  settingsAppearanceSection: AppearanceSectionId;
  settingsScroll: number;

  setSettingsTab: (tab: SettingsTabId) => void;
  setSettingsAudioSection: (section: AudioSectionId) => void;
  setSettingsAppearanceSection: (section: AppearanceSectionId) => void;
  setSettingsScroll: (scroll: number) => void;

  setThemeId: (id: string) => void;
  setUiScale: (scale: number) => void;
  setPlaylistSort: (playlistId: string, sort: PlaylistSort) => void;
  setCoverEnabled: (enabled: boolean) => void;
  setCoverAmount: (amount: number) => void;
  setCoverOpacity: (opacity: number) => void;
  setPotatoEnabled: (enabled: boolean) => void;
  setPotatoTrigger: (trigger: PotatoTrigger) => void;
  setDiscord: (patch: Partial<DiscordSettings>) => void;
  setPerfFlag: <K extends keyof PerfFlags>(key: K, value: PerfFlags[K]) => void;
  applyPerfPreset: (id: PerfPresetId) => void;

  saveCustomPreset: (name: string) => void;
  applyCustomPreset: (id: string) => void;
  deleteCustomPreset: (id: string) => void;
  renameCustomPreset: (id: string, name: string) => void;
  setHideBindsWarning: (hide: boolean) => void;
}

export const createUiSlice: SliceCreator<UiSlice> = (set, get) => ({
  themeId: 'neutral',
  uiScale: UI_SCALE_DEFAULT,
  playlistSorts: {},
  coverBackground: {
    enabled: true,
    amount: COVER_AMOUNT_DEFAULT,
    opacity: COVER_OPACITY_DEFAULT,
  },
  perf: { ...PERF_DEFAULTS },
  potato: { ...POTATO_DEFAULTS },
  discord: { ...DISCORD_DEFAULTS },
  customPresets: [],
  hideBindsWarning: false,
  settingsTab: 'account',
  settingsAudioSection: 'playback',
  settingsAppearanceSection: 'theme',
  settingsScroll: 0,

  setSettingsTab: (tab: SettingsTabId) => set({ settingsTab: tab }),
  setSettingsAudioSection: (section: AudioSectionId) => set({ settingsAudioSection: section }),
  setSettingsAppearanceSection: (section: AppearanceSectionId) =>
    set({ settingsAppearanceSection: section }),
  setSettingsScroll: (scroll: number) => set({ settingsScroll: scroll }),

  setThemeId: (id: string) => set({ themeId: id }),
  setUiScale: (scale: number) => set({ uiScale: clampUiScale(scale) }),
  setPlaylistSort: (playlistId: string, sort: PlaylistSort) =>
    set((s) => ({ playlistSorts: { ...s.playlistSorts, [playlistId]: sort } })),
  setPotatoEnabled: (enabled: boolean) =>
    set((s) => ({ potato: { ...s.potato, enabled } })),
  setPotatoTrigger: (trigger: PotatoTrigger) =>
    set((s) => ({ potato: { ...s.potato, trigger } })),
  setDiscord: (patch: Partial<DiscordSettings>) =>
    set((s) => ({ discord: { ...s.discord, ...patch } })),
  setPerfFlag: <K extends keyof PerfFlags>(key: K, value: PerfFlags[K]) =>
    set((s) => ({ perf: { ...s.perf, [key]: value } })),
  applyPerfPreset: (id: PerfPresetId) =>
    set((s) => ({
      perf: { ...PERF_PRESETS[id].values },
      coverBackground: { ...s.coverBackground, enabled: PERF_PRESETS[id].coverEnabled },
    })),

  setCoverEnabled: (enabled: boolean) =>
    set((s) => ({ coverBackground: { ...s.coverBackground, enabled } })),
  setCoverAmount: (amount: number) =>
    set((s) => ({
      coverBackground: { ...s.coverBackground, amount: clampCoverAmount(amount) },
    })),
  setCoverOpacity: (opacity: number) =>
    set((s) => ({
      coverBackground: { ...s.coverBackground, opacity: clampCoverOpacity(opacity) },
    })),

  saveCustomPreset: (name: string) => {
    const s = get();
    const preset: CustomPreset = {
      id: `preset-${Date.now()}`,
      name: name.slice(0, PRESET_NAME_MAX),
      themeId: s.themeId,
      coverBackground: { ...s.coverBackground },
      createdAt: Date.now(),
    };
    set({ customPresets: [preset, ...s.customPresets] });
  },

  applyCustomPreset: (id: string) => {
    const s = get();
    const p = s.customPresets.find((x: CustomPreset) => x.id === id);
    if (!p) return;
    set({
      themeId: p.themeId,
      coverBackground: normalizeCoverBackground(p.coverBackground),
    });
  },

  deleteCustomPreset: (id: string) => {
    const s = get();
    set({ customPresets: s.customPresets.filter((x: CustomPreset) => x.id !== id) });
  },

  renameCustomPreset: (id: string, name: string) => {
    const s = get();
    set({
      customPresets: s.customPresets.map((p: CustomPreset) =>
        p.id === id ? { ...p, name: name.slice(0, PRESET_NAME_MAX) } : p
      ),
    });
  },

  setHideBindsWarning: (hide: boolean) => set({ hideBindsWarning: hide }),
});