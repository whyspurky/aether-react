import { useEffect } from 'react';
import { useStore } from '@store/store';
import { clampUiScale, UI_SCALE_STEP } from '@store/slices/ui';

const round = (value: number) => Math.round(value * 100) / 100;

// ctrl + колесо меняет масштаб интерфейса, как в браузере
export function useZoomWheel() {
  useEffect(() => {
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      // без preventDefault webview2 сделает свой зум и он сложится с нашим
      event.preventDefault();
      const current = useStore.getState().uiScale;
      const step = event.deltaY < 0 ? UI_SCALE_STEP : -UI_SCALE_STEP;
      const next = clampUiScale(round(current + step));
      if (next !== current) useStore.getState().setUiScale(next);
    };

    window.addEventListener('wheel', onWheel, { passive: false });
    return () => window.removeEventListener('wheel', onWheel);
  }, []);
}
