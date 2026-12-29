import { invokeCmd, invokeCmdStrict } from './client';
import type { AudioQuality, AudioSettings, EqSettings, StreamInfo, TrackSource } from '@store/types';

export interface PlaybackSync {
  position_sec: number;
  real_offset_ms: number;
  // длительность, которую движок взял из файла или из очереди
  duration_ms?: number;
  // длительность распознана по самому файлу: она точнее метаданных sc
  duration_from_file?: boolean;
}

export interface SavedPosition {
  position: number;
  track_id: number | null;
}

// назначение прогрева выбирает приоритет в фоновом планировщике
export type PrefetchPurpose = 'next' | 'transition' | 'hover' | 'lookahead';

export const playerApi = {
  // единственный режим: звук начинается с первого куска, а не после файла
  playChunked: async (
    trackId: number,
    quality: AudioQuality = 'best',
    playSeq?: number,
    source: TrackSource = 'soundcloud',
    externalId?: string,
    save = true,
    offline = false,
    durationMs = 0
  ): Promise<{ sync: PlaybackSync; stream: StreamInfo | null; duration_ms?: number | null }> => {
    if (!trackId) throw new Error('trackId не указан');
    return await invokeCmdStrict('play_chunked', {
      trackId,
      quality,
      playSeq: playSeq ?? null,
      source,
      externalId: externalId ?? null,
      save,
      offline,
      durationMs: durationMs || null,
    });
  },

  // греет чанковый поток к нажатию play: резолв и первые 256 кб делаются заранее,
  // поэтому сам playChunked стартует без похода в сеть
  prefetchChunked: async (
    trackId: number,
    quality: AudioQuality = 'best',
    source: TrackSource = 'soundcloud',
    externalId?: string,
    purpose: PrefetchPurpose = 'next'
  ): Promise<boolean> => {
    if (!trackId) return false;
    return await invokeCmdStrict('prefetch_chunked', {
      trackId,
      quality,
      source,
      externalId: externalId ?? null,
      purpose,
    });
  },

  // очередь изменилась или приложение закрывается: фоновый прогрев не нужен
  prefetchCancelPending: async (): Promise<number> => {
    return (await invokeCmd<number>('prefetch_cancel_pending')) ?? 0;
  },

  // очередь изменилась: уже подготовленный следующий трек в движке устарел
  clearQueuedNext: async (): Promise<void> => {
    await invokeCmd('clear_queued_next');
  },

  listOutputDevices: async (): Promise<
    { id: string; name: string; detail: string; isDefault: boolean }[]
  > => {
    return (
      (await invokeCmd<
        { id: string; name: string; detail: string; isDefault: boolean }[]
      >('list_output_devices')) ?? []
    );
  },

  setOutputDevice: async (id: string | null): Promise<string> => {
    return await invokeCmdStrict<string>('set_output_device', { id });
  },

  pauseAudio: async (): Promise<void> => { await invokeCmd('pause_audio'); },
  resumeAudio: async (): Promise<PlaybackSync | null> => {
    return await invokeCmd<PlaybackSync>('resume_audio');
  },
  stopAudio: async (): Promise<void> => { await invokeCmd('stop_audio'); },
  muteAudio: async (): Promise<void> => { await invokeCmd('mute_audio'); },
  unmuteAudio: async (): Promise<void> => { await invokeCmd('unmute_audio'); },

  setVolume: async (volume: number): Promise<void> => {
    await invokeCmd('set_volume', { volume });
  },

  getPosition: async (): Promise<number> => {
    const pos = await invokeCmd<number>('get_position');
    return typeof pos === 'number' ? pos : 0;
  },

  // позиция живёт отдельным файлом, чтобы тик не переписывал весь стор
  savePosition: async (position: number, trackId: number | null): Promise<void> => {
    await invokeCmd('save_position', { position, trackId });
  },

  loadPosition: async (): Promise<SavedPosition | null> => {
    return await invokeCmd<SavedPosition>('load_position');
  },

  seekAudio: async (seconds: number): Promise<PlaybackSync | null> => {
    return await invokeCmd<PlaybackSync>('seek_audio', { seconds });
  },

  setTrackDuration: async (durationMs: number, trackId?: number): Promise<void> => {
    await invokeCmd('set_track_duration', { durationMs, trackId: trackId ?? null });
  },

  // gapless: следующий трек тоже открывается потоком
  queueNextChunked: async (
    trackId: number,
    durationMs: number,
    quality: AudioQuality = 'best',
    speedRatio = 1,
    source: TrackSource = 'soundcloud',
    externalId?: string
  ): Promise<boolean> => {
    return (
      (await invokeCmd<boolean>('queue_next_chunked', {
        trackId,
        durationMs,
        quality,
        speedRatio,
        source,
        externalId: externalId ?? null,
      })) ?? false
    );
  },

  setAudioSettings: async (settings: AudioSettings): Promise<void> => {
    await invokeCmd('set_audio_settings', { settings });
  },

  setEq: async (settings: EqSettings): Promise<void> => {
    await invokeCmd('set_eq', { settings });
  },
};
