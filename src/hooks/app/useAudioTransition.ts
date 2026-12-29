import { useEffect, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import { api } from '@lib/api';
import { dropPlayedTemp } from '@lib/tempCache';
import { getLivePosition, setLivePosition } from '@lib/playbackPosition';
import { srcToUi } from '@lib/timeline';
import { requestInstantTrackSwap } from '@lib/instantTrackSwap';
import { prefetchNextTrack } from '@lib/prefetchNext';
import { originalOfAlt } from '@lib/cacheAlias';
import { speedRatioFor } from '@lib/altUpload';
import { useStore } from '@store/store';
import { nextQueueIndex, type TransitionPreview } from '@store/slices/player';
import type { Track } from '@store/types';

interface AutoAdvanced {
  track_id: number;
  duration_ms: number;
  position: number;
  fade_secs?: number;
  // номер перехода: после отката старые события недействительны
  gen?: number;
}

interface TransitionComplete {
  track_id: number;
  duration_ms: number;
  position: number;
}

function queueFollowing(index: number) {
  const state = useStore.getState();
  if (state.audio.transition === 'off') return;
  const nextIndex = nextQueueIndex(state.queue.tracks, index, state.player.repeat);
  const next = nextIndex === null ? undefined : state.queue.tracks[nextIndex];
  if (!next?.id) {
    if (state.player.autoAdvancePending) state.setAutoAdvancePending(false);
    return;
  }

  state.setAutoAdvancePending(true);
  const fromId = state.player.currentTrack?.id;
  void prefetchNextTrack(next, {
    quality: state.offline.quality,
    queueForTransition: true,
    entries: state.offline.entries,
    // переход может коммитнуться, пока грузим: принимаем и старый, и новый индекс
    shouldContinue: () => {
      const now = useStore.getState();
      return now.player.currentTrack?.id === fromId || now.queue.currentIndex === index;
    },
  })
    .then((queued) => {
      if (!queued && useStore.getState().player.currentTrack?.id === fromId) {
        useStore.getState().setAutoAdvancePending(false);
      }
    })
    .catch(() => {
      if (useStore.getState().player.currentTrack?.id === fromId) {
        useStore.getState().setAutoAdvancePending(false);
      }
    });
}

function applyAdvance(
  track: Track,
  index: number,
  durationMs: number,
  position: number,
  instant = false,
  audioId?: number
) {
  // копия играет под видом оригинала: id движка и id в очереди расходятся
  const audio = audioId ?? track.id;
  // компенсация копии: она же переводит время файла в секунды оригинала.
  // после перезапуска в памяти ее нет, берем из записи кэша
  const ratio =
    speedRatioFor(audio) ??
    (audio !== track.id
      ? useStore.getState().offline.entries[track.id]?.altSpeedRatio
      : undefined) ??
    1;
  if (instant) requestInstantTrackSwap(track.id);
  // gapless/переход играет поток без play_chunked: пин двигаем до чистки прошлого
  api.trackSetPlaying(audio).catch(() => {});
  // прошлый трек уже не нужен: чистим его temp только в потоке,
  // в кэше он остается до вытеснения по лимиту
  const state = useStore.getState();
  const previous = state.player.currentTrack;
  const previousAudioId = state.player.audioTrackId ?? previous?.id ?? null;
  if (previous && previous.id !== track.id && !state.offline.cacheEnabled && previousAudioId) {
    const crossfade = state.audio.crossfadeSecs ?? 0;
    dropPlayedTemp(previousAudioId, Math.max(2000, crossfade * 1000 + 500));
  }
  useStore.setState((s) => ({
    queue: { ...s.queue, currentIndex: index },
    // копия могла быть слоу или спид апом: компенсация переезжает вместе с треком,
    // иначе после перехода темп остается от прошлой копии
    audio: { ...s.audio, autoSpeed: ratio },
    player: {
      ...s.player,
      currentTrack: track,
      audioTrackId: audio,
      duration: srcToUi(durationMs / 1000, ratio),
      position: srcToUi(position, ratio),
      pendingSeek: null,
      autoAdvancePending: false,
      transitionPreview: null,
      isAudioReady: true,
      isPlaying: true,
      isLoading: false,
      isBuffering: false,
    },
  }));
  useStore.getState().addToHistory(track);
  api.trackMarkPlayed(audio).catch(() => {});
}

async function commitPreview(
  preview: TransitionPreview,
  positionOverride?: number,
  durationMs?: number
) {
  const state = useStore.getState();
  if (state.player.transitionPreview !== preview) return;
  if (state.player.currentTrack?.id !== preview.fromTrack.id) return;

  let position = positionOverride;
  if (position === undefined) {
    try {
      position = await api.getPosition();
    } catch {
      position = preview.duration;
    }
  }

  const now = useStore.getState();
  if (now.player.transitionPreview !== preview) return;
  if (now.player.currentTrack?.id !== preview.fromTrack.id) return;
  const duration = durationMs && durationMs > 0 ? durationMs / 1000 : preview.duration;
  applyAdvance(
    preview.track,
    preview.index,
    duration * 1000,
    position,
    true,
    preview.audioTrackId
  );
}

export function useAudioTransition() {
  const transition = useStore((s) => s.audio.transition);
  // номер последнего отката: запоздавшее auto-advanced с меньшим номером
  // уже недействительно, иначе превью повиснет на весь трек
  const revertedGenRef = useRef(0);

  // включили переход на играющем треке: следующий надо поставить сразу,
  // иначе до конца текущего очередь останется пустой
  useEffect(() => {
    if (transition === 'off') return;
    const state = useStore.getState();
    if (!state.player.currentTrack || !state.player.isAudioReady) return;
    if (state.player.transitionPreview) return;
    const nextIndex = nextQueueIndex(
      state.queue.tracks,
      state.queue.currentIndex,
      state.player.repeat
    );
    const next = nextIndex === null ? undefined : state.queue.tracks[nextIndex];
    if (!next?.id) {
      if (state.player.autoAdvancePending) state.setAutoAdvancePending(false);
      return;
    }

    state.setAutoAdvancePending(true);
    const fromId = state.player.currentTrack.id;
    void prefetchNextTrack(next, {
      quality: state.offline.quality,
      queueForTransition: true,
      entries: state.offline.entries,
      shouldContinue: () => useStore.getState().player.currentTrack?.id === fromId,
    })
      .then((queued) => {
        if (!queued && useStore.getState().player.currentTrack?.id === fromId) {
          useStore.getState().setAutoAdvancePending(false);
        }
      })
      .catch(() => {
        if (useStore.getState().player.currentTrack?.id === fromId) {
          useStore.getState().setAutoAdvancePending(false);
        }
      });
  }, [transition]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    let unlistenCancel: (() => void) | null = null;
    let unlistenComplete: (() => void) | null = null;
    let unlistenRevert: (() => void) | null = null;

    // seek во время фейда откатывает переход: движок вернул уходящий трек,
    // превью входящего больше не действительно
    listen<{ track_id: number; position: number; gen?: number }>(
      'track:transition-reverted',
      (event) => {
        revertedGenRef.current = Math.max(revertedGenRef.current, event.payload.gen ?? 0);
        const state = useStore.getState();
        if (!state.player.transitionPreview) return;
        // запоздавший откат прежнего перехода не должен двигать позицию нового трека
        const outgoingId = state.player.audioTrackId ?? state.player.currentTrack?.id ?? null;
        if (outgoingId !== event.payload.track_id) return;
        state.setTransitionPreview(null);
        state.setAutoAdvancePending(false);
        // позиция отката это время файла уходящего трека, полоса в секундах оригинала
        const uiPosition = srcToUi(event.payload.position, state.audio.autoSpeed);
        useStore.setState((s) => ({
          player: { ...s.player, position: uiPosition },
        }));
        setLivePosition(uiPosition);
      }
    ).then((fn) => {
      if (disposed) fn();
      else unlistenRevert = fn;
    });

    listen<Record<string, never>>('track:auto-advance-cancelled', () => {
      const state = useStore.getState();
      const active = state.player.transitionPreview;
      if (active && state.player.currentTrack?.id === active.fromTrack.id) {
        // seek или выключение перехода: rust уже на входящем треке
        void commitPreview(active);
        return;
      }
      state.setTransitionPreview(null);
      state.setAutoAdvancePending(false);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenCancel = fn;
    });

    // коммит делает rust в конце фейда: таймер фронта замирает в свернутом окне
    listen<TransitionComplete>('track:transition-complete', (event) => {
      const state = useStore.getState();
      const active = state.player.transitionPreview;
      // движок отдает id файла: для копии это не id трека в очереди
      if (!active || (active.audioTrackId ?? active.track.id) !== event.payload.track_id) return;
      void commitPreview(active, event.payload.position, event.payload.duration_ms);
    }).then((fn) => {
      if (disposed) fn();
      else unlistenComplete = fn;
    });

    listen<AutoAdvanced>('track:auto-advanced', (event) => {
      const { track_id, duration_ms, position, fade_secs, gen } = event.payload;
      // переход уже откатили seek-ом: это событие пришло из прошлого
      if (gen !== undefined && gen <= revertedGenRef.current) return;
      const state = useStore.getState();
      // копия играет под видом оригинала: движок отдает id копии, очередь хранит
      // оригинал. если копия сама лежит в очереди, ее id важнее алиаса
      const queueId = state.queue.tracks.some((item) => item.id === track_id)
        ? track_id
        : originalOfAlt(track_id) ?? track_id;
      // при повторе в очереди тот же трек может встречаться дважды,
      // поэтому сначала проверяем ожидаемый следующий индекс
      const expected = state.queue.currentIndex + 1;
      // повтор одного не двигает очередь: ждем тот же трек на том же месте
      const index =
        state.player.repeat === 'one' &&
        state.queue.tracks[state.queue.currentIndex]?.id === queueId
          ? state.queue.currentIndex
          : state.queue.tracks[expected]?.id === queueId
            ? expected
            : state.queue.tracks.findIndex((track) => track.id === queueId);
      if (index < 0) {
        // очередь успела измениться: флаг не должен остаться включенным,
        // иначе детект конца трека замолчит навсегда
        state.setAutoAdvancePending(false);
        return;
      }

      const track = state.queue.tracks[index];
      const crossfade =
        state.audio.transition === 'crossfade' &&
        (fade_secs ?? 0) > 0.1 &&
        state.player.currentTrack;

      if (crossfade && state.player.currentTrack) {
        // визуально оставляем старый трек до конца фейда, входящий показываем
        // отдельной строкой перехода
        const fromTrack = state.player.currentTrack;
        const fromPosition = getLivePosition();
        const fromDuration =
          state.player.duration > 0
            ? state.player.duration
            : fromTrack.duration
              ? srcToUi(fromTrack.duration / 1000, state.audio.autoSpeed)
              : 0;
        const nextPreview: TransitionPreview = {
          track,
          index,
          duration: duration_ms / 1000,
          fromTrack,
          fromPosition,
          fromDuration,
          fadeSecs: fade_secs ?? 0,
          startedAt: performance.now(),
          audioTrackId: track_id,
        };
        useStore.setState((s) => ({
          player: {
            ...s.player,
            transitionPreview: nextPreview,
            autoAdvancePending: true,
          },
        }));
        queueFollowing(index);
        return;
      }

      applyAdvance(track, index, duration_ms, position, false, track_id);
      queueFollowing(index);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      if (unlisten) unlisten();
      if (unlistenCancel) unlistenCancel();
      if (unlistenComplete) unlistenComplete();
      if (unlistenRevert) unlistenRevert();
    };
  }, []);
}
