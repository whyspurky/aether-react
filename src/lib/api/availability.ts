import { invokeCmd } from './client';
import type { AudioQuality, TrackSource } from '@store/types';

// подсказка о прошлом резолве: класс и источник, но не подписанный url
export interface StreamAvailabilityHint {
  status: string;
  origin: string | null;
  protocol: string | null;
  preset: string | null;
  errorClass: string | null;
  checkedAt: number;
  validUntil: number;
  lastError: string | null;
}

export interface CopyAvailabilityHint {
  id: number;
  source: TrackSource;
  externalId: string | null;
  durationMs: number | null;
  speedRatio: number | null;
  checkedAt: number;
  validUntil: number;
}

export interface StreamAvailabilityPeek {
  stream: StreamAvailabilityHint | null;
  copy: CopyAvailabilityHint | null;
}

export interface CopyAvailabilityInput {
  trackId: number;
  source: TrackSource;
  copyId: number;
  copySource: TrackSource;
  copyExternalId?: string | null;
  copyDurationMs?: number | null;
  copySpeedRatio?: number | null;
}

export const availabilityApi = {
  streamAvailabilityPeek: async (
    trackId: number,
    source: TrackSource,
    quality: AudioQuality
  ): Promise<StreamAvailabilityPeek | null> =>
    await invokeCmd<StreamAvailabilityPeek>('stream_availability_peek', { trackId, source, quality }),

  streamAvailabilitySetCopy: async (input: CopyAvailabilityInput): Promise<void> => {
    await invokeCmd('stream_availability_set_copy', {
      trackId: input.trackId,
      source: input.source,
      copyId: input.copyId,
      copySource: input.copySource,
      copyExternalId: input.copyExternalId ?? null,
      copyDurationMs: input.copyDurationMs ?? null,
      copySpeedRatio: input.copySpeedRatio ?? null,
    });
  },

  streamAvailabilityForgetCopy: async (trackId: number): Promise<void> => {
    await invokeCmd('stream_availability_forget_copy', { trackId });
  },
};
