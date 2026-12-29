import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  warm: vi.fn(),
  toAsset: vi.fn((path: string) => `asset://${path}`),
}));

vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: mocks.toAsset }));
vi.mock('@lib/api', () => ({
  api: { coverCacheGet: mocks.get, coverCacheWarm: mocks.warm },
}));

async function loadHook() {
  vi.resetModules();
  return await import('./useCachedCover');
}

describe('useCachedCover', () => {
  beforeEach(() => {
    mocks.get.mockReset();
    mocks.warm.mockReset();
  });

  it('при промахе не качает обложку до показа', async () => {
    mocks.get.mockResolvedValue(null);
    const { useCachedCover } = await loadHook();
    const { result, unmount } = renderHook(() =>
      useCachedCover('https://i1.sndcdn.com/artworks-test-t120x120.jpg')
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.warm).not.toHaveBeenCalled();
    expect(result.current).toBeNull();
    unmount();
  });

  it('показывает локальную копию с диска и не качает ее заново', async () => {
    mocks.get.mockResolvedValue('/covers/test.jpg');
    const { useCachedCover } = await loadHook();
    const { result, unmount } = renderHook(() =>
      useCachedCover('https://i1.sndcdn.com/artworks-disk-t120x120.jpg')
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBe('asset:///covers/test.jpg');
    expect(mocks.warm).not.toHaveBeenCalled();
    unmount();
  });

  it('не проверяет через rust уже локальный asset url', async () => {
    const { useCachedCover } = await loadHook();
    const { result, unmount } = renderHook(() =>
      useCachedCover('http://asset.localhost/covers/local.jpg')
    );
    expect(result.current).toBeNull();
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.warm).not.toHaveBeenCalled();
    unmount();
  });

  it('делит один ipc между одинаковыми обложками и помнит диск', async () => {
    let resolve: (path: string | null) => void = () => {};
    mocks.get.mockImplementation(
      () => new Promise<string | null>((done) => (resolve = done))
    );
    const { useCachedCover } = await loadHook();
    const url = 'https://i1.sndcdn.com/artworks-shared-t120x120.jpg';
    const first = renderHook(() => useCachedCover(url));
    const second = renderHook(() => useCachedCover(url));

    expect(mocks.get).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolve('/covers/shared.jpg');
      await Promise.resolve();
    });
    expect(first.result.current).toBe('asset:///covers/shared.jpg');
    expect(second.result.current).toBe('asset:///covers/shared.jpg');
    first.unmount();
    second.unmount();

    const again = renderHook(() => useCachedCover(url));
    expect(again.result.current).toBe('asset:///covers/shared.jpg');
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.warm).not.toHaveBeenCalled();
    again.unmount();
  });

  it('warmCover после показа обновляет локальную копию', async () => {
    mocks.get.mockResolvedValue(null);
    let resolve: (path: string | null) => void = () => {};
    mocks.warm.mockImplementation(
      () => new Promise<string | null>((done) => (resolve = done))
    );
    const { useCachedCover, warmCover } = await loadHook();
    const url = 'https://i1.sndcdn.com/artworks-warm-t120x120.jpg';
    const { result, unmount } = renderHook(() => useCachedCover(url));

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toBeNull();
    act(() => warmCover(url));
    expect(mocks.warm).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolve('/covers/warm.jpg');
      await Promise.resolve();
    });
    expect(result.current).toBe('asset:///covers/warm.jpg');
    unmount();
  });
});
