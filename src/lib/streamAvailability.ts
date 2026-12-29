import { api } from '@lib/api';
import type { CopyAvailabilityHint, StreamAvailabilityPeek } from '@lib/api/availability';
import type { AudioQuality, Track, TrackSource } from '@store/types';

export type { CopyAvailabilityHint, StreamAvailabilityPeek };

// после перезапуска память пуста: постоянная подсказка приходит из sqlite
export async function peekStreamAvailability(
  trackId: number,
  source: TrackSource,
  quality: AudioQuality
): Promise<StreamAvailabilityPeek | null> {
  try {
    return (await api.streamAvailabilityPeek(trackId, source, quality)) ?? null;
  } catch {
    return null;
  }
}

// копия под видом оригинала: ui видит оригинал, движок играет копию
export function copyAsTrack(track: Track, copy: CopyAvailabilityHint): Track {
  return {
    ...track,
    id: copy.id,
    duration: copy.durationMs ?? track.duration,
    source: copy.source,
    external_id: copy.externalId ?? track.external_id,
  };
}
