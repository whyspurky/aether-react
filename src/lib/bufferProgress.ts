// загруженные участки живого потока в долях длины трека: приходят из rust
// отдельным событием и живут до конца сессии, в persist не пишутся
export type BufferRange = [number, number];

const buffers = new Map<number, BufferRange[]>();
// треки, по которым уже пришло живое событие потока: снимок манифеста его не перетирает
const live = new Set<number>();
const listeners = new Set<() => void>();

export function subscribeBufferedRanges(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify(): void {
  for (const listener of listeners) listener();
}

export function setBufferedRanges(trackId: number, ranges: BufferRange[]): void {
  live.add(trackId);
  buffers.set(trackId, ranges);
  notify();
}

export function getBufferedRanges(trackId: number | null | undefined): BufferRange[] {
  if (trackId === null || trackId === undefined) return [];
  return buffers.get(trackId) ?? [];
}

// восстановленный из rust буфер заполняем только до первых живых событий:
// снимок манифеста не должен откатывать уже полученные байты
export function seedBufferedRanges(trackId: number, ranges: BufferRange[]): void {
  if (ranges.length === 0 || live.has(trackId)) return;
  const existing = buffers.get(trackId);
  if (existing && existing.length > 0) return;
  buffers.set(trackId, ranges);
  notify();
}

const percent = (value: number) => `${Math.round(value * 10000) / 100}%`;

// время playhead и байтовый offset seek могут чуть расходиться на VBR
const AHEAD_TOLERANCE = 0.005;

// одна полоса впереди текущей позиции: остальные острова параллельной
// загрузки не рисуем, иначе полоса растет из нескольких мест одновременно
export function bufferedAhead(
  ranges: BufferRange[],
  position: number
): BufferRange[] {
  const pos = Math.min(1, Math.max(0, position));
  for (const [rawFrom, rawTo] of ranges) {
    const from = Math.min(1, Math.max(0, rawFrom));
    const to = Math.min(1, Math.max(0, rawTo));
    if (!(to > pos)) continue;
    if (from > pos + AHEAD_TOLERANCE) return [];
    return [[pos, to]];
  }
  return [];
}

// быстрый подъезд края полосы к новой цели: не телепорт, но и не долгая анимация
const SLIDE_TAU_MS = 55;
const SLIDE_MAX_STEP_MS = 32;
const SLIDE_EPSILON = 0.0005;

export function slideBufferEnd(
  current: number,
  target: number,
  dtMs: number
): { value: number; done: boolean } {
  if (!(dtMs > 0) || current === target) return { value: target, done: true };
  const dt = Math.min(SLIDE_MAX_STEP_MS, dtMs);
  const next = current + (target - current) * (1 - Math.exp(-dt / SLIDE_TAU_MS));
  if (Math.abs(target - next) <= SLIDE_EPSILON) return { value: target, done: true };
  return { value: next, done: false };
}

// один слой с жёсткими остановками: залитые участки видны, дырки прозрачны
export function bufferGradient(ranges: BufferRange[]): string {
  const stops: string[] = [];
  let cursor = 0;
  for (const [rawFrom, rawTo] of ranges) {
    const from = Math.max(cursor, Math.min(1, Math.max(0, rawFrom)));
    const to = Math.min(1, Math.max(0, rawTo));
    if (!(to > from)) continue;
    if (from > cursor) {
      stops.push(`transparent ${percent(cursor)}`, `transparent ${percent(from)}`);
    }
    stops.push(
      `var(--accent-primary) ${percent(from)}`,
      `var(--accent-primary) ${percent(to)}`
    );
    cursor = to;
  }
  if (stops.length === 0) return '';
  if (cursor < 1) {
    stops.push(`transparent ${percent(cursor)}`, `transparent 100%`);
  }
  return `linear-gradient(to right, ${stops.join(', ')})`;
}
