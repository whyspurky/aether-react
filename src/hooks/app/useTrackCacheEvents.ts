import { useEffect } from 'react';
import { listen } from '@tauri-apps/api/event';
import { api } from '@lib/api';
import { setBufferedRanges, seedBufferedRanges } from '@lib/bufferProgress';
import { originalOfAlt } from '@lib/cacheAlias';
import { useStore } from '@store/store';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';
import type { BulkCacheStatus } from '@store/types';

interface CacheChanged {
  trackId: number;
  offline: boolean;
}

interface DownloadProgress {
  trackId: number;
  progress: number;
  source: string;
}

interface BufferProgress {
  trackId: number;
  ranges: [number, number][];
}

interface BulkProgress {
  phase: string;
  scope: string;
  status: BulkCacheStatus['phase'];
  total: number;
  done: number;
  failed: number;
  skipped: number;
}

interface ChunkedFailed {
  trackId: number;
  message: string;
}

interface TrackBuffering {
  trackId: number;
  state: 'buffering' | 'resumed';
}

export function useTrackCacheEvents() {
  const hydrated = useStoreHydrated();
  const bufferTrackId = useStore(
    (s) => s.player.audioTrackId ?? s.player.currentTrack?.id ?? null
  );
  const isAudioReady = useStore((s) => s.player.isAudioReady);

  useEffect(() => {
    const unlisteners: Array<() => void> = [];
    let cancelled = false;

    const add = (promise: Promise<() => void>) => {
      promise.then((unlisten) => {
        if (cancelled) unlisten();
        else unlisteners.push(unlisten);
      });
    };

    add(
      listen<CacheChanged>('track:cache-changed', async (event) => {
        const { trackId } = event.payload;
        const enabled = useStore.getState().offline.cacheEnabled;
        const entry = await api.trackCacheInfo(trackId);
        if (entry && (entry.offline || enabled)) {
          useStore.getState().setCacheEntry(entry);
        } else {
          useStore.getState().removeCacheEntry(trackId);
        }
        useStore.getState().refreshCacheSizes();
      })
    );

    add(
      listen<DownloadProgress>('track:download-progress', (event) => {
        const { trackId, progress } = event.payload;
        useStore.getState().setCacheProgress(trackId, progress);
      })
    );

    add(
      listen<BufferProgress>('track:buffer-progress', (event) => {
        const { trackId, ranges } = event.payload;
        setBufferedRanges(trackId, ranges);
      })
    );

    add(
      listen<TrackBuffering>('track:buffering', (event) => {
        const { trackId, state: bufferState } = event.payload;
        const state = useStore.getState();
        // события фонового прогрева и уже заменённого поколения не относятся к играющему файлу
        if (state.player.audioTrackId !== trackId) return;
        state.setBuffering(bufferState === 'buffering');
      })
    );

    // поток умер во время игры: стор сам переоткроет его с той же позиции с ограниченным числом попыток
    add(
      listen<ChunkedFailed>('track:chunked-failed', (event) => {
        const { trackId, message } = event.payload;
        console.warn('[player] чанковый поток умер, переоткрываю', message);
        void useStore.getState().recoverStream(trackId);
      })
    );
    add(
      listen('track:cache-cleared', () => {
        useStore.getState().clearCacheProgress();
        useStore.getState().refreshCache();
      })
    );

    // чанковый поток скачался, но запись в кэш не удалась
    add(
      listen<{ trackId: number }>('track:cache-failed', (event) => {
        useStore.getState().removeCacheEntry(event.payload.trackId);
      })
    );

    add(
      listen<BulkProgress>('track:bulk-cache-progress', (event) => {
        const p = event.payload;
        useStore.getState().setBulkStatus({
          scope: p.scope,
          phase: p.status,
          total: p.total,
          done: p.done,
          failed: p.failed,
          skipped: p.skipped,
        });
      })
    );

    return () => {
      cancelled = true;
      for (const unlisten of unlisteners) unlisten();
    };
  }, []);

  // инвентаризация и чистка кэша не должны спорить со стартом и брать дефолтные лимиты
  useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;
    const run = async () => {
      if (cancelled) return;
      const state = useStore.getState();
      try {
        await api.trackEnforceLimit(
          state.offline.cacheLimitMb,
          state.offline.cacheMaxAgeDays
        );
      } catch {}
      if (!cancelled) await useStore.getState().refreshCache();
    };
    const win = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    let idleId: number | null = null;
    let timerId: number | null = null;
    if (win.requestIdleCallback) {
      idleId = win.requestIdleCallback(() => void run(), { timeout: 2000 });
    } else {
      timerId = window.setTimeout(() => void run(), 500);
    }
    return () => {
      cancelled = true;
      if (idleId !== null) win.cancelIdleCallback?.(idleId);
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [hydrated]);

  // частичный буфер из rust виден сразу после старта или смены трека, даже на паузе;
  // живые события потока приходят следом и обновляют полосу как обычно
  useEffect(() => {
    if (!hydrated || bufferTrackId === null || !isAudioReady) return;
    // качество берём в момент старта потока: смена настройки не перезапускает
    // текущий звук и не должна подкладывать под него partial другого качества
    const activeQuality = useStore.getState().offline.quality;
    let cancelled = false;
    void api
      .trackPartialProgress()
      .then((list) => {
        if (cancelled) return;
        const match = list
          .filter((item) => item.quality === activeQuality)
          .filter(
            (item) =>
              item.trackId === bufferTrackId ||
              (originalOfAlt(item.trackId) ?? item.trackId) === bufferTrackId
          )
          .sort((a, b) => b.progress - a.progress)[0];
        if (match) seedBufferedRanges(bufferTrackId, match.ranges);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [hydrated, bufferTrackId, isAudioReady]);
}
