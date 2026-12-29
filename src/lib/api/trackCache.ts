import { invokeCmd, invokeCmdStrict } from './client';
import { altOfOriginal } from '@lib/cacheAlias';
import type {
  AudioQuality,
  BulkCacheStatus,
  CacheSizes,
  EnsureCachedResult,
  TrackCacheEntry,
  TrackSource,
} from '@store/types';

export interface CacheOptions {
  quality?: AudioQuality;
  durationMs?: number;
  offline?: boolean;
  // закешированное превью могло устареть: пробуем перекачать полный трек
  upgradePreview?: boolean;
  // скрытый прогрев режима потока: не светит кэш и не кэширует превью
  hidden?: boolean;
  // источник и внешний id нужны yt music: числовой id это хэш
  source?: TrackSource;
  externalId?: string;
}

// частичный прогресс из манифестов rust: доли таймлайна, как в буфере плеера
export interface PartialProgress {
  trackId: number;
  source: string;
  quality: string;
  progress: number;
  ranges: [number, number][];
}

export const trackCacheApi = {
  trackEnsureCached: async (trackId: number, options: CacheOptions = {}): Promise<EnsureCachedResult> => {
    return await invokeCmdStrict<EnsureCachedResult>('track_ensure_cached', {
      trackId,
      quality: options.quality ?? 'best',
      durationMs: options.durationMs ?? null,
      offline: options.offline ?? false,
      upgradePreview: options.upgradePreview ?? false,
      hidden: options.hidden ?? false,
      source: options.source ?? null,
      externalId: options.externalId ?? null,
    });
  },

  // скип: чанковая загрузка предыдущего трека больше не нужна
  trackCancelChunked: async (trackId: number): Promise<void> => {
    await invokeCmd('track_cancel_chunked', { trackId });
  },

  // отчет об ошибке копии: исходник и выбранная копия уходят в папку errors
  saveAltReport: async (
    payload: string,
    originalId: number,
    altId: number
  ): Promise<string | null> => {
    return await invokeCmd<string>('save_alt_report', { payload, originalId, altId });
  },

  trackRemoveCached: async (trackId: number, offlineOnly = false): Promise<boolean> => {
    // в кэше может лежать копия под видом оригинала: удаляем именно ее файл
    const target = altOfOriginal(trackId) ?? trackId;
    return (await invokeCmd<boolean>('track_remove_cached', { trackId: target, offlineOnly })) ?? false;
  },

  // temp-копия прослушанного: offline не трогаем
  trackRemoveTemp: async (trackId: number): Promise<boolean> => {
    return (await invokeCmd<boolean>('track_remove_temp', { trackId })) ?? false;
  },

  // пин текущего трека: кэш не вытеснит и не удалит его во время игры
  trackSetPlaying: async (trackId: number | null): Promise<void> => {
    await invokeCmd('track_set_playing', { trackId });
  },

  // цель запуска: старые playback-загрузки видят смену и прекращают качать
  trackSetPlaybackTarget: async (trackId: number | null): Promise<void> => {
    await invokeCmd('track_set_playback_target', { trackId });
  },

  trackCacheInfo: async (trackId: number): Promise<TrackCacheEntry | null> => {
    return await invokeCmd<TrackCacheEntry | null>('track_cache_info', { trackId });
  },

  trackIsCached: async (trackId: number): Promise<boolean> => {
    return (await invokeCmd<boolean>('track_is_cached', { trackId })) ?? false;
  },

  trackCacheSize: async (): Promise<CacheSizes> => {
    return (await invokeCmd<CacheSizes>('track_cache_size')) ?? { temp: 0, offline: 0 };
  },

  trackClearCache: async (scope: 'temp' | 'offline' | 'all' = 'all'): Promise<void> => {
    await invokeCmd('track_clear_cache', { scope });
  },

  trackEnforceLimit: async (limitMb: number, maxAgeDays = 0): Promise<void> => {
    await invokeCmd('track_enforce_cache_limit', { limitMb, maxAgeDays });
  },

  trackCacheInventory: async (scope: 'temp' | 'offline' | 'all' = 'all'): Promise<TrackCacheEntry[]> => {
    return (await invokeCmd<TrackCacheEntry[]>('track_cache_inventory', { scope })) ?? [];
  },

  // постоянный частичный кэш переживает перезапуск и отдаёт свой прогресс в ui
  trackPartialProgress: async (): Promise<PartialProgress[]> => {
    return (await invokeCmd<PartialProgress[]>('track_partial_progress')) ?? [];
  },

  trackBulkStart: async (
    scope: string,
    tracks: { trackId: number; durationMs?: number; source?: TrackSource; externalId?: string }[],
    quality: AudioQuality
  ): Promise<void> => {
    await invokeCmdStrict('track_bulk_cache_start', { scope, tracks, quality });
  },

  trackBulkStatus: async (): Promise<BulkCacheStatus | null> => {
    return await invokeCmd<BulkCacheStatus | null>('track_bulk_cache_status');
  },

  trackBulkCancel: async (): Promise<void> => {
    await invokeCmd('track_bulk_cache_cancel');
  },

  trackMarkPlayed: async (trackId: number): Promise<void> => {
    await invokeCmd('track_mark_played', { trackId });
  },
};
