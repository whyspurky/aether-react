import { useEffect } from 'react';
import { api } from '@lib/api';
import { useStore } from '@store/store';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';

// пока звучит музыка, система не должна уходить в сон
export function useKeepAwake() {
  const isPlaying = useStore((s) => s.player.isPlaying);
  const hydrated = useStoreHydrated();

  useEffect(() => {
    if (!hydrated) return;
    api.setKeepAwake(isPlaying).catch(() => {});
  }, [hydrated, isPlaying]);

  // на размонтировании и выходе снимаем запрет, иначе поток мог бы остаться активным
  useEffect(() => {
    const release = () => {
      void api.setKeepAwake(false).catch(() => {});
    };
    window.addEventListener('beforeunload', release);
    return () => {
      window.removeEventListener('beforeunload', release);
      release();
    };
  }, []);
}
