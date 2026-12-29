import { describe, expect, it } from 'vitest';
import { deriveAccent, parseColor, toCss } from './color';

describe('parseColor', () => {
  it('читает современный синтаксис hsl через пробел', () => {
    expect(parseColor('hsl(210 40% 60%)')).toEqual({ h: 210, s: 40, l: 60, a: 1 });
    expect(parseColor('hsl(210 40% 60% / 0.5)')).toEqual({ h: 210, s: 40, l: 60, a: 0.5 });
  });

  it('читает старый синтаксис через запятую', () => {
    expect(parseColor('hsla(210, 40%, 60%, 0.5)')).toEqual({ h: 210, s: 40, l: 60, a: 0.5 });
  });

  it('переживает круг toCss и parseColor', () => {
    const color = { h: 20, s: 70, l: 55, a: 0.4 };
    expect(parseColor(toCss(color))).toEqual(color);
  });
});

describe('deriveAccent', () => {
  it('разные цвета дают разные акценты', () => {
    const red = deriveAccent('hsl(0 80% 55%)').primary;
    const blue = deriveAccent('hsl(220 80% 55%)').primary;
    expect(red).not.toBe(blue);
    expect(parseColor(red)?.h).toBe(0);
    expect(parseColor(blue)?.h).toBe(220);
  });
});
