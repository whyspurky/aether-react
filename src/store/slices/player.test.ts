import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@lib/api';
import {
  cachedAltId,
  durationMismatch,
  findAltUpload,
  findAltUploadWithin,
  isLocked,
  isNoStream,
  peekAltUpload,
  speedRatioFor,
} from '@lib/altUpload';
import { setLivePosition } from '@lib/playbackPosition';
import { prefetchNextTrack } from '@lib/prefetchNext';
import { peekStreamAvailability } from '@lib/streamAvailability';
import { createPlayerSlice } from './player';

vi.mock('@lib/api', () => ({
  api: {
    playChunked: vi.fn(),
    seekAudio: vi.fn(),
    setTrackDuration: vi.fn(),
    stopAudio: vi.fn(),
    trackSetPlaying: vi.fn(),
    pauseAudio: vi.fn(),
    resumeAudio: vi.fn(),
    getPosition: vi.fn(),
    muteAudio: vi.fn(),
    unmuteAudio: vi.fn(),
    setVolume: vi.fn(),
    trackSetPlaybackTarget: vi.fn(),
    trackCancelChunked: vi.fn(),
    trackRemoveTemp: vi.fn(),
    trackMarkPlayed: vi.fn(),
    prefetchCancelPending: vi.fn(),
    clearQueuedNext: vi.fn(),
  },
}));

vi.mock('@lib/prefetchNext', () => ({
  prefetchNextTrack: vi.fn().mockResolvedValue(false),
}));

vi.mock('@lib/altUpload', () => ({
  cachedAltId: vi.fn(),
  durationMismatch: vi.fn(),
  findAltUpload: vi.fn(),
  findAltUploadWithin: vi.fn(),
  forgetAltByAlt: vi.fn(),
  isAltCrossSourceEnabled: vi.fn(() => true),
  isLocked: vi.fn(),
  isNoStream: vi.fn(),
  markNoStream: vi.fn(),
  peekAltUpload: vi.fn(),
  speedRatioFor: vi.fn(),
  rememberAlt: vi.fn(),
}));

vi.mock('@lib/streamAvailability', () => ({
  peekStreamAvailability: vi.fn(),
  copyAsTrack: (track: any, copy: any) => ({
    ...track,
    id: copy.id,
    duration: copy.durationMs ?? track.duration,
    source: copy.source,
    external_id: copy.externalId ?? track.external_id,
  }),
}));

const SYNC = { position_sec: 0, real_offset_ms: 0, duration_ms: 180000 };

function okPlayback() {
  return { sync: SYNC, stream: null, duration_ms: 180000 };
}

// минимальный стор: действию нужны только player, offline, audio и api
function makeStore(id: number) {
  let state: any = {};
  const set = (partial: any) => {
    const patch = typeof partial === 'function' ? partial(state) : partial;
    state = { ...state, ...patch };
  };
  const get = () => state;
  const slice = createPlayerSlice(set as any, get as any) as any;
  const track = { id, title: 'track', duration: 180000, source: 'soundcloud' };
  state = {
    ...slice,
    queue: { tracks: [track], currentIndex: 0, source: 'queue', originalTracks: null },
    player: {
      ...slice.player,
      currentTrack: track,
      audioTrackId: id,
      isAudioReady: true,
      isPlaying: true,
      position: 42,
      duration: 180,
      autoAdvancePending: true,
    },
    offline: { quality: 'best', cacheEnabled: true, autoSave: false, entries: {} },
    audio: { autoSpeed: 1, transition: 'off' },
  };
  return { get: () => state as any };
}

describe('переоткрытие оборванного потока', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    setLivePosition(0);
    vi.mocked(api.playChunked).mockResolvedValue(okPlayback());
    vi.mocked(api.seekAudio).mockResolvedValue(null);
    vi.mocked(api.setTrackDuration).mockResolvedValue(undefined);
    vi.mocked(api.stopAudio).mockResolvedValue(undefined);
    vi.mocked(api.trackSetPlaying).mockResolvedValue(undefined);
    vi.mocked(api.muteAudio).mockResolvedValue(undefined);
    vi.mocked(api.unmuteAudio).mockResolvedValue(undefined);
    vi.mocked(api.setVolume).mockResolvedValue(undefined);
    vi.mocked(api.trackSetPlaybackTarget).mockResolvedValue(undefined);
    vi.mocked(api.trackCancelChunked).mockResolvedValue(undefined);
    vi.mocked(api.trackRemoveTemp).mockResolvedValue(false);
    vi.mocked(api.trackMarkPlayed).mockResolvedValue(undefined);
    vi.mocked(api.prefetchCancelPending).mockResolvedValue(0);
    vi.mocked(api.clearQueuedNext).mockResolvedValue(undefined);
    vi.mocked(prefetchNextTrack).mockResolvedValue(false);
    vi.mocked(cachedAltId).mockReturnValue(null);
    vi.mocked(durationMismatch).mockReturnValue(false);
    vi.mocked(findAltUpload).mockResolvedValue(null);
    vi.mocked(findAltUploadWithin).mockResolvedValue(null);
    vi.mocked(isLocked).mockReturnValue(false);
    vi.mocked(isNoStream).mockReturnValue(false);
    vi.mocked(peekAltUpload).mockReturnValue(undefined);
    vi.mocked(speedRatioFor).mockReturnValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('после сбоя повторяет открытие, возвращает длительность и позицию', async () => {
    setLivePosition(42);
    const store = makeStore(101);
    vi.mocked(api.playChunked)
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(okPlayback());

    const pending = store.get().recoverStream(101);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toBe(true);

    expect(api.playChunked).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.playChunked).mock.calls[1][2]).toEqual(expect.any(Number));
    expect(api.seekAudio).toHaveBeenCalledWith(42);
    expect(api.setTrackDuration).toHaveBeenCalledWith(180000, 101);
    // длительность обязана вернуться в движок до seek, иначе duration unknown
    expect(vi.mocked(api.setTrackDuration).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(api.seekAudio).mock.invocationCallOrder[0]
    );
    expect(store.get().player).toMatchObject({
      isAudioReady: true,
      isPlaying: true,
      isLoading: false,
      position: 42,
      duration: 180,
      autoAdvancePending: false,
      pendingSeek: null,
    });
  });

  it('останавливается после исчерпания попыток, а не зацикливается', async () => {
    const store = makeStore(102);
    vi.mocked(api.playChunked).mockRejectedValue(new Error('network'));

    const pending = store.get().recoverStream(102);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toBe(false);

    expect(api.playChunked).toHaveBeenCalledTimes(2);
    expect(api.stopAudio).toHaveBeenCalledTimes(1);
    expect(api.trackSetPlaying).toHaveBeenCalledWith(null);
    expect(store.get().player).toMatchObject({
      isLoading: false,
      isAudioReady: false,
      isPlaying: false,
    });
  });

  it('для fmp4 из кэша с нулевой длительностью берет метаданные трека перед seek', async () => {
    setLivePosition(42);
    const store = makeStore(105);
    vi.mocked(api.playChunked).mockResolvedValue({
      sync: { ...SYNC, duration_ms: 0 },
      stream: null,
      duration_ms: null,
    });

    const pending = store.get().recoverStream(105);
    await expect(pending).resolves.toBe(true);

    expect(api.setTrackDuration).toHaveBeenCalledWith(180000, 105);
    expect(api.seekAudio).toHaveBeenCalledWith(42);
    expect(store.get().player).toMatchObject({ position: 42, isAudioReady: true, isLoading: false });
  });

  it('дедуплицирует одновременные вызовы и применяет seek, сделанный во время ожидания', async () => {
    const store = makeStore(103);
    let finish!: (value: ReturnType<typeof okPlayback>) => void;
    vi.mocked(api.playChunked).mockImplementationOnce(
      () => new Promise((resolve) => { finish = resolve; })
    );

    const first = store.get().recoverStream(103);
    const second = store.get().recoverStream(103);
    expect(api.playChunked).toHaveBeenCalledTimes(1);
    store.get().player.pendingSeek = 77;
    finish(okPlayback());

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(api.seekAudio).toHaveBeenCalledWith(77);
    expect(store.get().player).toMatchObject({ position: 77, pendingSeek: null });
  });

  it('после рестарта продолжает с живой позиции полосы, а не с последнего seek в сторе', async () => {
    const store = makeStore(106);
    await vi.advanceTimersByTimeAsync(10000);
    setLivePosition(88);
    Object.assign(store.get().player, {
      isAudioReady: false,
      isPlaying: false,
      pendingSeek: null,
      position: 42,
    });
    const playTrack = vi.fn().mockResolvedValue(undefined);
    store.get().playTrack = playTrack;

    await store.get().togglePlay();

    expect(store.get().player.pendingSeek).toBe(88);
    expect(playTrack).toHaveBeenCalledTimes(1);
  });

  it('на паузе синхронизирует позицию стора с движком для мини-плеера', async () => {
    const store = makeStore(107);
    await vi.advanceTimersByTimeAsync(20000);
    setLivePosition(100);
    vi.mocked(api.pauseAudio).mockResolvedValue(undefined);
    vi.mocked(api.getPosition).mockResolvedValue(83.74);

    await store.get().togglePlay();

    expect(api.pauseAudio).toHaveBeenCalledTimes(1);
    expect(store.get().player).toMatchObject({ isPlaying: false, position: 83.74 });
  });

  it('поздний ответ getPosition не откатывает позицию уже возобновлённого трека', async () => {
    const store = makeStore(108);
    await vi.advanceTimersByTimeAsync(30000);
    let finish!: (value: number) => void;
    vi.mocked(api.pauseAudio).mockResolvedValue(undefined);
    vi.mocked(api.getPosition).mockImplementation(
      () => new Promise<number>((resolve) => { finish = resolve; })
    );
    const pausing = store.get().togglePlay();
    await Promise.resolve();
    Object.assign(store.get().player, { isPlaying: true, position: 77 });
    finish(10);
    await pausing;
    expect(store.get().player.position).toBe(77);
  });

  it('запоздавший ответ старого потока не перебивает выбранный трек', async () => {
    const store = makeStore(104);
    let finish!: (value: ReturnType<typeof okPlayback>) => void;
    vi.mocked(api.playChunked).mockImplementationOnce(
      () => new Promise((resolve) => { finish = resolve; })
    );

    const pending = store.get().recoverStream(104);
    Object.assign(store.get().player, {
      audioTrackId: 999,
      currentTrack: { id: 999 },
      isLoading: false,
      position: 5,
    });
    finish(okPlayback());

    await expect(pending).resolves.toBe(true);
    expect(store.get().player.audioTrackId).toBe(999);
    expect(store.get().player.isLoading).toBe(false);
    expect(store.get().player.position).toBe(5);
    expect(api.seekAudio).not.toHaveBeenCalled();
    expect(api.setTrackDuration).not.toHaveBeenCalled();
  });
});

describe('копия после исчерпания ретраев playTrack', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    setLivePosition(0);
    vi.mocked(api.playChunked).mockResolvedValue(okPlayback());
    vi.mocked(api.seekAudio).mockResolvedValue(null);
    vi.mocked(api.setTrackDuration).mockResolvedValue(undefined);
    vi.mocked(api.stopAudio).mockResolvedValue(undefined);
    vi.mocked(api.trackSetPlaying).mockResolvedValue(undefined);
    vi.mocked(api.muteAudio).mockResolvedValue(undefined);
    vi.mocked(api.unmuteAudio).mockResolvedValue(undefined);
    vi.mocked(api.setVolume).mockResolvedValue(undefined);
    vi.mocked(api.trackSetPlaybackTarget).mockResolvedValue(undefined);
    vi.mocked(api.trackCancelChunked).mockResolvedValue(undefined);
    vi.mocked(api.trackRemoveTemp).mockResolvedValue(false);
    vi.mocked(api.trackMarkPlayed).mockResolvedValue(undefined);
    vi.mocked(api.prefetchCancelPending).mockResolvedValue(0);
    vi.mocked(api.clearQueuedNext).mockResolvedValue(undefined);
    vi.mocked(prefetchNextTrack).mockResolvedValue(false);
    vi.mocked(cachedAltId).mockReturnValue(null);
    vi.mocked(durationMismatch).mockReturnValue(false);
    vi.mocked(findAltUpload).mockResolvedValue(null);
    vi.mocked(findAltUploadWithin).mockResolvedValue(null);
    vi.mocked(isLocked).mockReturnValue(false);
    vi.mocked(isNoStream).mockReturnValue(false);
    vi.mocked(peekAltUpload).mockReturnValue(undefined);
    vi.mocked(speedRatioFor).mockReturnValue(null);
    vi.mocked(peekStreamAvailability).mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function withActions(store: ReturnType<typeof makeStore>) {
    const state = store.get();
    state.addTrackClick = vi.fn();
    state.recordListenEvent = vi.fn();
    state.addToHistory = vi.fn();
    state.setAutoSpeed = vi.fn();
    state.refreshCacheSizes = vi.fn();
    return store;
  }

  it('ищет копию после unavailable и играет её', async () => {
    const store = withActions(makeStore(9101));
    const original = { id: 9101, title: 'famous', duration: 81000, source: 'soundcloud' };
    const copy = { id: 9102, title: 'famous copy', duration: 81000, source: 'soundcloud' };
    const unavailable = Object.assign(
      new Error('все кандидаты soundcloud недоступны или недавно падали'),
      { code: 'unavailable' }
    );
    vi.mocked(api.playChunked).mockImplementation(async (id) => {
      if (id === 9101) throw unavailable;
      return okPlayback();
    });
    vi.mocked(findAltUpload).mockResolvedValue(copy as any);

    const pending = store.get().playTrack(original as any, [original as any], 0, 'search');
    await vi.advanceTimersByTimeAsync(5000);
    await pending;

    expect(vi.mocked(api.playChunked).mock.calls.map((call) => call[0])).toEqual([
      9101,
      9101,
      9101,
      9102,
    ]);
    expect(findAltUpload).toHaveBeenCalledWith(original);
    expect(store.get().player).toMatchObject({
      audioTrackId: 9102,
      isAudioReady: true,
      isPlaying: true,
      isLoading: false,
    });
  });

  it('изменение очереди снимает старый gapless queued_next', () => {
    const store = withActions(makeStore(9110));
    const current = store.get().player.currentTrack;
    const next = { ...current, id: 9119, title: 'next' };
    Object.assign(store.get().queue, {
      tracks: [current, next],
      currentIndex: 0,
      originalTracks: null,
    });

    store.get().clearQueue();

    expect(api.clearQueuedNext).toHaveBeenCalledTimes(1);
    expect(api.prefetchCancelPending).toHaveBeenCalledTimes(1);
  });

  it('repeat one меняет следующий трек и пересобирает прогрев', () => {
    const store = withActions(makeStore(9120));
    const current = store.get().player.currentTrack;
    const next = { ...current, id: 9121, title: 'next' };
    Object.assign(store.get().queue, {
      tracks: [current, next],
      currentIndex: 0,
      originalTracks: null,
    });

    store.get().setRepeat('one');

    expect(api.clearQueuedNext).toHaveBeenCalledTimes(1);
    expect(prefetchNextTrack).toHaveBeenCalledWith(
      current,
      expect.objectContaining({ quality: 'best' })
    );
  });

  it('без копии не скипает трек после сетевой ошибки', async () => {
    const store = withActions(makeStore(9111));
    const original = { id: 9111, title: 'track', duration: 180000, source: 'soundcloud' };
    const next = { id: 9112, title: 'next', duration: 180000, source: 'soundcloud' };
    vi.mocked(api.playChunked).mockRejectedValue(
      Object.assign(new Error('все кандидаты soundcloud недоступны или недавно падали'), {
        code: 'unavailable',
      })
    );

    const pending = store.get().playTrack(
      original as any,
      [original as any, next as any],
      0,
      'search'
    );
    await vi.advanceTimersByTimeAsync(5000);
    await pending;

    expect(vi.mocked(api.playChunked).mock.calls.map((call) => call[0])).toEqual([
      9111,
      9111,
      9111,
    ]);
    expect(findAltUpload).toHaveBeenCalledTimes(1);
    expect(store.get().player.currentTrack?.id).toBe(9111);
    expect(store.get().player.isLoading).toBe(false);
  });

  it('играет сохранённую копию без попытки открыть оригинал', async () => {
    const store = withActions(makeStore(9131));
    const original = { id: 9131, title: 'famous', duration: 81000, source: 'soundcloud' };
    vi.mocked(peekStreamAvailability).mockResolvedValue({
      stream: {
        status: 'unavailable',
        origin: null,
        protocol: null,
        preset: null,
        errorClass: 'drm',
        checkedAt: 1,
        validUntil: 9_999_999_999_999,
        lastError: null,
      },
      copy: {
        id: 9132,
        source: 'soundcloud',
        externalId: null,
        durationMs: 80900,
        speedRatio: null,
        checkedAt: 1,
        validUntil: 9_999_999_999_999,
      },
    });
    vi.mocked(api.playChunked).mockImplementation(async (id) => {
      if (id === 9132) return okPlayback();
      throw new Error('оригинал не должен открываться');
    });

    const pending = store.get().playTrack(original as any, [original as any], 0, 'search');
    await vi.advanceTimersByTimeAsync(50);
    await pending;

    expect(vi.mocked(api.playChunked).mock.calls.map((call) => call[0])).toEqual([9132]);
    expect(store.get().player).toMatchObject({
      audioTrackId: 9132,
      isAudioReady: true,
      isPlaying: true,
      isLoading: false,
    });
  });

  it('стартует трек после перезагрузки, когда audioTrackId ещё пуст', async () => {
    const store = withActions(makeStore(9121));
    const track = { id: 9121, title: 'track', duration: 180000, source: 'soundcloud' };
    const state = store.get();
    state.player = {
      ...state.player,
      audioTrackId: null,
      isAudioReady: false,
      isPlaying: false,
      isLoading: false,
      position: 0,
    };
    vi.mocked(api.playChunked).mockResolvedValue(okPlayback());

    const pending = store.get().playTrack(track as any, [track as any], 0, 'restore');
    await vi.advanceTimersByTimeAsync(50);
    await pending;

    expect(
      vi.mocked(api.playChunked).mock.calls.some((call) => call[0] === 9121)
    ).toBe(true);
    expect(store.get().player).toMatchObject({
      audioTrackId: 9121,
      isAudioReady: true,
      isPlaying: true,
      isLoading: false,
    });
  });
});
