import { useLayoutEffect, useRef, useState } from 'react';
import { useStore } from '@store/store';
import type { TransitionPreview } from '@store/slices/player';

// держим входящий трек поверх, пока useDisplayTrack не догонит смену за 200 мс
const LINGER_MS = 240;

export function useTransitionOverlay() {
  const preview = useStore((s) => s.player.transitionPreview);
  const [lingering, setLingering] = useState<TransitionPreview | null>(null);
  const prevRef = useRef<TransitionPreview | null>(null);

  useLayoutEffect(() => {
    const prev = prevRef.current;
    prevRef.current = preview;

    if (preview) {
      setLingering(null);
      return;
    }
    if (!prev) return;

    // если трек сменили вручную, поверх нового показывать старый входящий нельзя
    const currentId = useStore.getState().player.currentTrack?.id;
    if (currentId !== prev.track.id) {
      setLingering(null);
      return;
    }

    setLingering(prev);
    const timer = window.setTimeout(() => setLingering(null), LINGER_MS);
    return () => window.clearTimeout(timer);
  }, [preview]);

  return { overlay: preview ?? lingering, animating: !!preview };
}
