import { useEffect } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useStore } from '@store/store';

const POTATO_CLASS = 'potato';

const setPotatoClass = (on: boolean) => {
  document.documentElement.classList.toggle(POTATO_CLASS, on);
};

// режим экономии: гасим визуал, когда окно не в фокусе или свернуто
export function usePotatoMode() {
  const enabled = useStore((s) => s.potato.enabled);
  const trigger = useStore((s) => s.potato.trigger);

  useEffect(() => {
    if (!enabled) {
      setPotatoClass(false);
      return;
    }

    const win = getCurrentWindow();
    let cancelled = false;
    const unlisteners: (() => void)[] = [];

    const apply = (on: boolean) => {
      if (!cancelled) setPotatoClass(on);
    };

    const sync = async () => {
      try {
        const focused = await win.isFocused();
        if (trigger === 'blur') {
          apply(!focused);
          return;
        }
        if (focused) {
          apply(false);
          return;
        }
        apply(await win.isMinimized());
      } catch {}
    };

    const track = (promise: Promise<() => void>) => {
      promise.then((off) => {
        if (cancelled) off();
        else unlisteners.push(off);
      });
    };

    // свернутое окно в webview приходит ещё и как hidden, это страховка для onResized
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') apply(true);
      else void sync();
    };

    void sync();
    track(win.onFocusChanged(() => void sync()));
    if (trigger === 'minimized') track(win.onResized(() => void sync()));
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
      for (const off of unlisteners) off();
      setPotatoClass(false);
    };
  }, [enabled, trigger]);
}
