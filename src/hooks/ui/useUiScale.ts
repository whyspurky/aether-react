import { useEffect } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { useStore } from '@store/store';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';
import { clampUiScale, UI_SCALE_DEFAULT } from '@store/slices/ui';

const CACHE_KEY = 'aether-ui-scale';

// зум ставим нативным способом: webview масштабирует страницу как браузер,
// пересчитывает медиазапросы и не заставляет перерисовывать размытые слои,
// в отличие от css zoom
function applyUiScale(scale: number) {
  getCurrentWebview()
    .setZoom(scale)
    .catch((error: unknown) => console.warn('ui scale: setZoom недоступен', error));
}

function cacheUiScale(scale: number) {
  try {
    localStorage.setItem(CACHE_KEY, String(scale));
  } catch {}
}

// копия в localStorage нужна до первого кадра: стор гидрируется асинхронно,
// иначе окно успевает мигнуть со 100% и дергает раскладку
export function applyCachedUiScale() {
  let scale = UI_SCALE_DEFAULT;
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw !== null) scale = clampUiScale(Number(raw));
  } catch {}
  applyUiScale(scale);
}

export function useUiScale() {
  const uiScale = useStore((s) => s.uiScale);
  const hydrated = useStoreHydrated();

  useEffect(() => {
    if (!hydrated) return;
    applyUiScale(uiScale);
    cacheUiScale(uiScale);
  }, [uiScale, hydrated]);
}
