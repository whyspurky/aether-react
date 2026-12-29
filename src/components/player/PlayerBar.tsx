import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '@components/ui/Icon';
import { Artwork } from '@components/ui/Artwork';
import { CrossfadeCover } from '@components/ui/CrossfadeCover';
import { PlayPauseGlyph } from '@components/ui/PlayPauseGlyph';
import { LikeButton } from '@components/ui/LikeButton';
import { StoreVolumeControl } from './VolumeControl';
import { SleepTimerControl } from './SleepTimerControl';
import { useHoldZoom } from '@components/ui/HoldZoom';
import { useQueueDrawer } from '@store/queueDrawer';
import { MarqueeText } from '../track/AnimatedTrackInfo';
import { useStore } from '@store/store';
import { api } from '@lib/api';
import { useLocation, useNavigate } from 'react-router-dom';
import { usePlayerProgress } from '@hooks/player/usePlayerProgress';
import { useSeekDrag } from '@hooks/player/useSeekDrag';
import { useDisplayTrack } from '@hooks/player/useDisplayTrack';
import { useTransitionOverlay } from '@hooks/player/useTransitionOverlay';
import { isInstantTrackSwap } from '@lib/instantTrackSwap';
import { formatSec } from '@lib/format';
import {
  bufferGradient,
  bufferedAhead,
  getBufferedRanges,
  slideBufferEnd,
  subscribeBufferedRanges,
} from '@lib/bufferProgress';
import { subscribeLivePosition } from '@lib/playbackPosition';
import { useCoverShapeClass } from '@lib/coverShape';
import { UserAvatar } from '@components/ui/UserAvatar';
import type { Track } from '@store/types';
import type { PlayerVariant } from '@store/slices/appearance';

const MAX_VOLUME_WIDTH = 104;
const MIN_VOLUME_WIDTH = 104;
const MIN_LEFT_WIDTH = 150;
const INITIAL_LEFT_WIDTH = 200;
const CONTROLS_GAP_PX = 24;
// сброс полосы на смене трека: короткий отскок к нулю
const RESET_MS = 320;
const MIN_INFO_WIDTH = 140;
const INITIAL_INFO_WIDTH = 220;
// обложка 52 + три gap по 8 + сердечко 28 + троеточие 32
const LEFT_FIXED_WIDTH = 52 + 24 + 28 + 32;

export function PlayerBar({ variant = 'full' }: { variant?: PlayerVariant }) {
  const queueOpen = useQueueDrawer((s) => s.open);
  const toggleQueue = useQueueDrawer((s) => s.toggle);
  const navigate = useNavigate();
  const playerPage = useLocation().pathname === '/player';
  const playerButtons = useStore((s) => s.appearance.layout.playerButtons);
  const showButton = (id: string) => playerButtons.includes(id);
  const mini = useStore((s) => s.appearance.mini);
  const coverShape = useCoverShapeClass();
  const inlineProgress = mini.progress === 'inline';
  const compact = variant !== 'full';
  const progressOnly = variant === 'progress';
  const currentTrack = useStore((s) => s.player.currentTrack);
  const audioTrackId = useStore((s) => s.player.audioTrackId);
  const { overlay, animating } = useTransitionOverlay();
  // текст как на странице плеера: база держит уходящий трек, входящий идет своим слоем
  const { displayTrack, isChanging: isTrackChanging } = useDisplayTrack(currentTrack);
  const incomingTrack = overlay?.track ?? (isTrackChanging ? currentTrack : null);
  const infoTrack = overlay?.track ?? currentTrack;
  const isPlaying = useStore((s) => s.player.isPlaying);
  const duration = useStore((s) => s.player.duration);
  const isLoading = useStore((s) => s.player.isLoading);
  const isBuffering = useStore((s) => s.player.isBuffering);
  const isAudioReady = useStore((s) => s.player.isAudioReady);
  const shuffle = useStore((s) => s.player.shuffle);
  const repeat = useStore((s) => s.player.repeat);
  const togglePlay = useStore((s) => s.togglePlay);
  const nextTrack = useStore((s) => s.nextTrack);
  const prevTrack = useStore((s) => s.prevTrack);
  const setShuffle = useStore((s) => s.setShuffle);
  const setRepeat = useStore((s) => s.setRepeat);
  const favorites = useStore((s) => s.library.favorites);
  const addToFavorites = useStore((s) => s.addToFavorites);
  const removeFromFavorites = useStore((s) => s.removeFromFavorites);

  const barRef = useRef<HTMLDivElement | null>(null);
  const fillRef = useRef<HTMLDivElement | null>(null);
  const bufferRef = useRef<HTMLDivElement | null>(null);
  const repeatRef = useRef<HTMLButtonElement | null>(null);
  const volIconRef = useRef<HTMLDivElement | null>(null);
  const shuffleRef = useRef<HTMLButtonElement | null>(null);
  const leftBlockRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const curTimeRef = useRef<HTMLSpanElement | null>(null);

  const [leftMaxWidth, setLeftMaxWidth] = useState(INITIAL_LEFT_WIDTH);
  const [volumeMaxWidth, setVolumeMaxWidth] = useState(MAX_VOLUME_WIDTH);
  const [infoWidth, setInfoWidth] = useState(INITIAL_INFO_WIDTH);
  const titleMeasureRef = useRef<HTMLSpanElement | null>(null);
  const artistMeasureRef = useRef<HTMLSpanElement | null>(null);

  const effectiveDuration = duration > 0
    ? duration
    : (currentTrack?.duration ? currentTrack.duration / 1000 : 0);

  const durationRef = useRef(effectiveDuration);
  durationRef.current = effectiveDuration;

  const { isDragging, dragPosRef, handleMouseDown } = useSeekDrag({
    trackRef: barRef,
    effectiveDuration,
    onSeek: (pos) => {
      seekTo(pos);
      useStore.getState().setPosition(pos);
      void api.savePosition(pos, currentTrack?.id ?? null);
    },
  });

  const { progressRef, seekTo } = usePlayerProgress({
    currentTrackId: currentTrack?.id,
    isPlaying,
    isLoading,
    isAudioReady,
    duration,
    isDragging,
    onTrackEnd: () => {
      useStore.getState().nextTrack();
    },
    enabled: !playerPage,
  });

  const handleBarKeyDown = (e: React.KeyboardEvent) => {
    if (!effectiveDuration) return;
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = progressRef.current + 5;
    else if (e.key === 'ArrowLeft') next = progressRef.current - 5;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = effectiveDuration;
    if (next === null) return;
    e.preventDefault();
    const pos = Math.max(0, Math.min(effectiveDuration, next));
    seekTo(pos);
    useStore.getState().setPosition(pos);
    void api.savePosition(pos, currentTrack?.id ?? null);
  };

  // в цикле отрисовки читаем через ref, чтобы он не перезапускался на каждый рендер
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const isDraggingRef = useRef(isDragging);
  isDraggingRef.current = isDragging;
  const fillAnimRef = useRef<{ start: number; to: number } | null>(null);
  // сброс на смене трека: полоса быстро отскакивает от прежней позиции к нулю
  const resetAnimRef = useRef<{ start: number; fromSecs: number; fromPct: number } | null>(null);
  const lastPosRef = useRef(0);
  const lastPctRef = useRef(0);
  const kickRef = useRef<() => void>(() => {});
  // события буфера приходят с id реально играющего файла, у копии он другой
  const bufferTrackIdRef = useRef<number | null | undefined>(null);
  bufferTrackIdRef.current = audioTrackId ?? currentTrack?.id;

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
      const d = durationRef.current;
      const anim = fillAnimRef.current;
      const reset = resetAnimRef.current;
      let pos = isDraggingRef.current ? dragPosRef.current : progressRef.current;
      // процент считаем отдельно от секунд: на смене трека длительность уже
      // новая, и старая позиция вылезла бы за край полосы
      let pct = d > 0 ? (pos / d) * 100 : 0;
      if (reset && !isDraggingRef.current) {
        const t = Math.min(1, (performance.now() - reset.start) / RESET_MS);
        const k = Math.pow(1 - t, 3);
        pos = reset.fromSecs * k;
        pct = reset.fromPct * k;
        if (t >= 1) resetAnimRef.current = null;
      } else if (anim && !isDraggingRef.current) {
        const t = Math.min(1, (performance.now() - anim.start) / 220);
        pos = anim.to * t;
        pct = d > 0 ? (pos / d) * 100 : 0;
        if (t >= 1) fillAnimRef.current = null;
      }
      const bufferId = bufferTrackIdRef.current;
      const posFrac = Math.min(1, Math.max(0, d > 0 ? pos / d : 0));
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
      // подпись времени обновляем до раннего выхода: после пересборки
      // разметки она иначе застревает на нуле
      const sec = Math.floor(pos);
      if (sec !== lastSec) {
        lastSec = sec;
        if (curTimeRef.current) curTimeRef.current.textContent = formatSec(pos);
      }
      if (pct === lastPct) return;
      lastPct = pct;
      if (fillRef.current) fillRef.current.style.width = `${pct}%`;
      barRef.current?.setAttribute('aria-valuenow', String(Math.round(pos)));
    };

    // на драге и на коротком выезде полосы кадр каждый кадр,
    // при игре редкий опрос; на паузе и в скрытом окне цикл спит до события
    let visible = !document.hidden;
    const loop = () => {
      draw();
      if (!visible) return;
      if (
        isDraggingRef.current ||
        fillAnimRef.current ||
        resetAnimRef.current ||
        bufferAnimating
      ) {
        raf = requestAnimationFrame(loop);
      } else if (isPlayingRef.current) {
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
  }, [progressRef, dragPosRef]);

  // старт и снятие с паузы включают и выключают опрос; duration меняет процент без тика
  useEffect(() => {
    kickRef.current();
  }, [isPlaying, duration]);

  // новый диапазон буфера или живая позиция будят цикл сразу, без ожидания таймера
  useEffect(() => subscribeBufferedRanges(() => kickRef.current()), []);
  useEffect(
    () =>
      subscribeLivePosition(() => {
        // при игре цикл и так опрашивает позицию; на паузе будим его только по изменению
        if (!isPlayingRef.current) kickRef.current();
      }),
    []
  );

  // после смены трека полоса коротко отскакивает к нулю от прежней позиции,
  // а первый показ целится в живую позицию
  const lastTrackIdRef = useRef<number | null | undefined>(undefined);
  useLayoutEffect(() => {
    if (!currentTrack) return;
    // флаг монтирования нельзя: strict mode прогоняет эффект дважды
    const changed =
      lastTrackIdRef.current !== undefined && lastTrackIdRef.current !== currentTrack.id;
    lastTrackIdRef.current = currentTrack.id;
    if (changed) {
      // застрявший выезд прошлого трека не должен перебить сброс
      fillAnimRef.current = null;
      resetAnimRef.current = {
        start: performance.now(),
        fromSecs: lastPosRef.current,
        fromPct: Math.min(100, lastPctRef.current),
      };
    } else {
      fillAnimRef.current = {
        start: performance.now(),
        to: progressRef.current,
      };
    }
    kickRef.current();
  }, [currentTrack?.id]);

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
  useEffect(() => {
    const measure = () => {
      const repeatEl = repeatRef.current;
      const volEl = volIconRef.current;
      // в вынесенном режиме левый блок кончается там, где начинается строка
      // прогресса, иначе подписи времени наезжают на сердечко
      const boundaryEl = inlineProgress && rowRef.current ? rowRef.current : shuffleRef.current;
      const leftEl = leftBlockRef.current;

      if (repeatEl && volEl) {
        const rr = repeatEl.getBoundingClientRect();
        const vr = volEl.getBoundingClientRect();
        const available = vr.left - rr.right - CONTROLS_GAP_PX;
        setVolumeMaxWidth(Math.min(MAX_VOLUME_WIDTH, Math.max(MIN_VOLUME_WIDTH, available)));
      }

      if (boundaryEl && leftEl) {
        const sr = boundaryEl.getBoundingClientRect();
        const lr = leftEl.getBoundingClientRect();
        const available = sr.left - lr.left - CONTROLS_GAP_PX;
        setLeftMaxWidth(Math.max(MIN_LEFT_WIDTH, available));
      }
    };

    measure();
    window.addEventListener('resize', measure);
    const ro = new ResizeObserver(measure);
    if (rootRef.current) ro.observe(rootRef.current);
    return () => {
      window.removeEventListener('resize', measure);
      ro.disconnect();
    };
  }, [currentTrack, inlineProgress]);

  const maxInfoWidth = Math.max(0, leftMaxWidth - LEFT_FIXED_WIDTH);
  const minInfoWidth = Math.min(MIN_INFO_WIDTH, maxInfoWidth);
  useLayoutEffect(() => {
    const titleWidth = titleMeasureRef.current?.scrollWidth ?? 0;
    const artistWidth = artistMeasureRef.current?.scrollWidth ?? 0;
    // аватар 14 + gap 6 идут перед именем артиста
    const avatarWidth = infoTrack?.user?.username ? 20 : 0;
    const width = Math.max(titleWidth, artistWidth + avatarWidth);
    setInfoWidth(Math.max(minInfoWidth, Math.min(maxInfoWidth, width + 2)));
  }, [
    infoTrack?.id,
    infoTrack?.title,
    infoTrack?.user?.username,
    maxInfoWidth,
    minInfoWidth,
  ]);

  const handleOpenPlayer = () => navigate('/player');
  const handleOpenArtist = () => {
    const id = currentTrack?.user?.id;
    if (id) navigate(`/artist/${id}`);
  };

  const cycleRepeat = () => {
    const modes = ['none', 'all', 'one'] as const;
    setRepeat(modes[(modes.indexOf(repeat) + 1) % 3]);
  };

  // в баре обложка 40px
  const coverUrl = currentTrack?.artwork_url || currentTrack?.user?.avatar_url || null;
  const holdZoom = useHoldZoom(coverUrl);
  // кроссфейд уже показал входящую обложку своим слоем: база меняется без анимации
  const coverInstant = currentTrack ? isInstantTrackSwap(currentTrack.id) : false;
  const overlayCover = overlay
    ? overlay.track.artwork_url || overlay.track.user?.avatar_url || null
    : null;
  const isFav = currentTrack ? favorites.some((f: Track) => f.id === currentTrack.id) : false;
  // сердечко всегда про локальное избранное: запись в аккаунт отключена
  const handleHeart = () => {
    if (!currentTrack) return;
    if (isFav) removeFromFavorites(currentTrack.id);
    else addToFavorites(currentTrack);
  };

  // полоса перемотки одна и та же: тонкая по краю полосы или строкой под кнопками
  const progressTrack = (
    <div
      ref={barRef}
      onMouseDown={handleMouseDown}
      role="slider"
      tabIndex={0}
      aria-label="позиция трека"
      aria-valuemin={0}
      aria-valuemax={Math.floor(effectiveDuration)}
      aria-valuenow={0}
      onKeyDown={handleBarKeyDown}
      className={`cursor-pointer group outline-none focus-visible:bg-white/[0.06] ${
        progressOnly
          ? 'absolute inset-y-0 left-0 right-0 h-full'
          : inlineProgress
            ? 'relative h-full min-w-0 flex-1'
            : 'absolute bottom-0 left-0 right-0 h-3'
      }`}
    >
      <div
        className={`absolute left-0 right-0 bg-[var(--accent-muted)] will-change-[height] transition-[height] duration-2 ease-out ${
          inlineProgress && !progressOnly ? 'top-1/2 -translate-y-1/2' : 'bottom-0'
        } ${isDragging ? 'h-[5px]' : 'h-[3px] group-hover:h-[5px]'}`}
      >
        <div
          ref={bufferRef}
          aria-hidden
          className="pointer-events-none absolute left-0 top-0 h-full w-full opacity-30"
        />
        <div
          ref={fillRef}
          className="absolute left-0 top-0 h-full bg-[var(--accent-primary)]"
          style={{ width: '0%' }}
        />
      </div>
    </div>
  );

  return (
    // фон и blur дает обертка в Layout, второй слой поверх это лишний backdrop
    <div
      ref={rootRef}
      className={`relative flex w-full items-center justify-center px-6 ${
        progressOnly
          ? 'h-6 py-0'
          : inlineProgress
            ? compact
              ? 'h-[52px] py-0'
              : 'h-16 py-0'
            : compact
              ? 'py-1.5'
              : 'py-3'
      }`}
    >
      {holdZoom.preview}
      {/* левый блок: обложка + название + сердечко + меню */}
      <div
        ref={leftBlockRef}
        className={`absolute left-1.5 flex items-center gap-2 ${
          progressOnly ? 'hidden' : compact ? 'top-1/2 -translate-y-1/2' : ''
        }`}
        style={{ width: leftMaxWidth }}
      >
        <div
          {...holdZoom.bind}
          onClick={handleOpenPlayer}
          role="button"
          tabIndex={0}
          aria-label="открыть плеер"
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              handleOpenPlayer();
            }
          }}
          className={`relative flex-shrink-0 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${coverShape}`}
          style={{ width: 52, height: 52 }}
        >
          <div className={`absolute inset-0 overflow-hidden ${coverShape}`}>
            <div
              className={`absolute inset-0 overflow-hidden ${coverShape} ${
                animating ? 'transition-track-out' : ''
              }`}
            style={
              animating && overlay
                ? {
                    animationDuration: `${overlay.fadeSecs}s`,
                    animationPlayState: isPlaying ? 'running' : 'paused',
                  }
                : undefined
            }
          >
            <CrossfadeCover src={coverUrl} px={52} iconSize={20} instant={coverInstant} />
          </div>
          {overlay && (
            <div
              className={`pointer-events-none absolute inset-0 overflow-hidden ${coverShape} ${
                animating ? 'transition-track-in' : ''
              }`}
              style={
                animating
                  ? {
                      animationDuration: `${overlay.fadeSecs}s`,
                      animationPlayState: isPlaying ? 'running' : 'paused',
                    }
                  : undefined
              }
            >
              <Artwork src={overlayCover} px={52} className="h-full w-full object-cover" iconSize={20} />
            </div>
          )}
          </div>
          {isPlaying && (
            <div className="pointer-events-none absolute -top-1 -right-1 w-2 h-2 rounded-full bg-text-secondary animate-pulse" />
          )}
        </div>

        <div
          className="relative flex min-w-0 shrink-0 flex-col overflow-hidden"
          style={{ width: infoWidth }}
        >
          <div
            className={`min-w-0 ${animating ? 'transition-track-out' : ''} ${
              overlay && !animating ? 'opacity-0' : ''
            }`}
            style={
              animating && overlay
                ? {
                    animationDuration: `${overlay.fadeSecs}s`,
                    animationPlayState: isPlaying ? 'running' : 'paused',
                  }
                : undefined
            }
          >
            <div key={displayTrack?.id} className={isTrackChanging ? 'track-swap-out' : ''}>
              {displayTrack ? (
                <>
                  <div className="flex min-w-0 items-center">
                    <MarqueeText
                      text={displayTrack.title || 'без названия'}
                      className="min-w-0 flex-1 text-sm font-medium text-text-primary"
                      style={{ width: 'auto' }}
                      onClick={handleOpenPlayer}
                    />
                  </div>
                  <div className="flex min-w-0 items-center gap-1.5 text-xs text-text-tertiary">
                    <UserAvatar
                      url={displayTrack.user?.avatar_url}
                      size={14}
                      className="flex-shrink-0"
                    />
                    {displayTrack.user?.id ? (
                      <span
                        onClick={handleOpenArtist}
                        className="truncate cursor-pointer transition-colors hover:text-text-secondary"
                      >
                        {displayTrack.user.username || ''}
                      </span>
                    ) : (
                      <span className="truncate">{displayTrack.user?.username || ''}</span>
                    )}
                  </div>
                </>
              ) : (
                <p className="text-sm font-medium text-text-tertiary">не играет</p>
              )}
            </div>
          </div>
          {incomingTrack && (
            <div
              className={`pointer-events-none absolute inset-0 min-w-0 ${
                animating ? 'transition-track-in' : isTrackChanging ? 'track-swap-in' : ''
              }`}
              style={
                animating && overlay
                  ? {
                      animationDuration: `${overlay.fadeSecs}s`,
                      animationPlayState: isPlaying ? 'running' : 'paused',
                    }
                  : undefined
              }
            >
              <div className="flex min-w-0 items-center">
                <span className="block min-w-0 truncate text-sm font-medium text-text-primary">
                  {incomingTrack.title || 'без названия'}
                </span>
              </div>
              <div className="flex min-w-0 items-center gap-1.5 text-xs text-text-tertiary">
                <UserAvatar
                  url={incomingTrack.user?.avatar_url}
                  size={14}
                  className="flex-shrink-0"
                />
                <span className="truncate">{incomingTrack.user?.username || ''}</span>
              </div>
            </div>
          )}
        </div>

        {currentTrack && (
          <div className="relative h-7 w-7 flex-shrink-0 overflow-hidden rounded-md">
            <LikeButton
              isFav={isFav}
              onToggle={handleHeart}
              size={16}
              iconClassName={isFav ? 'fill-current' : ''}
              className={`flex h-full w-full items-center justify-center rounded-md transition-colors duration-200 ${
                isFav
                  ? 'text-[var(--accent-primary)] hover:bg-[var(--accent-muted)]'
                  : 'text-text-tertiary hover:text-[var(--accent-primary)] hover:bg-[var(--accent-muted)]'
              } ${animating ? 'transition-icons-out' : overlay ? 'transition-icons-in' : ''}`}
              style={
                animating || overlay
                  ? { animationPlayState: isPlaying ? 'running' : 'paused' }
                  : undefined
              }
            />
          </div>
        )}
        <SleepTimerControl />

        <div
          aria-hidden
          className="pointer-events-none invisible absolute left-0 top-0 h-0 overflow-hidden"
        >
          <span
            ref={titleMeasureRef}
            className="inline-block whitespace-nowrap text-sm font-medium"
          >
            {infoTrack?.title || 'без названия'}
          </span>
          <span
            ref={artistMeasureRef}
            className="inline-block whitespace-nowrap text-xs"
          >
            {infoTrack?.user?.username || ''}
          </span>
        </div>
      </div>

      {/* центр: кнопки управления, вынесенный прогресс идет строкой под ними */}
      <div
        className={`flex flex-col items-center ${
          inlineProgress ? 'h-full justify-center gap-1' : ''
        } ${progressOnly ? 'hidden' : ''}`}
      >
        <div
          className={`flex items-center ${
            inlineProgress ? 'gap-0' : 'gap-3'
          }`}
        >
          {showButton('shuffle') && (
            <button
              ref={shuffleRef}
              onClick={() => setShuffle(!shuffle)}
              className={`${
                inlineProgress ? 'h-[30px] w-[30px] mr-2' : 'h-8 w-8'
              } rounded-full flex items-center justify-center transition-ui duration-200 ${
                shuffle
                  ? 'text-[var(--accent-primary)]'
                  : 'text-text-tertiary hover:text-[var(--accent-primary)] hover:bg-[var(--accent-muted)]'
              }`}
              aria-label="перемешать"
            >
              <Icon name="shuffle" size={inlineProgress ? 15 : 16} />
            </button>
          )}

          <button
            onClick={() => prevTrack(true)}
            aria-label="предыдущий трек"
            className={`${
              inlineProgress ? 'w-[30px] h-[30px] mr-0.5' : 'w-8 h-8'
            } rounded-full flex items-center justify-center text-text-tertiary hover:text-text-primary hover:bg-glass-bg transition-all duration-200`}
          >
            <Icon name="skip-back" size={inlineProgress ? 18 : 16} filled/>
          </button>

          <button
            onClick={() => void togglePlay()}
            disabled={isLoading}
            aria-label={isPlaying ? 'пауза' : 'воспроизвести'}
            className={`${
              inlineProgress ? 'w-[38px] h-[38px]' : 'w-10 h-10'
            } rounded-full flex items-center justify-center text-[var(--accent-primary)] transition-[transform,color] duration-[120ms] ${
              isLoading || isBuffering ? 'cursor-wait' : 'hover:scale-105 active:scale-[0.92]'
            }`}
          >
            <PlayPauseGlyph
              playing={isPlaying}
              loading={isLoading || isBuffering}
              size={inlineProgress ? 20 : 18}
            />
          </button>

          <button
            onClick={() => nextTrack(true)}
            aria-label="следующий трек"
            className={`${
              inlineProgress ? 'w-[30px] h-[30px] ml-0.5 mr-2' : 'w-8 h-8'
            } rounded-full flex items-center justify-center text-text-tertiary hover:text-text-primary hover:bg-glass-bg transition-all duration-200`}
          >
            <Icon name="skip-forward" size={inlineProgress ? 18 : 16} filled/>
          </button>

          {showButton('repeat') && (
            <button
              ref={repeatRef}
              onClick={cycleRepeat}
              className={`${
                inlineProgress ? 'h-[30px] w-[30px]' : 'h-8 w-8'
              } rounded-full flex items-center justify-center transition-ui duration-200 ${
                repeat !== 'none'
                  ? 'text-text-secondary'
                  : 'text-text-tertiary hover:text-text-primary hover:bg-glass-bg'
              }`}
              aria-label="повтор"
            >
              <Icon name={repeat === 'one' ? 'repeat-1' : 'repeat'} size={inlineProgress ? 15 : 16} />
            </button>
          )}
        </div>

        {inlineProgress && !progressOnly && (
          <div ref={rowRef} className="flex h-2 w-[min(420px,40vw)] items-center gap-2">
            {mini.progressTimes && (
              <span
                ref={curTimeRef}
                className="w-8 flex-shrink-0 text-right text-[10px] leading-none tabular-nums text-text-tertiary"
              >
                0:00
              </span>
            )}
            {progressTrack}
            {mini.progressTimes && (
              <span className="w-8 flex-shrink-0 text-[10px] leading-none tabular-nums text-text-tertiary">
                {formatSec(effectiveDuration)}
              </span>
            )}
          </div>
        )}
      </div>

      {/* правый блок: очередь, громкость, плейлист, переход в плеер */}
      <div
        ref={volIconRef}
        className={`absolute right-1.5 flex items-center gap-1 ${
          progressOnly ? 'hidden' : ''
        }`}
      >
        {showButton('queue') && (
          <button
            type="button"
            onClick={toggleQueue}
            aria-label="очередь"
            aria-pressed={queueOpen}
            data-tooltip="очередь"
            data-tooltip-side="top"
            className={`flex h-8 w-8 items-center justify-center rounded-md transition-ui duration-200 ${
              queueOpen
                ? 'bg-glass-bg text-text-primary'
                : 'text-text-tertiary hover:text-text-primary'
            }`}
          >
            <Icon name="panel-right-open" size={16} />
          </button>
        )}
        {showButton('volume') && (
          <StoreVolumeControl variant="flat" maxWidth={volumeMaxWidth} />
        )}
        <button
          onClick={handleOpenPlayer}
          data-tooltip="открыть плеер"
          data-tooltip-side="top"
          aria-label="открыть плеер"
          className="flex h-8 w-8 items-center justify-center rounded-md text-text-tertiary hover:text-text-primary transition-ui duration-200"
        >
          <Icon name="square-arrow-up-right-enter" size={16} />
        </button>
      </div>

      {/* прогресс по краю полосы: в вынесенном режиме он уже стоит под кнопками */}
      {(!inlineProgress || progressOnly) && progressTrack}
    </div>
  );
}
