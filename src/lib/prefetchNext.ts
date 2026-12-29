import { api } from '@lib/api';
import {
  findAltUpload,
  isAltCrossSourceEnabled,
  isLocked,
  peekAltUpload,
  rememberAlt,
  speedRatioFor,
} from '@lib/altUpload';
import { isAltEnabled, isRejected, rememberSpeed } from '@lib/altUpload/state';
import { resolveAudioTarget, type AudioTarget } from '@lib/audioTarget';
import { setCacheAlias } from '@lib/cacheAlias';
import { copyAsTrack, peekStreamAvailability } from '@lib/streamAvailability';
import { artworkHeroUrl } from '@lib/artwork';
import { warmCover } from '@hooks/ui/useCachedCover';
import type { AudioQuality, Track, TrackCacheEntry } from '@store/types';

interface Options {
  quality: AudioQuality;
  // переход включен: трек надо поставить в очередь движка, а не только прогреть
  queueForTransition: boolean;
  // приоритет фонового прогрева: следующий трек важнее строки под курсором
  purpose?: 'next' | 'hover';
  entries?: Record<number, TrackCacheEntry>;
  // пока грузили копию, пользователь мог переключить трек
  shouldContinue?: () => boolean;
}

// копию прогрели заранее: запоминаем настоящий трек копии, если он известен,
// иначе заглушку с id копии. в заглушке артист оригинала, она нужна только для id
function rememberResolved(track: Track, target: AudioTarget): void {
  const copy = peekAltUpload(track.id);
  rememberAlt(
    track.id,
    copy && copy.id === target.id ? copy : { ...track, id: target.id, duration: target.durationMs }
  );
}

// чанковый режим качает файл уже в движке: здесь разрешаем только id, без загрузки
async function resolveChunkedTarget(
  track: Track,
  quality: AudioQuality,
  entries?: Record<number, TrackCacheEntry>
): Promise<AudioTarget> {
  const known = resolveAudioTarget(track, entries);
  if (known.id !== track.id) {
    setCacheAlias(track.id, known.id);
    rememberResolved(track, known);
    return known;
  }
  // у yt music копий нет: очередь получает сам трек
  const origin = track.source ?? 'soundcloud';
  if (origin !== 'ytmusic') {
    // постоянная подсказка: известная копия и известный фатальный отказ оригинала
    const peek = await peekStreamAvailability(track.id, origin, quality);
    const copy = peek?.copy;
    const crossBlocked = Boolean(copy && copy.source !== origin && !isAltCrossSourceEnabled());
    if (
      copy &&
      copy.id !== track.id &&
      !crossBlocked &&
      !isRejected(track.id, copy.id) &&
      isAltEnabled()
    ) {
      if (copy.speedRatio !== null && Math.abs(copy.speedRatio - 1) > 0.005) {
        rememberSpeed(copy.id, copy.speedRatio);
      }
      const alt = copyAsTrack(track, copy);
      setCacheAlias(track.id, alt.id);
      rememberAlt(track.id, alt);
      return { id: alt.id, durationMs: alt.duration, source: alt.source, externalId: alt.external_id };
    }
    if (isLocked(track) || peek?.stream?.status === 'unavailable') {
      const alt = await findAltUpload(track).catch(() => null);
      if (alt) {
        setCacheAlias(track.id, alt.id);
        rememberAlt(track.id, alt);
        return { id: alt.id, durationMs: alt.duration, source: alt.source, externalId: alt.external_id };
      }
    }
  }
  return known;
}

// обложку трека греем заранее: к анимации смены она уже в кэше,
// иначе yt music показывает ее с задержкой после свапа. греем сразу в дисковый
// кэш, чтобы при свапе Artwork взял локальный файл без сети
export function prefetchCover(track: Track) {
  const url = artworkHeroUrl(track.artwork_url || track.user?.avatar_url);
  if (!url || !url.startsWith('http')) return;
  warmCover(url);
}

async function warmTarget(
  target: AudioTarget,
  quality: AudioQuality,
  purpose: 'next' | 'hover'
): Promise<boolean> {
  return await api
    .prefetchChunked(target.id, quality, target.source ?? 'soundcloud', target.externalId, purpose)
    .catch(() => false);
}

// оригинал не открылся потоком: без копии прогрева и перехода не будет
async function findCopy(track: Track): Promise<AudioTarget | null> {
  // у yt music копий нет
  if ((track.source ?? 'soundcloud') === 'ytmusic') return null;
  const alt = await findAltUpload(track).catch(() => null);
  if (!alt || alt.id === track.id) return null;
  setCacheAlias(track.id, alt.id);
  rememberAlt(track.id, alt);
  return {
    id: alt.id,
    durationMs: alt.duration,
    source: alt.source ?? 'soundcloud',
    externalId: alt.external_id,
  };
}

// прогрев следующего трека: без перехода просто греем поток, с переходом
// ставим в очередь движка; если оригинал не открылся, пробуем копию
export async function prefetchNextTrack(track: Track, options: Options): Promise<boolean> {
  const { quality, queueForTransition, entries, shouldContinue } = options;
  const purpose = options.purpose ?? 'next';
  prefetchCover(track);
  // копию разрешаем в обоих режимах: иначе прогреется заведомо мёртвый оригинал
  const target = await resolveChunkedTarget(track, quality, entries);
  if (shouldContinue && !shouldContinue()) return false;
  if (!queueForTransition) {
    // без перехода очередь не нужна, но поток греем: к нажатию play резолв и
    // первые 256 кб уже позади
    if (await warmTarget(target, quality, purpose)) return false;
    if (target.id !== track.id) return false;
    const alt = await findCopy(track);
    if (!alt) return false;
    if (shouldContinue && !shouldContinue()) return false;
    await warmTarget(alt, quality, purpose);
    return false;
  }
  const queued = await api
    .queueNextChunked(
      target.id,
      target.durationMs,
      quality,
      speedRatioFor(target.id) ?? 1,
      target.source ?? 'soundcloud',
      target.externalId
    )
    .catch(() => false);
  if (queued) return true;
  if (target.id !== track.id) return false;
  const alt = await findCopy(track);
  if (!alt) return false;
  if (shouldContinue && !shouldContinue()) return false;
  return await api
    .queueNextChunked(
      alt.id,
      alt.durationMs,
      quality,
      speedRatioFor(alt.id) ?? 1,
      alt.source ?? 'soundcloud',
      alt.externalId
    )
    .catch(() => false);
}
