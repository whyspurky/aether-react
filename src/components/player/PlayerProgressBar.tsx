import { useEffect, useLayoutEffect, useRef } from 'react';
import { formatSec } from '@lib/format';
import {
  bufferGradient,
  bufferedAhead,
  getBufferedRanges,
  slideBufferEnd,
  subscribeBufferedRanges,
} from '@lib/bufferProgress';
import { subscribeLivePosition } from '@lib/playbackPosition';

interface Props {
  trackRef: React.MutableRefObject<HTMLDivElement | null>;
  fillRef: React.MutableRefObject<HTMLDivElement | null>;
  knobRef: React.MutableRefObject<HTMLDivElement | null>;
  progressRef: React.MutableRefObject<number>;
  dragPosRef: React.MutableRefObject<number>;
  effectiveDuration: number;
  isPlaying: boolean;
  isDragging: boolean;
  trackId?: number | null;
  audioTrackId?: number | null;
  onMouseDown: (e: React.MouseEvent<HTMLDivElement>) => void;
  onSeek?: (pos: number) => void;
}

const KEY_STEP_SECS = 5;
// сброс полосы на смене трека: короткий отскок к нулю
const RESET_MS = 320;

export function PlayerProgressBar({
  trackRef,
  fillRef,
  knobRef,
  progressRef,
  dragPosRef,
  effectiveDuration,
  isPlaying,
  isDragging,
  trackId,
  audioTrackId,
  onMouseDown,
  onSeek,
}: Props) {
  const timeRef = useRef<HTMLSpanElement>(null);
  const sliderRef = useRef<HTMLDivElement>(null);
  const bufferRef = useRef<HTMLDivElement>(null);
  const fillAnimRef = useRef<{ start: number; to: number } | null>(null);
  // сброс на смене трека: полоса быстро отскакивает от прежней позиции к нулю
  const resetAnimRef = useRef<{ start: number; fromSecs: number; fromPct: number } | null>(null);
  const lastPosRef = useRef(0);
  const lastPctRef = useRef(0);
  const kickRef = useRef<() => void>(() => {});
  const durationRef = useRef(effectiveDuration);
  durationRef.current = effectiveDuration;
  // значения читаем через ref: цикл отрисовки не должен перезапускаться
  const liveRef = useRef({ isPlaying, isDragging });
  liveRef.current.isPlaying = isPlaying;
  liveRef.current.isDragging = isDragging;
  // события буфера приходят с id реально играющего файла, у копии он другой
  const bufferTrackIdRef = useRef<number | null | undefined>(null);
  bufferTrackIdRef.current = audioTrackId ?? trackId;

  useLayoutEffect(() => {
    let raf = 0;
    let timer = 0;
    let lastPct = -1;
    let lastSec = -1;
    let lastBuffer: string | null = null;
    let bufferAnimating = false;
    let shownEnd: number | null = null;
    let lastBufferAt = 0;
    let lastBufferTrackId: number | null | undefined;

    const draw = () => {
      const duration = durationRef.current;
      const dragging = liveRef.current.isDragging;
      const anim = fillAnimRef.current;
      const reset = resetAnimRef.current;
      let pos = dragging ? dragPosRef.current : progressRef.current;
      // процент отдельно от секунд: на смене трека длительность уже новая,
      // старая позиция вылезла бы за край полосы
      let pct = duration > 0 ? (pos / duration) * 100 : 0;
      if (reset && !dragging) {
        const t = Math.min(1, (performance.now() - reset.start) / RESET_MS);
        const k = Math.pow(1 - t, 3);
        pos = reset.fromSecs * k;
        pct = reset.fromPct * k;
        if (t >= 1) resetAnimRef.current = null;
      } else if (anim && !dragging) {
        const t = Math.min(1, (performance.now() - anim.start) / 220);
        pos = anim.to * t;
        pct = duration > 0 ? (pos / duration) * 100 : 0;
        if (t >= 1) fillAnimRef.current = null;
      }
      const bufferId = bufferTrackIdRef.current;
      const posFrac = Math.min(1, Math.max(0, duration > 0 ? pos / duration : 0));
      let end = shownEnd;
      if (end === null || bufferId !== lastBufferTrackId) {
        end = posFrac;
        lastBufferAt = 0;
        lastBufferTrackId = bufferId;
        lastBuffer = null;
      }
      const ahead = bufferedAhead(getBufferedRanges(bufferId), posFrac);
      let targetEnd = posFrac;
      if (ahead.length > 0) {
        targetEnd = ahead[0][1];
        // seek вперед в уже загруженный участок: не растим полосу с нуля,
        // сразу берем фактическую ширину буфера у новой позиции
        if (end < posFrac) end = targetEnd;
      } else if (end < posFrac) {
        end = posFrac;
      }
      const now = performance.now();
      const stepped = slideBufferEnd(
        end,
        targetEnd,
        lastBufferAt > 0 ? now - lastBufferAt : 16
      );
      shownEnd = stepped.value;
      bufferAnimating = !stepped.done;
      lastBufferAt = now;
      const shown: [number, number][] =
        shownEnd > posFrac ? [[posFrac, shownEnd]] : [];
      const gradient = bufferGradient(shown);
      if (gradient !== lastBuffer) {
        lastBuffer = gradient;
        if (bufferRef.current) bufferRef.current.style.backgroundImage = gradient;
      }
      lastPosRef.current = pos;
      lastPctRef.current = pct;

      // ширину двигаем только при реальном изменении, иначе каждый кадр в дрипе
      if (pct !== lastPct) {
        lastPct = pct;
        if (fillRef.current) fillRef.current.style.width = `${pct}%`;
        if (knobRef.current) knobRef.current.style.left = `${pct}%`;
      }

      const sec = Math.floor(pos);
      if (sec !== lastSec && timeRef.current) {
        lastSec = sec;
        timeRef.current.textContent = formatSec(pos);
        sliderRef.current?.setAttribute('aria-valuenow', String(sec));
      }
    };

    // на драге и на коротком выезде полосы кадры, при игре редкий опрос;
    // на паузе и в скрытом окне цикл спит до события
    let visible = !document.hidden;
    const loop = () => {
      draw();
      if (!visible) return;
      if (
        liveRef.current.isDragging ||
        fillAnimRef.current ||
        resetAnimRef.current ||
        bufferAnimating
      ) {
        raf = requestAnimationFrame(loop);
      } else if (liveRef.current.isPlaying) {
        timer = window.setTimeout(loop, 100);
      }
    };

    kickRef.current = () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      if (visible) loop();
    };

    const onVisibility = () => {
      visible = !document.hidden;
      if (visible) {
        kickRef.current();
      } else {
        cancelAnimationFrame(raf);
        window.clearTimeout(timer);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    loop();
    return () => {
      kickRef.current = () => {};
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [fillRef, knobRef, progressRef, dragPosRef]);

  // старт и снятие с паузы включают и выключают опрос; duration меняет процент без тика
  useEffect(() => {
    kickRef.current();
  }, [isPlaying, effectiveDuration]);

  // новый диапазон буфера или живая позиция будят цикл сразу, без ожидания таймера
  useEffect(() => subscribeBufferedRanges(() => kickRef.current()), []);
  useEffect(
    () =>
      subscribeLivePosition(() => {
        // при игре цикл и так опрашивает позицию; на паузе будим его только по изменению
        if (!liveRef.current.isPlaying) kickRef.current();
      }),
    []
  );

  // после смены трека полоса коротко отскакивает к нулю, первый показ целится
  // в живую позицию
  const lastTrackIdRef = useRef<number | null | undefined>(undefined);
  useLayoutEffect(() => {
    if (!trackId) return;
    // флаг монтирования не годится: strict mode прогоняет эффект дважды
    const changed =
      lastTrackIdRef.current !== undefined && lastTrackIdRef.current !== trackId;
    lastTrackIdRef.current = trackId;
    if (changed) {
      // застрявший выезд прошлого трека не должен перебить сброс
      fillAnimRef.current = null;
      resetAnimRef.current = {
        start: performance.now(),
        fromSecs: lastPosRef.current,
        fromPct: Math.min(100, lastPctRef.current),
      };
    } else {
      fillAnimRef.current = { start: performance.now(), to: progressRef.current };
    }
    kickRef.current();
  }, [trackId]);

  useEffect(() => {
    if (isDragging) {
      fillAnimRef.current = null;
      resetAnimRef.current = null;
    }
    // не ждем фоновый таймер 100/250 мс: первый кадр драга и отпускания сразу
    kickRef.current();
  }, [isDragging]);

  // оптимистичный seek из стора тоже должен менять полосу в ближайшем кадре
  const lastKickedProgressRef = useRef(progressRef.current);
  useEffect(() => {
    if (lastKickedProgressRef.current === progressRef.current) return;
    lastKickedProgressRef.current = progressRef.current;
    kickRef.current();
  });

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!onSeek || effectiveDuration <= 0) return;
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = progressRef.current + KEY_STEP_SECS;
    else if (e.key === 'ArrowLeft') next = progressRef.current - KEY_STEP_SECS;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = effectiveDuration;
    if (next === null) return;
    e.preventDefault();
    onSeek(Math.max(0, Math.min(effectiveDuration, next)));
  };

  return (
    <div
      ref={sliderRef}
      role="slider"
      tabIndex={0}
      aria-label="позиция трека"
      aria-valuemin={0}
      aria-valuemax={Math.floor(effectiveDuration)}
      aria-valuenow={0}
      onKeyDown={handleKeyDown}
      className="shrink-0 space-y-1 rounded outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
    >
      <div className="flex items-center justify-between text-sm text-text-tertiary">
        <span ref={timeRef} className="tabular-nums">0:00</span>
        {/* длительность может уточниться по файлу: крайний таймкод мягко проявляется */}
        <span
          key={Math.round(effectiveDuration * 10)}
          className="tabular-nums duration-appear"
        >
          {formatSec(effectiveDuration)}
        </span>
      </div>

      <div className="relative group flex h-2 items-center">
        <div
          className="absolute inset-0 -top-3 -bottom-3 cursor-pointer z-10"
          onMouseDown={onMouseDown}
        />
        <div
          ref={trackRef}
          className={`relative w-full rounded-full bg-[var(--accent-muted)] transition-[height] duration-150 ease-out ${
            isDragging ? 'h-[4px]' : 'h-[2px] group-hover:h-[4px]'
          }`}
        >
          <div
            ref={bufferRef}
            aria-hidden
            className="pointer-events-none absolute inset-0 rounded-full opacity-30"
          />
          <div
            ref={fillRef}
            className="absolute left-0 top-0 h-full rounded-full bg-[var(--accent-primary)]"
            style={{ width: '0%' }}
          />
          <div
            ref={knobRef}
            className={`absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full bg-[var(--accent-primary)] shadow-md pointer-events-none ${
              isDragging ? 'opacity-100 scale-110' : 'opacity-0 group-hover:opacity-100'
            }`}
            style={{
              left: '0%',
              transition: 'opacity 0.15s ease, transform 0.15s ease',
            }}
          />
        </div>
      </div>
    </div>
  );
}
