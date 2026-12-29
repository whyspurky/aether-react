import { describe, expect, it } from 'vitest';
import {
  bufferGradient,
  bufferedAhead,
  getBufferedRanges,
  seedBufferedRanges,
  setBufferedRanges,
  slideBufferEnd,
  subscribeBufferedRanges,
} from './bufferProgress';

describe('bufferGradient', () => {
  it('пустой буфер не рисует слой', () => {
    expect(bufferGradient([])).toBe('');
  });

  it('сплошной участок от начала', () => {
    expect(bufferGradient([[0, 0.25]])).toBe(
      'linear-gradient(to right, var(--accent-primary) 0%, var(--accent-primary) 25%, transparent 25%, transparent 100%)'
    );
  });

  it('дырка между участками остается прозрачной', () => {
    expect(bufferGradient([[0.1, 0.2], [0.5, 1]])).toBe(
      'linear-gradient(to right, transparent 0%, transparent 10%, var(--accent-primary) 10%, var(--accent-primary) 20%, transparent 20%, transparent 50%, var(--accent-primary) 50%, var(--accent-primary) 100%)'
    );
  });

  it('выходит за края и пропускает пустые участки', () => {
    expect(bufferGradient([[-1, 1.5], [0.5, 0.5], [0.1, 0.2]])).toBe(
      'linear-gradient(to right, var(--accent-primary) 0%, var(--accent-primary) 100%)'
    );
  });
});

describe('bufferedAhead', () => {
  it('берет только один участок впереди позиции', () => {
    const ranges: [number, number][] = [[0, 0.3], [0.6, 0.75], [0.8, 1]];
    expect(bufferedAhead(ranges, 0.1)).toEqual([[0.1, 0.3]]);
    expect(bufferedAhead(ranges, 0.4)).toEqual([]);
    expect(bufferedAhead(ranges, 0.7)).toEqual([[0.7, 0.75]]);
    expect(bufferedAhead(ranges, 0.9)).toEqual([[0.9, 1]]);
  });

  it('скрывает буфер, который уже позади или далеко впереди', () => {
    const ranges: [number, number][] = [[0, 0.3], [0.8, 1]];
    expect(bufferedAhead(ranges, 0.4)).toEqual([]);
    expect(bufferedAhead(ranges, 1)).toEqual([]);
    expect(bufferedAhead([], 0.2)).toEqual([]);
  });

  it('приклеивает участок с небольшим расхождением seek', () => {
    expect(bufferedAhead([[0.504, 0.6]], 0.5)).toEqual([[0.5, 0.6]]);
    expect(bufferedAhead([[0.52, 0.6]], 0.5)).toEqual([]);
  });

  it('зажимает позицию в границы трека', () => {
    expect(bufferedAhead([[0, 0.3]], -1)).toEqual([[0, 0.3]]);
    expect(bufferedAhead([[0, 1]], 2)).toEqual([]);
  });
});

describe('slideBufferEnd', () => {
  it('сдвигает край плавно и сходится к цели', () => {
    let state = { value: 0, done: false };
    const first = slideBufferEnd(0, 1, 16);
    expect(first.value).toBeGreaterThan(0);
    expect(first.value).toBeLessThan(1);
    expect(first.done).toBe(false);
    for (let step = 0; step < 120 && !state.done; step++) {
      state = slideBufferEnd(state.value, 1, 16);
    }
    expect(state).toEqual({ value: 1, done: true });
  });

  it('ограничивает шаг после долгой паузы', () => {
    expect(slideBufferEnd(0, 1, 1000)).toEqual(slideBufferEnd(0, 1, 32));
  });

  it('сразу готов при нулевом шаге или совпадении', () => {
    expect(slideBufferEnd(0.4, 0.6, 0)).toEqual({ value: 0.6, done: true });
    expect(slideBufferEnd(0.6, 0.6, 16)).toEqual({ value: 0.6, done: true });
  });
});

describe('буфер по треку', () => {
  it('хранит участки отдельно для каждого id', () => {
    setBufferedRanges(101, [[0, 0.4]]);
    setBufferedRanges(102, [[0.7, 1]]);
    expect(getBufferedRanges(101)).toEqual([[0, 0.4]]);
    expect(getBufferedRanges(102)).toEqual([[0.7, 1]]);
    expect(getBufferedRanges(103)).toEqual([]);
    expect(getBufferedRanges(null)).toEqual([]);
  });

  it('будит подписчиков и отписывает их', () => {
    let calls = 0;
    const unsubscribe = subscribeBufferedRanges(() => {
      calls++;
    });
    setBufferedRanges(201, [[0, 0.5]]);
    expect(calls).toBe(1);
    unsubscribe();
    setBufferedRanges(201, [[0, 1]]);
    expect(calls).toBe(1);
  });

  it('восстанавливает буфер из rust, но не откатывает живые байты', () => {
    seedBufferedRanges(301, [[0, 0.4]]);
    expect(getBufferedRanges(301)).toEqual([[0, 0.4]]);
    seedBufferedRanges(301, [[0, 0.2]]);
    expect(getBufferedRanges(301)).toEqual([[0, 0.4]]);
    setBufferedRanges(301, [[0, 0.8]]);
    seedBufferedRanges(301, [[0, 0.5]]);
    expect(getBufferedRanges(301)).toEqual([[0, 0.8]]);
    seedBufferedRanges(302, []);
    expect(getBufferedRanges(302)).toEqual([]);
  });

  it('поздний снимок манифеста не перетирает живое пустое событие', () => {
    setBufferedRanges(303, []);
    seedBufferedRanges(303, [[0, 0.5]]);
    expect(getBufferedRanges(303)).toEqual([]);
  });
});
