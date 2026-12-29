import { useCallback, useEffect, useRef } from 'react';
import { prefetchNextTrack } from '@lib/prefetchNext';
import { useStore } from '@store/store';
import type { Track } from '@store/types';

// наведение это намерение: если курсор задержался, трек греется заранее.
// без задержки список из сотни строк запускал бы прогрев на каждое движение
const HOVER_MS = 250;

export function useHoverPrefetch() {
  const timer = useRef<number | null>(null);
  const lastId = useRef<number | null>(null);

  const cancel = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  useEffect(() => cancel, [cancel]);

  const onHover = useCallback(
    (track: Track) => {
      // один и тот же трек повторно не греем: прогрев уже был или идет
      if (lastId.current === track.id) return;
      cancel();
      timer.current = window.setTimeout(() => {
        timer.current = null;
        const state = useStore.getState();
        if (!state.perf.prefetchQueue) return;
        lastId.current = track.id;
        // прогрев всегда чанковый: резолв и первые байты потока готовы к play
        void prefetchNextTrack(track, {
          quality: state.offline.quality,
          queueForTransition: false,
          purpose: 'hover',
        }).catch(() => {});
      }, HOVER_MS);
    },
    [cancel]
  );

  return { onHover, cancel };
}
