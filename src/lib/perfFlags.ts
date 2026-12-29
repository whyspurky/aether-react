import { PERF_DEFAULTS, type PerfFlags } from '@store/slices/ui';

const CACHE_KEY = 'aether-perf';

// быстрый режим: классы на html гасят css-эффекты без ререндеров компонентов
export function applyPerfFlags(perf: PerfFlags) {
  applyPerfClasses(perf.motionTransitions, perf.panelsBlur);
}

function applyPerfClasses(motionTransitions: boolean, panelsBlur: boolean) {
  const root = document.documentElement;
  root.classList.toggle('no-transitions', !motionTransitions);
  root.classList.toggle('no-backdrop', !panelsBlur);
}

// копия в localStorage нужна до первого кадра: стор гидрируется асинхронно
// и до этого рисует дефолты, из-за чего выключенные эффекты успевают проиграть
export function cachePerfFlags(perf: PerfFlags) {
  try {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ motionTransitions: perf.motionTransitions, panelsBlur: perf.panelsBlur })
    );
  } catch {}
}

export function applyCachedPerfFlags() {
  let motionTransitions = PERF_DEFAULTS.motionTransitions;
  let panelsBlur = PERF_DEFAULTS.panelsBlur;
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const cached = JSON.parse(raw) as Partial<PerfFlags>;
      if (typeof cached.motionTransitions === 'boolean') motionTransitions = cached.motionTransitions;
      if (typeof cached.panelsBlur === 'boolean') panelsBlur = cached.panelsBlur;
    }
  } catch {}
  applyPerfClasses(motionTransitions, panelsBlur);
}
