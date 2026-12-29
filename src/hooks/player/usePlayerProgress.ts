import { useEffect, useRef } from 'react';
import { api } from '@lib/api';
import { listen } from '@tauri-apps/api/event';
import { useStore } from '@store/store';
import { getLivePosition, getSeekLock, setLivePosition } from '@lib/playbackPosition';
import { srcToUi } from '@lib/timeline';

interface Params {
  currentTrackId: number | null | undefined;
  isPlaying: boolean;
  isLoading: boolean;
  isAudioReady: boolean;
  duration: number;
  isDragging: boolean;
  onTrackEnd: () => void;
  // бар на странице плеера скрыт: его цикл не должен дублировать активную страницу
  enabled?: boolean;
}

interface Result {
  progressRef: React.MutableRefObject<number>;
  seekTo: (pos: number) => void;
}

const END_THRESHOLD = 0.5;
const SEEK_LOCK_MS = 400;
const END_CALL_GUARD_MS = 2000;
const STORE_SYNC_FALLBACK_SECS = 1;
const PLAYBACK_STATE_LOCK_MS = 300;
const TRACK_CHANGE_LOCK_MS = 500;
const RESET_POSITION_THRESHOLD = 1.0;
const STORE_RESET_THRESHOLD = 5.0;

let lastEndHandledTrackId: number | null = null;

export function usePlayerProgress({
  currentTrackId,
  isPlaying,
  isLoading,
  isAudioReady,
  duration,
  isDragging,
  onTrackEnd,
  enabled = true,
}: Params): Result {
  const persistSecs =
    useStore((s) => s.perf.persistSecs) || STORE_SYNC_FALLBACK_SECS;
  const preview = useStore((s) => s.player.transitionPreview);
  // копия играет под видом оригинала: тики приходят с id копии
  const audioTrackId = useStore((s) => s.player.audioTrackId);
  // движок отдает время файла копии, полоса и таймкод живут в секундах оригинала
  const autoSpeed = useStore((s) => s.audio.autoSpeed);
  const autoSpeedRef = useRef(autoSpeed);
  autoSpeedRef.current = autoSpeed;
  const progressRef = useRef(0);
  const durationRef = useRef(duration);
  durationRef.current = duration;

  const initializedRef = useRef(false);
  if (enabled && !initializedRef.current && currentTrackId) {
    initializedRef.current = true;
    const state = useStore.getState().player;
    // при входе на страницу плеера в сторе только позиция последнего seek,
    // а звук уже ушел дальше: целимся в живую позицию, чтобы полоса догоняла
    // реальный таймкод, а не прыгала после анимации
    const start =
      state.isAudioReady && !state.isLoading
        ? Math.max(getLivePosition(), state.position)
        : state.position;
    if (start > 0) {
      progressRef.current = start;
      setLivePosition(start);
    }
  }

  const isPlayingRef = useRef(isPlaying);
  const isReadyRef = useRef(false);
  const endedRef = useRef(false);
  const seekLockUntilRef = useRef(0);
  const isDraggingRef = useRef(false);
  const lastStoreSyncRef = useRef(0);
  const lastEndCallRef = useRef(0);
  const currentTrackIdRef = useRef(currentTrackId);
  // сохраненная позиция и полоса живут в id трека очереди, тики копии приходят с id файла
  const logicalTrackIdRef = useRef<number | null | undefined>(currentTrackId);
  logicalTrackIdRef.current = currentTrackId;
  const persistSecsRef = useRef(persistSecs);
  const onTrackEndRef = useRef(onTrackEnd);
  const isLoadingRef = useRef(isLoading);
  currentTrackIdRef.current = audioTrackId ?? currentTrackId;
  persistSecsRef.current = persistSecs;
  onTrackEndRef.current = onTrackEnd;
  isLoadingRef.current = isLoading;

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    isReadyRef.current = isAudioReady;
  }, [isAudioReady]);

  useEffect(() => {
    isDraggingRef.current = isDragging;
  }, [isDragging]);

  // во время кроссфейда rust уже отдает тики входящего трека, поэтому старую
  // полосу доводим до конца сами, ровно за длину фейда
  useEffect(() => {
    if (!enabled || !preview || preview.fromTrack.id !== currentTrackId) return;
    let timer = 0;
    let last = performance.now();
    let elapsed = 0;

    // полосы читают позицию раз в 100 мс: 60 Гц rAF здесь ничего не рисует
    const loop = () => {
      const now = performance.now();
      if (useStore.getState().player.isPlaying) {
        elapsed += (now - last) / 1000;
      }
      last = now;
      // только что был seek: полоса уже стоит на цели, анимация перехода
      // не должна ее откатывать к старому концу
      if (now >= Math.max(seekLockUntilRef.current, getSeekLock())) {
        const t = preview.fadeSecs > 0 ? Math.min(1, elapsed / preview.fadeSecs) : 1;
        const pos =
          preview.fromPosition +
          (preview.fromDuration - preview.fromPosition) * t;
        progressRef.current = pos;
        setLivePosition(pos);
        if (t >= 1) {
          window.clearInterval(timer);
          timer = 0;
          return;
        }
      }
    };

    loop();
    if (preview.fadeSecs > 0) timer = window.setInterval(loop, 100);
    return () => window.clearInterval(timer);
  }, [preview, currentTrackId, enabled]);

  // подписки ставим один раз: раньше они пересоздавались на каждый рендер
  const handleEnd = () => {
    const now = performance.now();
    const handledId = currentTrackIdRef.current ?? null;
    // глушим только повторный конец того же трека: два коротких трека подряд
    // не должны терять второй переход
    if (
      now - lastEndCallRef.current < END_CALL_GUARD_MS &&
      handledId === lastEndHandledTrackId
    ) {
      endedRef.current = true;
      return;
    }
    lastEndHandledTrackId = handledId;
    lastEndCallRef.current = now;

    endedRef.current = true;
    const d = durationRef.current;
    if (d > 0) progressRef.current = d;

    // фиксируем завершение трека
    const current = useStore.getState().player.currentTrack;
    if (current) {
      useStore.getState().addTrackCompleted({
        user: current.user,
        duration: current.duration,
        genre: current.genre,
      });
      useStore.getState().recordListenEvent('complete', current);
    }

    onTrackEndRef.current();
  };
  const endHandlerRef = useRef<() => void>(() => {});
  endHandlerRef.current = handleEnd;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    listen<{ state: string; position: number }>('playback:state', (event) => {
      const { state, position } = event.payload;

      if (state === 'ended') {
        // конец пришел, пока тянем полосу или ждем ответ seek: это старый конец
        if (isDraggingRef.current) return;
        if (performance.now() < Math.max(seekLockUntilRef.current, getSeekLock())) return;
        // rust сам увидел конец файла: это авторитет, флаг подготовки не должен глушить
        const root = useStore.getState();
        root.setAutoAdvancePending(false);
        if (!isReadyRef.current) return;
        const audioId = root.player.audioTrackId;
        const expected = durationRef.current;
        const actual = srcToUi(position, autoSpeedRef.current);
        // декодер опустел задолго до конца: это обрыв потока, а не конец трека
        if (audioId && expected > 25 && actual < expected - 12) {
          void root.recoverStream(audioId).then((handled) => {
            const now = useStore.getState().player;
            if (!handled && now.audioTrackId === audioId) endHandlerRef.current();
          });
          return;
        }
        endHandlerRef.current();
        return;
      }

      if (state === 'stopped') {
        endedRef.current = false;
        // стоп приходит перед стартом нового трека: полоса должна показывать
        // точку старта, а не позицию прошлого проигрывания. без этого повтор
        // одного и клик по играющему треку держат старую позицию до первого тика
        const start = useStore.getState().player.position;
        progressRef.current = start;
        setLivePosition(start);
        return;
      }

      if (state === 'playing') {
        endedRef.current = false;
        if (position < RESET_POSITION_THRESHOLD) {
          if (getLivePosition() < STORE_RESET_THRESHOLD) {
            progressRef.current = 0;
          }
          seekLockUntilRef.current = performance.now() + PLAYBACK_STATE_LOCK_MS;
        }
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    listen<{ position: number; track_id: number }>('position-tick', (event) => {
      const { position: pos, track_id: tickTrackId } = event.payload;
      const d = durationRef.current;

      const activeId = currentTrackIdRef.current;
      if (activeId && tickTrackId !== activeId) {
        return;
      }

      if (!isReadyRef.current) return;
      if (endedRef.current) return;
      if (isDraggingRef.current) return;
      const lockNow = performance.now();
      if (lockNow < seekLockUntilRef.current || lockNow < getSeekLock()) return;

      const uiPos = srcToUi(pos, autoSpeedRef.current);
      if (d > 0 && uiPos >= d - END_THRESHOLD && !useStore.getState().player.autoAdvancePending) {
        // при включенном переходе конец решает rust: он знает реальную длину
        // файла и пришлет auto-advanced или ended, фронт не должен спешить
        if (useStore.getState().audio.transition !== 'off') return;
        endHandlerRef.current();
        return;
      }

      if (isPlayingRef.current) {
        progressRef.current = uiPos;
      }
      setLivePosition(uiPos);

      const now = performance.now();
      if (now - lastStoreSyncRef.current > persistSecsRef.current * 1000) {
        lastStoreSyncRef.current = now;
        // пишем отдельным файлом: иначе persist сериализует весь стор каждый тик
        void api.savePosition(uiPos, logicalTrackIdRef.current ?? null);
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [enabled]);

  const prevTrackIdRef = useRef<number | null | undefined>(undefined);

  useEffect(() => {
    if (!enabled) return;
    if (!currentTrackId) {
      progressRef.current = 0;
      setLivePosition(0);
      prevTrackIdRef.current = currentTrackId;
      return;
    }

    if (prevTrackIdRef.current !== undefined && prevTrackIdRef.current !== currentTrackId) {
      const target = useStore.getState().player.position;
      progressRef.current = target;
      setLivePosition(target);
      endedRef.current = false;
      seekLockUntilRef.current = performance.now() + TRACK_CHANGE_LOCK_MS;
      prevTrackIdRef.current = currentTrackId;
      return;
    }

    prevTrackIdRef.current = currentTrackId;
    endedRef.current = false;
  }, [currentTrackId, enabled]);

  // старт прогона: движок больше не шлет stopped на каждый старт, поэтому полоса
  // сама встает на точку старта. иначе при повторе одного или клике по играющему
  // треку она держит позицию прошлого прогона и прыгает уже после начала звука
  useEffect(() => {
    if (!enabled || !isLoading) return;
    const start = useStore.getState().player.position;
    progressRef.current = start;
    setLivePosition(start);
  }, [isLoading, enabled]);

  useEffect(() => {
    if (!enabled || !currentTrackId) return;
    // только восстановленный трек: при загрузке и после упавшего старта движок
    // держит позицию прошлого трека, а спросить, чья она, не у кого
    if (isLoading || isAudioReady) return;
    let cancelled = false;
    (async () => {
      // после рестарта rust пуст, позиция лежит в отдельном файле с id трека
      const saved = await api.loadPosition();
      // пока читали файл, могли переключить трек: чужую позицию не применяем
      if (cancelled) return;
      const active = useStore.getState().player;
      if ((active.currentTrack?.id ?? null) !== currentTrackId) return;
      if (
        saved &&
        saved.track_id === currentTrackId &&
        saved.position > 0 &&
        !isPlayingRef.current &&
        !isLoadingRef.current
      ) {
        progressRef.current = saved.position;
        setLivePosition(saved.position);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentTrackId, isLoading, isAudioReady, enabled]);

  const seekTo = (pos: number) => {
    progressRef.current = pos;
    setLivePosition(pos);
    endedRef.current = false;
    seekLockUntilRef.current = performance.now() + SEEK_LOCK_MS;
  };

  // позиция в сторе меняется только на seek и сбросах: если seek пришел не от
  // полосы (например движок откатил кроссфейд), полоса должна встать на место
  const storePosition = useStore((s) => s.player.position);
  const prevStorePositionRef = useRef(storePosition);
  useEffect(() => {
    if (!enabled) return;
    const prev = prevStorePositionRef.current;
    prevStorePositionRef.current = storePosition;
    // монтаж и повторный прогон в strict mode не считаются: там уже выбрана
    // живая позиция, а не последний seek из стора
    if (prev === storePosition) return;
    if (isDraggingRef.current) return;
    progressRef.current = storePosition;
    setLivePosition(storePosition);
  }, [storePosition, enabled]);

  return { progressRef, seekTo };
}
