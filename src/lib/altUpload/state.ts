import type { Track } from '@store/types';

const FOUND_MAX = 300;
// пустой результат кэшируем с истечением: копия могла появиться позже
const MISS_CACHE_TTL_MS = 10 * 60_000;
// поиск не удался: не долбим его на каждый клик
const FAILED_SEARCH_PAUSE_MS = 60_000;

interface FoundEntry {
  alt: Track | null;
  at: number;
}

const found = new Map<number, FoundEntry>();
// обратная связь: по копии находим оригинал, чтобы забыть неудачную копию
const originByAlt = new Map<number, number>();
// копии, которые уже не заиграли: следующий поиск их пропускает
const rejected = new Map<number, Set<number>>();
const failedAt = new Map<number, number>();
// один поиск на трек: playTrack, префетч и офлайн не должны дублировать запросы
const inFlight = new Map<number, Promise<Track | null>>();
// компенсация скорости для выбранной копии: слоу и спид ап догоняем транспортом
const speedByAlt = new Map<number, number>();
// трек уже доказал, что стрима нет: копию ищем сразу, не пробуя оригинал
const noStream = new Set<number>();

// настройка читается на каждом решении, а стор сюда не тянем: цикл импортов
let altEnabled = true;
// копия с чужой платформы это последний шанс: по умолчанию включено,
// выключается настройкой
let crossSourceEnabled = true;
// дизлайки: копия от нелюбимого трека или артиста не должна подменять оригинал
const excludedTracks = new Set<number>();
const excludedArtists = new Set<number>();

export function setAltUploadsEnabled(enabled: boolean): void {
  altEnabled = enabled;
}

export function isAltEnabled(): boolean {
  return altEnabled;
}

export function setAltCrossSourceEnabled(enabled: boolean): void {
  crossSourceEnabled = enabled;
}

export function isAltCrossSourceEnabled(): boolean {
  return crossSourceEnabled;
}

export function setAltExclusions(tracks: readonly number[], artists: readonly number[]): void {
  excludedTracks.clear();
  for (const id of tracks) excludedTracks.add(id);
  excludedArtists.clear();
  for (const id of artists) excludedArtists.add(id);
}

export function isExcluded(track: Track): boolean {
  if (excludedTracks.has(track.id)) return true;
  return track.user?.id !== undefined && track.user.id !== 0 && excludedArtists.has(track.user.id);
}

export function markNoStream(track: Track): void {
  noStream.add(track.id);
}

export function isNoStream(trackId: number): boolean {
  return noStream.has(trackId);
}

function trimOldest<K, V>(map: Map<K, V>): void {
  while (map.size > FOUND_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function rememberFound(trackId: number, value: Track | null): void {
  // перезапись обновляет порядок: вытесняются действительно давние записи
  found.delete(trackId);
  found.set(trackId, { alt: value, at: Date.now() });
  if (value) originByAlt.set(value.id, trackId);
  while (found.size > FOUND_MAX) {
    const oldest = found.keys().next().value;
    if (oldest === undefined) break;
    const entry = found.get(oldest);
    if (entry?.alt) originByAlt.delete(entry.alt.id);
    found.delete(oldest);
  }
}

// уже найденная копия без поиска: undefined значит не искали, null значит искали и не нашли
export function peekFound(trackId: number): Track | null | undefined {
  if (!altEnabled) return undefined;
  const entry = found.get(trackId);
  if (!entry) return undefined;
  // отклоненную копию не отдаем даже из кэша: она могла остаться от прошлого поиска
  if (entry.alt && rejected.get(trackId)?.has(entry.alt.id)) return undefined;
  if (entry.alt === null && Date.now() - entry.at > MISS_CACHE_TTL_MS) {
    found.delete(trackId);
    return undefined;
  }
  return entry.alt;
}

export function altTrackOfOriginal(trackId: number): Track | null {
  return found.get(trackId)?.alt ?? null;
}

// копия из записи кэша: отклоненную не отдаем, иначе она вернется после забывания
export function cachedAltId(originalId: number, altId: number | undefined): number | null {
  if (!altId || altId === originalId) return null;
  if (rejected.get(originalId)?.has(altId)) return null;
  return altId;
}

export function rejectedOf(originalId: number): ReadonlySet<number> | undefined {
  return rejected.get(originalId);
}

export function isRejected(originalId: number, altId: number): boolean {
  return rejected.get(originalId)?.has(altId) ?? false;
}

// отклонённую копию помним, пока живы записи о ней: чистим старые оригиналы, а не копии
export function rememberRejected(originalId: number, altId: number): void {
  const set = rejected.get(originalId) ?? new Set<number>();
  set.add(altId);
  rejected.delete(originalId);
  rejected.set(originalId, set);
  trimOldest(rejected);
}

export function rememberFailed(trackId: number): void {
  failedAt.set(trackId, Date.now());
  trimOldest(failedAt);
}

export function isFailedRecently(trackId: number): boolean {
  const failed = failedAt.get(trackId);
  return failed !== undefined && Date.now() - failed < FAILED_SEARCH_PAUSE_MS;
}

export function inFlightOf(trackId: number): Promise<Track | null> | undefined {
  return inFlight.get(trackId);
}

export function trackInFlight(trackId: number, task: Promise<Track | null>): void {
  inFlight.set(trackId, task);
}

export function clearInFlight(trackId: number): void {
  inFlight.delete(trackId);
}

export function rememberSpeed(altId: number, speed: number): void {
  if (Math.abs(speed - 1) < 0.005) {
    speedByAlt.delete(altId);
    return;
  }
  speedByAlt.set(altId, speed);
  trimOldest(speedByAlt);
}

// во сколько раз ускорить копию, чтобы она шла как оригинал: null значит как есть
export function speedRatioFor(altId: number): number | null {
  const ratio = speedByAlt.get(altId);
  return ratio !== undefined && Math.abs(ratio - 1) > 0.005 ? ratio : null;
}

export function originOfAlt(altId: number): number | undefined {
  return originByAlt.get(altId);
}

// копия, которую подставили вместо оригинала: нужна для отчета об ошибке
export function altTrackById(altId: number): Track | null {
  for (const entry of found.values()) {
    if (entry.alt?.id === altId) return entry.alt;
  }
  return null;
}

// копия отбракована: связка, компенсация и запись поиска умирают вместе с ней
export function forgetAltState(originalId: number, altId: number): void {
  originByAlt.delete(altId);
  speedByAlt.delete(altId);
  rememberRejected(originalId, altId);
  found.delete(originalId);
}
