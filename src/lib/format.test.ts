import { describe, it, expect } from 'vitest';
import { formatSec, formatMs } from './format';

describe('formatSec', () => {
  it('округляет вниз и добивает секунды нулем', () => {
    expect(formatSec(0)).toBe('0:00');
    expect(formatSec(65)).toBe('1:05');
    expect(formatSec(3599.9)).toBe('59:59');
  });

  it('на мусоре не падает и не печатает NaN', () => {
    expect(formatSec(NaN)).toBe('0:00');
    expect(formatSec(undefined as unknown as number)).toBe('0:00');
  });
});

describe('formatMs', () => {
  it('переводит миллисекунды в то же представление', () => {
    expect(formatMs(65_000)).toBe('1:05');
  });
});
