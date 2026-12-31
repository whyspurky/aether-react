import { describe, expect, it } from 'vitest';
import {
  arePotentialDuplicates,
  dedupBigrams,
  diceCoefficient,
  findDuplicateGroups,
  levenshtein,
  normalizeDedupText,
  titleSimilarity,
  type DedupCandidate,
} from './dedup';

function candidate(id: string, title: string, artist: string, durationMs: number): DedupCandidate {
  return { id, title, artist, durationMs };
}

describe('dedup normalization and similarity', () => {
  it('normalizes case, ё, punctuation and whitespace', () => {
    expect(normalizeDedupText('  Ёлка — Песня!  ')).toBe('елка песня');
    expect(normalizeDedupText('Artist_Name  (Live)')).toBe('artist name live');
  });

  it('counts bigrams and levenshtein distance', () => {
    expect(diceCoefficient('night', 'night')).toBe(1);
    expect(diceCoefficient('night', '')).toBe(0);
    expect(dedupBigrams('a').size).toBe(1);
    expect(levenshtein('kitten', 'sitting')).toBe(3);
    expect(levenshtein('', 'abc')).toBe(3);
    expect(levenshtein('same', 'same')).toBe(0);
  });

  it('uses max of dice and normalized levenshtein for titles', () => {
    expect(titleSimilarity('Hello, World!', 'hello world')).toBe(1);
    expect(titleSimilarity('abcdefghijkl', 'abcdefghijxx')).toBeCloseTo(10 / 12, 5);
    expect(titleSimilarity('abcdefghijklm', 'abcdefghijklx')).toBeCloseTo(12 / 13, 5);
  });
});

describe('dedup thresholds', () => {
  const base = 'abcdefghijkl';
  const near = 'abcdefghijxx';
  const strongBase = 'abcdefghijklm';
  const strongNear = 'abcdefghijklx';

  it('requires same artist, title >=0.82 and duration <=4s for the weak match', () => {
    const a = candidate('a', base, 'Artist', 200_000);
    expect(arePotentialDuplicates(a, candidate('b', near, 'artist', 204_000))).toBe(true);
    expect(arePotentialDuplicates(a, candidate('b', near, 'artist', 204_001))).toBe(false);
    expect(arePotentialDuplicates(a, candidate('b', near, 'Other', 200_000))).toBe(false);
  });

  it('accepts strong title >=0.92 and duration <=2.5s even for another artist', () => {
    const a = candidate('a', strongBase, 'Artist', 200_000);
    expect(arePotentialDuplicates(a, candidate('b', strongNear, 'Other', 202_500))).toBe(true);
    expect(arePotentialDuplicates(a, candidate('b', strongNear, 'Other', 202_501))).toBe(false);
    expect(arePotentialDuplicates(a, candidate('b', strongBase, 'Other', 202_501))).toBe(false);
  });

  it('skips pairs with unknown duration or different title prefix', () => {
    expect(arePotentialDuplicates(candidate('a', base, 'Artist', 0), candidate('b', near, 'Artist', 200_000))).toBe(false);
    expect(arePotentialDuplicates(candidate('a', base, 'Artist', 200_000), candidate('b', base, 'Artist', 0))).toBe(false);
    expect(arePotentialDuplicates(candidate('a', 'abcdefghijkl', 'Artist', 200_000), candidate('b', 'xbcdefghijkl', 'Artist', 200_000))).toBe(false);
  });
});

describe('dup groups', () => {
  it('merges chains with union-find and keeps the first occurrence', () => {
    const items = [
      candidate('first', 'abcdefghijkl', 'Artist', 200_000),
      candidate('second', 'abcdefghijxx', 'Artist', 202_000),
      candidate('third', 'abcdefghijyy', 'Artist', 201_500),
      candidate('other', 'zzz completely other', 'Artist', 200_000),
      candidate('nodur', 'abcdefghijkl', 'Artist', 0),
    ];
    const groups = findDuplicateGroups(items);
    expect(groups).toEqual([{ keepId: 'first', ids: ['first', 'second', 'third'] }]);
  });

  it('works for strong title duplicates across artists and returns no groups for unique tracks', () => {
    const groups = findDuplicateGroups([
      candidate('a', 'abcdefghijklm', 'One', 200_000),
      candidate('b', 'abcdefghijklx', 'Two', 202_000),
      candidate('c', 'unique title', 'Three', 100_000),
    ]);
    expect(groups).toEqual([{ keepId: 'a', ids: ['a', 'b'] }]);
    expect(findDuplicateGroups([candidate('c', 'unique title', 'Three', 100_000)])).toEqual([]);
  });
});
