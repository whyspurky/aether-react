import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useStore } from '@store/store';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';
import { applyPerfFlags, cachePerfFlags } from '@lib/perfFlags';

// быстрый режим: классы на html гасят css-эффекты без ререндеров компонентов
export function usePerfFlags() {
  const perf = useStore((s) => s.perf);
  const hydrated = useStoreHydrated();

  useEffect(() => {
    if (!hydrated) return;
    applyPerfFlags(perf);
    cachePerfFlags(perf);
  }, [perf, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    void invoke('set_perf_flags', { positionTickMs: perf.positionTickMs }).catch(() => {});
  }, [perf.positionTickMs, hydrated]);
}
