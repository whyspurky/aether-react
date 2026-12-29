import type { SliceCreator } from './root';
import { api } from '@lib/api';
import { altTrackOfOriginal, speedRatioFor } from '@lib/altUpload';
import { originalOfAlt } from '@lib/cacheAlias';
import type {
  AudioQuality,
  BulkCacheStatus,
  CacheSizes,
  TrackCacheEntry,
  TrackSource,
} from '../types';

// значения progress, которые пришли из partial-манифестов, а не от живой загрузки
const partialSeeded = new Map<number, number>();

export interface OfflineState {
  cacheEnabled: boolean;
  quality: AudioQuality;
  autoSave: boolean;
  cacheLimitMb: number;
  // сколько дней хранить временный кэш, 0 значит без ограничения по сроку
  cacheMaxAgeDays: number;
  // подменять недоступный трек другой загрузкой того же трека
  playAltUploads: boolean;
  // искать копию и на другой платформе: последний шанс, матчинг там слабее
  altUploadsCrossSource: boolean;
  entries: Record<number, TrackCacheEntry>;
  progress: Record<number, number>;
  bulk: BulkCacheStatus | null;
  sizes: CacheSizes;
}

export interface OfflineSlice {
  offline: OfflineState;
  setCacheEnabled: (enabled: boolean) => void;
  setAudioQuality: (quality: AudioQuality) => void;
  setAutoSave: (enabled: boolean) => void;
  setCacheLimit: (limitMb: number) => void;
  setCacheMaxAgeDays: (days: number) => void;
  setPlayAltUploads: (enabled: boolean) => void;
  setAltUploadsCrossSource: (enabled: boolean) => void;
  setCacheEntry: (entry: TrackCacheEntry) => void;
  removeCacheEntry: (trackId: number) => void;
  setCacheProgress: (trackId: number, progress: number) => void;
  clearCacheProgress: () => void;
  setBulkStatus: (status: BulkCacheStatus | null) => void;
  setCacheSizes: (sizes: CacheSizes) => void;
  refreshCache: () => Promise<void>;
  refreshCacheSizes: () => Promise<void>;
}

const initialOffline: OfflineState = {
  cacheEnabled: true,
  quality: 'best',
  autoSave: false,
  cacheLimitMb: 2048,
  cacheMaxAgeDays: 7,
  playAltUploads: true,
  altUploadsCrossSource: true,
  entries: {},
  progress: {},
  bulk: null,
  sizes: { temp: 0, offline: 0 },
};

export const createOfflineSlice: SliceCreator<OfflineSlice> = (set, get) => ({
  offline: { ...initialOffline },

  setCacheEnabled: (cacheEnabled: boolean) =>
    set((s) => ({
      offline: {
        ...s.offline,
        cacheEnabled,
        autoSave: cacheEnabled ? s.offline.autoSave : false,
      },
    })),

  setAudioQuality: (quality: AudioQuality) => {
    if (get().offline.quality === quality) return;
    // прогрев старого качества больше не нужен: новая цель придёт со следующим play
    api.prefetchCancelPending().catch(() => {});
    set((s) => ({ offline: { ...s.offline, quality } }));
  },

  setAutoSave: (autoSave: boolean) =>
    set((s) => ({
      offline: {
        ...s.offline,
        autoSave: s.offline.cacheEnabled ? autoSave : false,
      },
    })),

  setCacheLimit: (cacheLimitMb: number) =>
    set((s) => ({ offline: { ...s.offline, cacheLimitMb } })),

  setCacheMaxAgeDays: (cacheMaxAgeDays: number) =>
    set((s) => ({
      offline: { ...s.offline, cacheMaxAgeDays: Math.min(365, Math.max(0, cacheMaxAgeDays)) },
    })),

  setPlayAltUploads: (playAltUploads: boolean) =>
    set((s) => ({ offline: { ...s.offline, playAltUploads } })),

  setAltUploadsCrossSource: (altUploadsCrossSource: boolean) =>
    set((s) => ({ offline: { ...s.offline, altUploadsCrossSource } })),

  setCacheEntry: (entry: TrackCacheEntry) =>
    set((s) => {
      if (!entry.offline && !s.offline.cacheEnabled) return {};
      // файл копии показываем под оригиналом: пользователь не должен видеть подмену
      const original = originalOfAlt(entry.trackId);
      const target = original ?? entry.trackId;
      const copy = original !== undefined ? altTrackOfOriginal(original) : null;
      const stored =
        original !== undefined
          ? {
              ...entry,
              trackId: original,
              altTrackId: entry.trackId,
              // слоу и спид ап копию догоняем транспортом и после перезапуска
              altSpeedRatio: speedRatioFor(entry.trackId) ?? entry.altSpeedRatio,
              // копия с чужой платформы: источник и внешний id нужны для перекачки
              altSource:
                copy?.id === entry.trackId
                  ? (copy.source ?? 'soundcloud')
                  : (entry.altSource ?? (entry.source as TrackSource)),
              altExternalId: copy?.id === entry.trackId ? copy.external_id : entry.altExternalId,
            }
          : entry;
      const entries = { ...s.offline.entries };
      // под оригиналом файл копии: отдельную запись копии убираем
      if (original !== undefined) delete entries[entry.trackId];
      entries[target] = stored;
      const progress = { ...s.offline.progress };
      delete progress[target];
      return {
        offline: {
          ...s.offline,
          entries,
          progress,
        },
      };
    }),

  removeCacheEntry: (trackId: number) =>
    set((s) => {
      const target = originalOfAlt(trackId) ?? trackId;
      const entries = { ...s.offline.entries };
      delete entries[target];
      const progress = { ...s.offline.progress };
      delete progress[target];
      return { offline: { ...s.offline, entries, progress } };
    }),

  setCacheProgress: (trackId: number, progress: number) =>
    set((s) => {
      const target = originalOfAlt(trackId) ?? trackId;
      return {
        offline: {
          ...s.offline,
          progress: { ...s.offline.progress, [target]: progress },
        },
      };
    }),

  clearCacheProgress: () =>
    set((s) => ({ offline: { ...s.offline, progress: {} } })),

  setBulkStatus: (bulk: BulkCacheStatus | null) =>
    set((s) => ({ offline: { ...s.offline, bulk } })),

  setCacheSizes: (sizes: CacheSizes) =>
    set((s) => ({ offline: { ...s.offline, sizes } })),

  refreshCache: async () => {
    try {
      const [rows, partials] = await Promise.all([
        api.trackCacheInventory('all'),
        api.trackPartialProgress().catch(() => []),
      ]);
      const enabled = get().offline.cacheEnabled;
      const entries: Record<number, TrackCacheEntry> = {};
      for (const row of rows) {
        // файл копии показываем под оригиналом
        const original = originalOfAlt(row.trackId);
        const target = original ?? row.trackId;
        const stored = original !== undefined ? { ...row, trackId: original } : row;
        if (stored.offline || enabled) entries[target] = stored;
      }
      // частичный прогресс теперь живёт в rust и виден после перезапуска;
      // живой прогресс не откатываем, берём большее значение, но старый
      // partial-снимок, которого больше нет в rust, не держим
      const quality = get().offline.quality;
      const progress = { ...get().offline.progress };
      for (const [target, value] of partialSeeded) {
        if (progress[target] === value) delete progress[target];
      }
      partialSeeded.clear();
      for (const key of Object.keys(entries)) delete progress[Number(key)];
      for (const partial of partials) {
        if (partial.quality !== quality) continue;
        const target = originalOfAlt(partial.trackId) ?? partial.trackId;
        if (entries[target] || !(partial.progress > 0) || partial.progress >= 1) continue;
        if ((progress[target] ?? 0) >= partial.progress) continue;
        progress[target] = partial.progress;
        partialSeeded.set(target, partial.progress);
      }
      set((s) => ({ offline: { ...s.offline, entries, progress } }));
      await get().refreshCacheSizes();
    } catch {}
  },

  refreshCacheSizes: async () => {
    try {
      const sizes = await api.trackCacheSize();
      set((s) => ({ offline: { ...s.offline, sizes } }));
    } catch {}
  },
});
