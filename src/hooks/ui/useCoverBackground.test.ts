import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  local: { current: null as string | null },
}));

vi.mock('@store/store', () => ({
  useStore: (pick: (state: { perf: { coverQuality: string } }) => unknown) =>
    pick({ perf: { coverQuality: 't500x500' } }),
}));
vi.mock('@hooks/ui/useCachedCover', () => ({
  useCachedCover: () => mocks.local.current,
}));

import { useCoverBackground } from './useCoverBackground';

class FakeImage {
  static instances: FakeImage[] = [];
  src = '';
  decoding = '';
  crossOrigin: string | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  naturalWidth = 500;
  naturalHeight = 500;

  constructor() {
    FakeImage.instances.push(this);
  }
}

const REMOTE = 'https://i1.sndcdn.com/artworks-test-large.jpg';
const LOCAL = 'http://asset.localhost/covers/test.jpg';

describe('useCoverBackground', () => {
  beforeEach(() => {
    mocks.local.current = null;
    FakeImage.instances = [];
    vi.stubGlobal('Image', FakeImage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ставит локальную копию первым кандидатом фонового слоя', () => {
    mocks.local.current = LOCAL;
    const { result } = renderHook(() => useCoverBackground(REMOTE, 320, false));
    const image = FakeImage.instances[0];
    expect(image.src).toBe(LOCAL);
    act(() => image.onload?.());
    expect(result.current.current?.url).toBe(LOCAL);
  });

  it('перезапускает загрузку, когда локальная копия появилась позже', () => {
    const { result, rerender } = renderHook(() =>
      useCoverBackground(REMOTE, 320, false)
    );
    expect(FakeImage.instances[0].src).toBe(
      'https://i1.sndcdn.com/artworks-test-t500x500.jpg'
    );

    mocks.local.current = LOCAL;
    rerender();
    const localImage = FakeImage.instances[FakeImage.instances.length - 1];
    expect(localImage.src).toBe(LOCAL);
    act(() => localImage.onload?.());
    expect(result.current.current?.url).toBe(LOCAL);
  });
});
