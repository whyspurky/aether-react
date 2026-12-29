import { useStore } from '@store/store';
import { api } from '@lib/api';
import { cachedAltId, findAltUpload, peekAltUpload } from '@lib/altUpload';
import { altOfOriginal, clearCacheAlias, setCacheAlias } from '@lib/cacheAlias';
import type { Track } from '@store/types';

export type TrackCacheState = 'none' | 'temp' | 'offline';

export function trackCacheStateOf(trackId: number): TrackCacheState {
  const entry = useStore.getState().offline.entries[trackId];
  if (!entry) return 'none';
  return entry.offline ? 'offline' : 'temp';
}

function resolveAudio(track: Track, audioTrackId: number) {
  const state = useStore.getState();
  const currentAudio =
    state.player.currentTrack?.id === track.id ? state.player.audioTrackId : null;
  const knownAlt =
    altOfOriginal(track.id) ??
    cachedAltId(track.id, state.offline.entries[track.id]?.altTrackId) ??
    peekAltUpload(track.id)?.id ??
    null;
  const id =
    audioTrackId !== track.id ? audioTrackId : currentAudio ?? knownAlt ?? track.id;
  const durationMs =
    id !== track.id
      ? peekAltUpload(track.id)?.duration ??
        state.offline.entries[track.id]?.durationMs ??
        track.duration
      : track.duration;
  return { id, durationMs };
}

async function ensureOffline(track: Track, audioTrackId = track.id) {
  const state = useStore.getState();
  const resolved = resolveAudio(track, audioTrackId);
  const copy = resolved.id !== track.id ? peekAltUpload(track.id) : null;
  let id = resolved.id;
  // alias заранее, чтобы прогресс копии показывался под оригиналом
  if (id !== track.id) setCacheAlias(track.id, id);
  let result = await api.trackEnsureCached(id, {
    quality: state.offline.quality,
    durationMs: resolved.durationMs,
    offline: true,
    upgradePreview: true,
    // копия могла быть с другой платформы: тогда нужен ее внешний id
    source: id === track.id ? (track.source ?? 'soundcloud') : (copy?.source ?? 'soundcloud'),
    externalId: id === track.id ? track.external_id : copy?.external_id,
  });

  // оригинал отдал только превью: пробуем найти полную копию.
  // у yt music превью не бывает, altUpload ищет только soundcloud
  if (result.entry.preview && (track.source ?? 'soundcloud') !== 'ytmusic') {
    const alt = await findAltUpload(track).catch(() => null);
    if (alt) {
      const altResult = await api
        .trackEnsureCached(alt.id, {
          quality: state.offline.quality,
          durationMs: alt.duration,
          offline: true,
          upgradePreview: true,
          source: alt.source ?? 'soundcloud',
          externalId: alt.external_id,
        })
        .catch(() => null);
      if (altResult && !altResult.entry.preview) {
        id = alt.id;
        result = altResult;
      }
    }
  }

  if (id !== track.id) setCacheAlias(track.id, id);
  state.setCacheEntry(result.entry);
  await state.refreshCacheSizes();
  return result.entry;
}

async function removeOffline(track: Track) {
  const state = useStore.getState();
  const altId = state.offline.entries[track.id]?.altTrackId;
  await api.trackRemoveCached(track.id, true).catch(() => {});
  if (altId && altId !== track.id) {
    await api.trackRemoveCached(altId, true).catch(() => {});
  }
  // файла копии больше нет: алиас не должен возвращать ее прогревом
  clearCacheAlias(track.id);
  state.removeCacheEntry(track.id);
  await state.refreshCacheSizes();
}

async function removeTemp(track: Track) {
  const state = useStore.getState();
  const altId = state.offline.entries[track.id]?.altTrackId;
  await api.trackRemoveCached(track.id, false).catch(() => {});
  if (altId && altId !== track.id) {
    await api.trackRemoveCached(altId, false).catch(() => {});
  }
  clearCacheAlias(track.id);
  state.removeCacheEntry(track.id);
  await state.refreshCacheSizes();
}

// кнопка кэша: temp значит "докачать в офлайн", offline значит "убрать офлайн"
async function toggleOffline(track: Track, audioTrackId = track.id) {
  if (useStore.getState().offline.entries[track.id]?.offline) {
    await removeOffline(track);
    return;
  }
  await ensureOffline(track, audioTrackId);
}

// действия читают свежий стор в момент вызова и не подписывают вызывающих
export const trackCacheActions = {
  stateOf: trackCacheStateOf,
  ensureOffline,
  removeOffline,
  removeTemp,
  toggleOffline,
};
