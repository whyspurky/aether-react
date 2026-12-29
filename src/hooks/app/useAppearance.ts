import { useEffect, useRef } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { LogicalSize } from '@tauri-apps/api/dpi';
import { useStore } from '@store/store';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';
import { applyAppearanceVars } from '@lib/appearance/apply';

let rouletteDone = false;

// оформление применяется css-переменными и классами на html:
// компоненты не перерисовываются, окно не мигает
export function useAppearance() {
  const appearance = useStore((s) => s.appearance);
  const spinAppearance = useStore((s) => s.spinAppearance);
  const undoAppearance = useStore((s) => s.undoAppearance);
  const onTopRef = useRef(false);
  const windowInitRef = useRef(false);
  const hydrated = useStoreHydrated();

  useEffect(() => {
    if (!hydrated) return;
    applyAppearanceVars(appearance);
  }, [appearance, hydrated]);

  // ctrl+z откатывает последнее изменение оформления: в настройках вида
  // это единственная точка, где шаг назад вообще имеет смысл
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);
      if (typing) return;
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return;
      const undo = useStore.getState().appearanceUndo;
      if (!undo) return;
      event.preventDefault();
      undoAppearance();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undoAppearance]);

  // рулетка срабатывает один раз за запуск, иначе тема прыгала бы на каждом рендере
  useEffect(() => {
    if (!hydrated || rouletteDone) return;
    rouletteDone = true;
    if (appearance.roulette.onLaunch) spinAppearance();
  }, [appearance.roulette.onLaunch, spinAppearance, hydrated]);

  // окно: поверх всех
  useEffect(() => {
    if (!hydrated || onTopRef.current === appearance.motion.onTop) return;
    onTopRef.current = appearance.motion.onTop;
    getCurrentWindow()
      .setAlwaysOnTop(appearance.motion.onTop)
      .catch(() => {});
  }, [appearance.motion.onTop, hydrated]);

  // запоминание размера и позиции: плагин window-state восстанавливает окно,
  // а тумблеры решают, надо ли откатиться к дефолту
  useEffect(() => {
    if (!hydrated || windowInitRef.current) return;
    windowInitRef.current = true;
    const win = getCurrentWindow();

    void (async () => {
      try {
        if (!appearance.motion.rememberSize) await win.setSize(new LogicalSize(750, 600));
        if (!appearance.motion.rememberPosition) await win.center();
      } catch {
        // вне tauri окна нет
      }
    })();
  }, [appearance.motion.rememberSize, appearance.motion.rememberPosition, hydrated]);
}
