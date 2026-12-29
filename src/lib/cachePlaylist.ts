import { api } from '@lib/api';
import { findAltUpload } from '@lib/altUpload';
import { setCacheAlias } from '@lib/cacheAlias';
import { useStore } from '@store/store';
import type { AudioQuality, Track } from '@store/types';

export interface PlaylistCacheProgress {
  done: number;
  total: number;
  failed: number;
}

interface Options {
  quality?: AudioQuality;
  onProgress?: (progress: PlaylistCacheProgress) => void;
  shouldCancel?: () => boolean;
}

// кэшируем по одному треку: недоступный оригинал заменяем найденной копией
export async function cachePlaylistTracks(tracks: Track[], options: Options = {}) {
  const quality = options.quality ?? 'best';
  let done = 0;
  let failed = 0;

  for (const track of tracks) {
    if (options.shouldCancel?.()) break;

    try {
      let entry;
      try {
        const result = await api.trackEnsureCached(track.id, {
          quality,
          durationMs: track.duration,
          offline: true,
          source: track.source ?? 'soundcloud',
          externalId: track.external_id,
        });
        if (result.entry.preview) throw new Error('preview');
        entry = result.entry;
      } catch {
        // у yt music нет копий altUpload: не подменяем трек чужой площадкой
        if ((track.source ?? 'soundcloud') === 'ytmusic') throw new Error('no copy');
        const alt = await findAltUpload(track).catch(() => null);
        if (!alt) throw new Error('no copy');
        const result = await api.trackEnsureCached(alt.id, {
          quality,
          durationMs: alt.duration,
          offline: true,
          source: alt.source ?? 'soundcloud',
          externalId: alt.external_id,
        });
        if (result.entry.preview) throw new Error('preview copy');
        // копия лежит под своим id: показываем ее как оригинал
        setCacheAlias(track.id, alt.id);
        entry = result.entry;
      }
      useStore.getState().setCacheEntry(entry);
    } catch {
      failed += 1;
    }

    done += 1;
    options.onProgress?.({ done, total: tracks.length, failed });
  }

  await useStore.getState().refreshCacheSizes();
  return { done, failed, total: tracks.length, cancelled: options.shouldCancel?.() ?? false };
}
