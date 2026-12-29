import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@lib/api';
import { findAltUpload, isLocked, peekAltUpload, rememberAlt, speedRatioFor } from '@lib/altUpload';
import { isRejected } from '@lib/altUpload/state';
import { resolveAudioTarget } from '@lib/audioTarget';
import { setCacheAlias } from '@lib/cacheAlias';
import { copyAsTrack, peekStreamAvailability } from '@lib/streamAvailability';
import { prefetchNextTrack } from './prefetchNext';
import type { Track } from '@store/types';

vi.mock('@lib/api', () => ({
  api: {
    prefetchChunked: vi.fn(),
    queueNextChunked: vi.fn(),
  },
}));

vi.mock('@lib/altUpload', () => ({
  findAltUpload: vi.fn(),
  isAltCrossSourceEnabled: vi.fn(() => false),
  isLocked: vi.fn(),
  peekAltUpload: vi.fn(),
  rememberAlt: vi.fn(),
  speedRatioFor: vi.fn(),
}));

vi.mock('@lib/altUpload/state', () => ({
  isAltEnabled: vi.fn(() => true),
  isRejected: vi.fn(() => false),
  rememberSpeed: vi.fn(),
}));
vi.mock('@lib/audioTarget', () => ({ resolveAudioTarget: vi.fn() }));
vi.mock('@lib/cacheAlias', () => ({ setCacheAlias: vi.fn() }));
vi.mock('@lib/streamAvailability', () => ({
  copyAsTrack: vi.fn(),
  peekStreamAvailability: vi.fn(async () => null),
}));
vi.mock('@lib/artwork', () => ({ artworkHeroUrl: vi.fn(() => '') }));
vi.mock('@hooks/ui/useCachedCover', () => ({ warmCover: vi.fn() }));

const track = {
  id: 1,
  title: 'track',
  duration: 180000,
  source: 'soundcloud',
  external_id: 'sc:1',
} as unknown as Track;

const copy = {
  id: 3,
  title: 'track',
  duration: 180000,
  source: 'soundcloud',
  external_id: 'sc:3',
} as unknown as Track;

const originalTarget = {
  id: 1,
  durationMs: 180000,
  source: 'soundcloud' as const,
  externalId: 'sc:1',
};

describe('прогрев следующего трека', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(resolveAudioTarget).mockReturnValue(originalTarget);
    vi.mocked(isLocked).mockReturnValue(false);
    vi.mocked(peekAltUpload).mockReturnValue(undefined);
    vi.mocked(findAltUpload).mockResolvedValue(null);
    vi.mocked(speedRatioFor).mockReturnValue(null);
    vi.mocked(api.prefetchChunked).mockResolvedValue(true);
    vi.mocked(api.queueNextChunked).mockResolvedValue(true);
  });

  it('без перехода греет известную копию, а не оригинал', async () => {
    vi.mocked(resolveAudioTarget).mockReturnValue({
      id: 2,
      durationMs: 170000,
      source: 'soundcloud',
      externalId: 'sc:2',
    });

    const result = await prefetchNextTrack(track, { quality: 'best', queueForTransition: false });

    expect(result).toBe(false);
    expect(api.prefetchChunked).toHaveBeenCalledWith(2, 'best', 'soundcloud', 'sc:2', 'next');
    expect(api.queueNextChunked).not.toHaveBeenCalled();
  });

  it('без перехода ищет копию залоченного оригинала до play', async () => {
    vi.mocked(isLocked).mockReturnValue(true);
    vi.mocked(findAltUpload).mockResolvedValue(copy);

    await prefetchNextTrack(track, { quality: 'best', queueForTransition: false });

    expect(api.prefetchChunked).toHaveBeenCalledTimes(1);
    expect(api.prefetchChunked).toHaveBeenCalledWith(3, 'best', 'soundcloud', 'sc:3', 'next');
    expect(setCacheAlias).toHaveBeenCalledWith(1, 3);
    expect(rememberAlt).toHaveBeenCalledWith(1, copy);
  });

  it('без перехода после отказа оригинала греет найденную копию', async () => {
    vi.mocked(api.prefetchChunked)
      .mockRejectedValueOnce(new Error('drm'))
      .mockResolvedValueOnce(true);
    vi.mocked(findAltUpload).mockResolvedValue(copy);

    await prefetchNextTrack(track, { quality: 'best', queueForTransition: false });

    expect(api.prefetchChunked).toHaveBeenNthCalledWith(1, 1, 'best', 'soundcloud', 'sc:1', 'next');
    expect(api.prefetchChunked).toHaveBeenNthCalledWith(2, 3, 'best', 'soundcloud', 'sc:3', 'next');
    expect(setCacheAlias).toHaveBeenCalledWith(1, 3);
  });

  it('без перехода не ищет копию, если оригинал уже прогрет', async () => {
    await prefetchNextTrack(track, { quality: 'best', queueForTransition: false });

    expect(api.prefetchChunked).toHaveBeenCalledTimes(1);
    expect(findAltUpload).not.toHaveBeenCalled();
  });

  it('передаёт приоритет hover в фоновый прогрев', async () => {
    await prefetchNextTrack(track, {
      quality: 'best',
      queueForTransition: false,
      purpose: 'hover',
    });

    expect(api.prefetchChunked).toHaveBeenCalledWith(1, 'best', 'soundcloud', 'sc:1', 'hover');
  });

  it('с переходом ставит в очередь копию из кэша', async () => {
    vi.mocked(resolveAudioTarget).mockReturnValue({
      id: 2,
      durationMs: 170000,
      source: 'soundcloud',
      externalId: 'sc:2',
    });
    vi.mocked(speedRatioFor).mockImplementation((id) => (id === 2 ? 0.5 : null));

    const result = await prefetchNextTrack(track, { quality: 'best', queueForTransition: true });

    expect(result).toBe(true);
    expect(api.queueNextChunked).toHaveBeenCalledWith(
      2,
      170000,
      'best',
      0.5,
      'soundcloud',
      'sc:2'
    );
  });

  it('с переходом после отказа оригинала ставит в очередь копию', async () => {
    vi.mocked(api.queueNextChunked).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    vi.mocked(findAltUpload).mockResolvedValue(copy);

    const result = await prefetchNextTrack(track, { quality: 'best', queueForTransition: true });

    expect(result).toBe(true);
    expect(api.queueNextChunked).toHaveBeenNthCalledWith(
      1,
      1,
      180000,
      'best',
      1,
      'soundcloud',
      'sc:1'
    );
    expect(api.queueNextChunked).toHaveBeenNthCalledWith(
      2,
      3,
      180000,
      'best',
      1,
      'soundcloud',
      'sc:3'
    );
    expect(setCacheAlias).toHaveBeenCalledWith(1, 3);
  });

  it('отклонённая сохранённая копия не подменяет оригинал', async () => {
    vi.mocked(peekStreamAvailability).mockResolvedValue({
      stream: null,
      copy: {
        id: 3,
        source: 'soundcloud',
        externalId: 'sc:3',
        durationMs: 180000,
        speedRatio: null,
        checkedAt: 1,
        validUntil: 2,
      },
    });
    vi.mocked(isRejected).mockReturnValue(true);

    await prefetchNextTrack(track, { quality: 'best', queueForTransition: false });

    expect(copyAsTrack).not.toHaveBeenCalled();
    expect(api.prefetchChunked).toHaveBeenCalledWith(1, 'best', 'soundcloud', 'sc:1', 'next');
  });

  it('устаревшая цель не греется и не ставится в очередь', async () => {
    await prefetchNextTrack(track, {
      quality: 'best',
      queueForTransition: false,
      shouldContinue: () => false,
    });
    await prefetchNextTrack(track, {
      quality: 'best',
      queueForTransition: true,
      shouldContinue: () => false,
    });

    expect(api.prefetchChunked).not.toHaveBeenCalled();
    expect(api.queueNextChunked).not.toHaveBeenCalled();
  });
});
