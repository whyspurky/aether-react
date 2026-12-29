import { altOfOriginal } from './cacheAlias';
import { cachedAltId, peekAltUpload } from './altUpload';
import { rememberSpeed } from './altUpload/state';
import type { Track, TrackCacheEntry, TrackSource } from '@store/types';

export interface AudioTarget {
  id: number;
  durationMs: number;
  // источник и внешний id: копия с чужой платформы без них не скачается
  source?: TrackSource;
  externalId?: string;
}

// трек может играть копией под видом оригинала: прогрев и gapless должны
// качать тот же файл, иначе оригинал падает по drm/гео или отдает превью
export function resolveAudioTarget(
  track: Track,
  entries?: Record<number, TrackCacheEntry>
): AudioTarget {
  const entry = entries?.[track.id];
  const known = peekAltUpload(track.id);
  const alt =
    cachedAltId(track.id, entry?.altTrackId) ??
    altOfOriginal(track.id) ??
    (known && known.id !== track.id ? known.id : null);
  if (!alt || alt === track.id) {
    return {
      id: track.id,
      durationMs: track.duration ?? 0,
      source: track.source,
      externalId: track.external_id,
    };
  }
  const isKnown = known !== null && known !== undefined && known.id === alt;
  const durationMs = (isKnown ? known.duration : undefined) ?? entry?.durationMs ?? track.duration ?? 0;
  const source = (isKnown ? known.source : undefined) ?? entry?.altSource ?? 'soundcloud';
  const externalId = (isKnown ? known.external_id : undefined) ?? entry?.altExternalId;
  // после перезапуска компенсация темпа живет только в записи кэша: возвращаем ее
  // в память, иначе очередь перехода поставит копию без учета скорости
  if (!isKnown && entry?.altSpeedRatio) rememberSpeed(alt, entry.altSpeedRatio);
  return { id: alt, durationMs, source, externalId };
}
