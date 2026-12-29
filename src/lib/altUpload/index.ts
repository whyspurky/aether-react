import { api } from '@lib/api';
import { clearCacheAlias } from '@lib/cacheAlias';
import { copyAsTrack, peekStreamAvailability } from '@lib/streamAvailability';
import type { Track } from '@store/types';
import { PREVIEW_MS, durationMismatch, segments } from './scorer';
import { soundcloudProvider, isLocked, pickAltUpload } from './soundcloud';
import { ytmusicProvider } from './ytmusic';
import {
  altTrackById,
  altTrackOfOriginal,
  cachedAltId,
  clearInFlight,
  forgetAltState,
  inFlightOf,
  isAltCrossSourceEnabled,
  isAltEnabled,
  isFailedRecently,
  isNoStream,
  isRejected,
  markNoStream,
  originOfAlt,
  peekFound,
  rejectedOf,
  rememberFailed,
  rememberFound,
  rememberSpeed,
  setAltCrossSourceEnabled,
  setAltExclusions,
  setAltUploadsEnabled,
  speedRatioFor,
  trackInFlight,
} from './state';
import type { AltProvider } from './types';

// порядок опроса: сначала своя платформа, потом чужая. это эскалация, а не
// гонка: чужая площадка дороже и матчится хуже, поэтому идет последней
const providers: AltProvider[] = [soundcloudProvider, ytmusicProvider];

function providerFor(track: Track): AltProvider {
  return providers.find((provider) => provider.owns(track)) ?? soundcloudProvider;
}

// выбранная копия переживает перезапуск: пишем ее идентичность и темп, без url
function persistCopy(track: Track, copy: Track): void {
  const source = track.source ?? 'soundcloud';
  void Promise.resolve(
    api.streamAvailabilitySetCopy?.({
      trackId: track.id,
      source,
      copyId: copy.id,
      copySource: copy.source ?? 'soundcloud',
      copyExternalId: copy.external_id ?? null,
      copyDurationMs: copy.duration ?? null,
      copySpeedRatio: speedRatioFor(copy.id) ?? null,
    })
  ).catch(() => {});
}

// копия из постоянного кэша доступности: живой отказ её всё равно забудет
async function persistedCopy(track: Track): Promise<{ track: Track; speedRatio: number | null } | null> {
  const source = track.source ?? 'soundcloud';
  const peek = await peekStreamAvailability(track.id, source, 'best');
  const copy = peek?.copy;
  if (!copy?.id || copy.id === track.id) return null;
  if (copy.source !== source && !isAltCrossSourceEnabled()) return null;
  if (isRejected(track.id, copy.id)) return null;
  const speedRatio =
    copy.speedRatio !== null && Math.abs(copy.speedRatio - 1) > 0.005 ? copy.speedRatio : null;
  return { track: copyAsTrack(track, copy), speedRatio };
}

async function searchAlt(track: Track): Promise<Track | null> {
  const own = providerFor(track);
  const rejectedIds = rejectedOf(track.id);
  const order = isAltCrossSourceEnabled() ? [own, ...providers.filter((item) => item !== own)] : [own];
  for (const provider of order) {
    const copy = await provider
      .find(track, { rejectedIds, crossSource: provider !== own })
      .catch(() => null);
    if (copy && copy.id !== track.id) {
      rememberFound(track.id, copy);
      persistCopy(track, copy);
      return copy;
    }
  }
  rememberFound(track.id, null);
  return null;
}

// уже найденная копия без поиска: undefined значит не искали, null значит искали и не нашли
export function peekAltUpload(trackId: number): Track | null | undefined {
  return peekFound(trackId);
}

// копию прогрели заранее: playTrack должен найти ее без поиска, в том числе в потоке
export function rememberAlt(originalId: number, alt: Track): void {
  if (!isAltEnabled()) return;
  // отклоненную копию не возвращаем: прогретый кэш не повод играть ее снова
  if (isRejected(originalId, alt.id)) return;
  const known = peekFound(originalId);
  // настоящий трек копии важнее заглушки из префетча: в ней артист оригинала
  if (known?.id === alt.id) return;
  rememberFound(originalId, alt);
}

// ищем другую загрузку того же трека: оригинал может быть drm, превью или закрыт по стране
export async function findAltUpload(track: Track): Promise<Track | null> {
  if (!isAltEnabled()) return null;
  const known = peekFound(track.id);
  if (known !== undefined) return known;

  const pending = inFlightOf(track.id);
  if (pending) return pending;

  if (isFailedRecently(track.id)) return null;

  if (!segments(track.title).length) return null;
  // короче 30 секунд копию не ищем: это превью, а не песня
  if (track.duration > 0 && track.duration <= PREVIEW_MS) return null;

  const task = (async () => {
    // копия из прошлой сессии: не ищем заново
    const persisted = await persistedCopy(track).catch(() => null);
    if (persisted) {
      if (persisted.speedRatio !== null) rememberSpeed(persisted.track.id, persisted.speedRatio);
      rememberFound(track.id, persisted.track);
      return persisted.track;
    }
    return await searchAlt(track);
  })()
    .catch(() => {
      rememberFailed(track.id);
      return null;
    })
    .finally(() => clearInFlight(track.id));
  trackInFlight(track.id, task);
  return task;
}

// старт не должен ждать сеть дольше таймаута: поиск продолжается фоном и
// результат останется в кэше, поэтому следующий запуск возьмет копию сразу
export function findAltUploadWithin(track: Track, timeoutMs: number): Promise<Track | null> {
  return new Promise<Track | null>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (value: Track | null) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(value);
    };
    timer = setTimeout(() => finish(null), timeoutMs);
    findAltUpload(track).then(finish, () => finish(null));
  });
}

// копия не заиграла: забываем ее и больше не предлагаем, следующий поиск возьмет другую
export function forgetAltByAlt(altId: number): void {
  const original = originOfAlt(altId);
  if (original === undefined) return;
  forgetAltCopy(original, altId);
}

// пользователь сказал, что копия не та: забываем ее, даже если нашли в прошлой сессии
export function forgetAltCopy(originalId: number, altId: number): void {
  forgetAltState(originalId, altId);
  // алиас тоже: иначе прогрев и следующий запуск снова возьмут отклоненную копию
  clearCacheAlias(originalId);
  // постоянная подсказка: иначе после перезапуска вернётся отклоненная копия
  void Promise.resolve(api.streamAvailabilityForgetCopy?.(originalId)).catch(() => {});
}

export {
  altTrackById,
  altTrackOfOriginal,
  cachedAltId,
  durationMismatch,
  isAltCrossSourceEnabled,
  isLocked,
  isNoStream,
  markNoStream,
  pickAltUpload,
  setAltCrossSourceEnabled,
  setAltExclusions,
  setAltUploadsEnabled,
  speedRatioFor,
};
