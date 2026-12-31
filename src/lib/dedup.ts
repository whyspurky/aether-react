import type { Track } from '@store/types';

// дедупликатор локальных треков: одинаковый артист и близкое название
// при близкой длительности считаются одной записью; группы строит union-find

export const SAME_ARTIST_TITLE_MIN = 0.82;
export const SAME_ARTIST_DURATION_MS = 4000;
export const STRONG_TITLE_MIN = 0.92;
export const STRONG_TITLE_DURATION_MS = 2500;

export interface DedupCandidate {
  id: string;
  title: string;
  artist: string;
  durationMs: number;
}

export interface DuplicateGroup {
  keepId: string;
  ids: string[];
}

export function toDedupCandidate(track: Track): DedupCandidate {
  return {
    id: String(track.id),
    title: track.title ?? '',
    artist: track.user?.username ?? '',
    durationMs: Math.max(0, Math.round(track.duration ?? 0)),
  };
}

export function normalizeDedupText(value: string): string {
  return value
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function dedupBigrams(normalized: string): Map<string, number> {
  const compact = normalized.replace(/\s+/g, '');
  const grams = new Map<string, number>();
  if (compact.length === 0) return grams;
  if (compact.length === 1) {
    grams.set(compact, 1);
    return grams;
  }
  for (let i = 0; i < compact.length - 1; i += 1) {
    const gram = compact.slice(i, i + 2);
    grams.set(gram, (grams.get(gram) ?? 0) + 1);
  }
  return grams;
}

export function diceCoefficient(left: string, right: string): number {
  const a = dedupBigrams(left);
  const b = dedupBigrams(right);
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let common = 0;
  let totalA = 0;
  let totalB = 0;
  for (const count of a.values()) totalA += count;
  for (const count of b.values()) totalB += count;
  for (const [gram, count] of a) {
    common += Math.min(count, b.get(gram) ?? 0);
  }
  return (2 * common) / (totalA + totalB);
}

export function levenshtein(left: string, right: string): number {
  if (left === right) return 0;
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  const current = new Array<number>(right.length + 1).fill(0);
  for (let i = 1; i <= left.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    for (let j = 0; j <= right.length; j += 1) previous[j] = current[j];
  }
  return previous[right.length];
}

export function titleSimilarity(left: string, right: string): number {
  const a = normalizeDedupText(left);
  const b = normalizeDedupText(right);
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  const lev = 1 - levenshtein(a, b) / Math.max(a.length, b.length);
  return Math.max(lev, diceCoefficient(a, b));
}

function artistKey(value: string): string {
  return normalizeDedupText(value);
}

function titlePrefix(value: string): string {
  const normalized = normalizeDedupText(value);
  return normalized.slice(0, 3);
}

// предфильтр: сравниваем только записи с общим префиксом названия,
// иначе полный перебор 20 тысяч строк слишком дорогой
export function arePotentialDuplicates(left: DedupCandidate, right: DedupCandidate): boolean {
  if (left.durationMs <= 0 || right.durationMs <= 0) return false;
  if (titlePrefix(left.title) !== titlePrefix(right.title)) return false;
  const durationDiff = Math.abs(left.durationMs - right.durationMs);
  if (durationDiff > SAME_ARTIST_DURATION_MS) return false;
  const titleScore = titleSimilarity(left.title, right.title);
  if (titleScore >= STRONG_TITLE_MIN && durationDiff <= STRONG_TITLE_DURATION_MS) {
    return true;
  }
  return (
    artistKey(left.artist) !== '' &&
    artistKey(left.artist) === artistKey(right.artist) &&
    titleScore >= SAME_ARTIST_TITLE_MIN &&
    durationDiff <= SAME_ARTIST_DURATION_MS
  );
}

class UnionFind {
  private parent: number[];
  private rank: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, index) => index);
    this.rank = new Array<number>(size).fill(0);
  }

  find(index: number): number {
    let root = index;
    while (this.parent[root] !== root) root = this.parent[root];
    let current = index;
    while (this.parent[current] !== current) {
      const next = this.parent[current];
      this.parent[current] = root;
      current = next;
    }
    return root;
  }

  union(left: number, right: number): void {
    const a = this.find(left);
    const b = this.find(right);
    if (a === b) return;
    if (this.rank[a] < this.rank[b]) this.parent[a] = b;
    else if (this.rank[a] > this.rank[b]) this.parent[b] = a;
    else {
      this.parent[b] = a;
      this.rank[a] += 1;
    }
  }
}

// возвращает группы дубликатов, keepId это первая по порядку записи;
// удаление и подтверждение остаются за ui
export function findDuplicateGroups(candidates: DedupCandidate[]): DuplicateGroup[] {
  const uf = new UnionFind(candidates.length);
  const buckets = new Map<string, number[]>();
  candidates.forEach((candidate, index) => {
    if (candidate.durationMs <= 0) return;
    const key = titlePrefix(candidate.title);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(index);
    else buckets.set(key, [index]);
  });

  for (const indices of buckets.values()) {
    for (let i = 0; i < indices.length; i += 1) {
      for (let j = i + 1; j < indices.length; j += 1) {
        const left = candidates[indices[i]];
        const right = candidates[indices[j]];
        if (arePotentialDuplicates(left, right)) uf.union(indices[i], indices[j]);
      }
    }
  }

  const groups = new Map<number, number[]>();
  candidates.forEach((_, index) => {
    const root = uf.find(index);
    const group = groups.get(root);
    if (group) group.push(index);
    else groups.set(root, [index]);
  });

  return [...groups.values()]
    .filter((indices) => indices.length > 1)
    .map((indices) => {
      const sorted = [...indices].sort((a, b) => a - b);
      return {
        keepId: candidates[sorted[0]].id,
        ids: sorted.map((index) => candidates[index].id),
      };
    })
    .sort((a, b) => candidates.findIndex((item) => item.id === a.ids[0]) - candidates.findIndex((item) => item.id === b.ids[0]));
}
