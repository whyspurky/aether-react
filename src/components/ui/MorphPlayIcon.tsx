import { useEffect, useMemo, useRef } from 'react';

// морф треугольника в две полоски, точки сняты с riff: у путей одинаковое число
// сегментов, поэтому форма считается простой интерполяцией опорных точек
const PLAY_1 = [
  3, 5.0329,
  3, 3.8783, 3.6336, 2.9361, 4.525, 2.4227,
  5.4163, 1.9093, 6.5655, 1.8248, 7.5966, 2.3855,
  11.8673, 4.7078, 16.1379, 7.0302, 20.4086, 9.3526,
  20.9391, 9.6411, 21.3369, 10.0441, 21.6022, 10.5044,
  21.8674, 10.9648, 22, 11.4824, 22, 12,
  22, 12.05, 21.9333, 12.15, 21.8, 12.15,
  20.5333, 12.15, 19.2667, 12.15, 18, 12.15,
  14, 12.15, 10, 12.15, 6, 12.15,
  5, 12.15, 4, 12.15, 3, 12.15,
  3, 9.7776, 3, 7.4053, 3, 5.0329,
];

const PLAY_2 = [
  3, 18.9671,
  3, 16.5947, 3, 14.2224, 3, 11.85,
  4, 11.85, 5, 11.85, 6, 11.85,
  10, 11.85, 14, 11.85, 18, 11.85,
  19.2667, 11.85, 20.5333, 11.85, 21.8, 11.85,
  21.9333, 11.85, 22, 11.95, 22, 12,
  22, 12.5176, 21.8674, 13.0352, 21.6022, 13.4956,
  21.3369, 13.9559, 20.9391, 14.3589, 20.4086, 14.6474,
  16.1379, 16.9698, 11.8673, 19.2922, 7.5966, 21.6145,
  6.5655, 22.1752, 5.4163, 22.0907, 4.525, 21.5773,
  3.6336, 21.0639, 3, 20.1217, 3, 18.9671,
];

const PAUSE_1 = [
  2, 6,
  2, 4.1144, 2, 3.1716, 2.5858, 2.5858,
  3.1716, 2, 4.1144, 2, 6, 2,
  10, 2, 14, 2, 18, 2,
  19.8856, 2, 20.8284, 2, 21.4142, 2.5858,
  22, 3.1716, 22, 4.1144, 22, 6,
  22, 7.8856, 22, 8.8284, 21.4142, 9.4142,
  20.8284, 10, 19.8856, 10, 18, 10,
  14, 10, 10, 10, 6, 10,
  4.1144, 10, 3.1716, 10, 2.5858, 9.4142,
  2, 8.8284, 2, 7.8856, 2, 6,
];

const PAUSE_2 = [
  2, 18,
  2, 16.1144, 2, 15.1716, 2.5858, 14.5858,
  3.1716, 14, 4.1144, 14, 6, 14,
  10, 14, 14, 14, 18, 14,
  19.8856, 14, 20.8284, 14, 21.4142, 14.5858,
  22, 15.1716, 22, 16.1144, 22, 18,
  22, 19.8856, 22, 20.8284, 21.4142, 21.4142,
  20.8284, 22, 19.8856, 22, 18, 22,
  14, 22, 10, 22, 6, 22,
  4.1144, 22, 3.1716, 22, 2.5858, 21.4142,
  2, 20.8284, 2, 19.8856, 2, 18,
];

const MORPH_MS = 250;
const MORPH_MIN_MS = 140;

// сглаживание как в riff: резкий старт, мягкий хвост
const ease = (t: number) => 1 - Math.pow(1 - t, 3.5);

function mixPath(from: number[], to: number[], t: number) {
  const point = (index: number) =>
    (from[index] + (to[index] - from[index]) * t).toFixed(2);
  let d = `M${point(0)} ${point(1)}`;
  for (let i = 2; i < 62; i += 6) {
    d += `C${point(i)} ${point(i + 1)} ${point(i + 2)} ${point(i + 3)} ${point(i + 4)} ${point(i + 5)}`;
  }
  return `${d}Z`;
}

function applyFrame(
  group: SVGGElement | null,
  first: SVGPathElement | null,
  second: SVGPathElement | null,
  progress: number
) {
  if (!group || !first || !second) return;
  first.setAttribute('d', mixPath(PLAY_1, PAUSE_1, progress));
  second.setAttribute('d', mixPath(PLAY_2, PAUSE_2, progress));
  // полоски паузы это те же фигуры, повернутые на 90 градусов
  group.setAttribute('transform', `rotate(${(progress * 90).toFixed(2)} 12 12)`);
}

// чистый морф без стора: motion приходит пропом, поэтому компонент годится и для мини-окна
export function MorphPlayIcon({
  playing,
  size = 18,
  motion = true,
}: {
  playing: boolean;
  size?: number;
  motion?: boolean;
}) {
  const groupRef = useRef<SVGGElement | null>(null);
  const firstRef = useRef<SVGPathElement | null>(null);
  const secondRef = useRef<SVGPathElement | null>(null);
  const progressRef = useRef(playing ? 1 : 0);
  const rafRef = useRef(0);
  // начальную форму считаем один раз: дальше путь ведем руками через refs
  const startRef = useRef(progressRef.current);
  const start = useMemo(
    () => ({
      first: mixPath(PLAY_1, PAUSE_1, startRef.current),
      second: mixPath(PLAY_2, PAUSE_2, startRef.current),
      angle: (startRef.current * 90).toFixed(2),
    }),
    []
  );

  useEffect(() => {
    const target = playing ? 1 : 0;
    const from = progressRef.current;
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    if (!motion || from === target) {
      progressRef.current = target;
      applyFrame(groupRef.current, firstRef.current, secondRef.current, target);
      return;
    }

    const duration = Math.max(MORPH_MIN_MS, Math.round(MORPH_MS * Math.abs(target - from)));
    let startedAt = 0;
    const step = (now: number) => {
      if (!startedAt) {
        startedAt = now;
        rafRef.current = requestAnimationFrame(step);
        return;
      }
      const raw = Math.min(1, (now - startedAt) / duration);
      const progress = from + (target - from) * ease(raw);
      progressRef.current = progress;
      applyFrame(groupRef.current, firstRef.current, secondRef.current, progress);
      if (raw < 1) {
        rafRef.current = requestAnimationFrame(step);
      } else {
        progressRef.current = target;
        applyFrame(groupRef.current, firstRef.current, secondRef.current, target);
        rafRef.current = 0;
      }
    };
    rafRef.current = requestAnimationFrame(step);
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    };
  }, [playing, motion]);

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden
      className="overflow-visible"
    >
      <g ref={groupRef} transform={`rotate(${start.angle} 12 12)`}>
        <path ref={firstRef} d={start.first} />
        <path ref={secondRef} d={start.second} />
      </g>
    </svg>
  );
}
