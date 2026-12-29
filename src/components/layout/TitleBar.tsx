import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useLocation, useNavigate } from 'react-router-dom';
import { Icon } from '@components/ui/Icon';
import { useStore } from '@store/store';
import { saveNow } from '@lib/store/tauriStorage';
import { flushLibrarySave } from '@lib/store/libraryStorage';

const appWindow = getCurrentWindow();

const btnBase =
  'relative flex h-6 w-6 items-center justify-center rounded-lg text-text-tertiary transition-colors duration-150 hover:bg-white/[0.07] hover:text-text-primary active:scale-90';

// угол окна, у которого проявляется виджет кнопок
const CORNER_W = 180;
const CORNER_H = 90;
// у полосы своя зона: только самая кромка сверху
const TOP_ZONE = 24;
// над очередью виджет выезжает только из этой кромки, ниже уже кнопки очереди
const QUEUE_TOP_ZONE = 12;

interface TitleBarProps {
  // hidden: кнопки в углах окна, normal: тонкая полоса над рабочей областью
  mode: 'hidden' | 'normal';
  // выбранный режим: неактивный экземпляр остаётся смонтированным и плавно уходит
  active?: boolean;
}

export function TitleBar({ mode, active = true }: TitleBarProps) {
  const autoHide = useStore((s) => s.appearance.layout.controlsAutoHide);
  const background = useStore((s) => s.appearance.background);
  const cleanBg = background.mode === 'none';
  // с фоном полоса стеклянная: полупрозрачная плашка и размытие под ней.
  // bg-bg-secondary/30 не работает: у цвета из css-переменной нет альфы
  const glassBlur = !cleanBg && background.elementBlur > 0;
  const glassStyle = cleanBg
    ? undefined
    : {
        ['--panel-blur' as string]: `${background.elementBlur}px`,
        backgroundColor: 'color-mix(in srgb, var(--bg-secondary) 38%, transparent)',
      };
  // скрытый режим: история и кнопки окна в одном виджете у правого верхнего угла.
  // полоса: пока тянут окно, не прячем её до конца перетаскивания
  const [shown, setShown] = useState(false);
  const dragging = useRef(false);
  const [modeWindow, setModeWindow] = useState<'windowed' | 'maximized' | 'fullscreen'>('windowed');
  const widgetRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);

  // история навигации: idx из стейта роутера, максимум помним,
  // чтобы понять, есть ли куда идти вперёд после возврата
  const navigate = useNavigate();
  const location = useLocation();
  const historyIdx = useMemo(
    () => (window.history.state as { idx?: number } | null)?.idx ?? 0,
    [location],
  );
  const maxIdx = useRef(historyIdx);
  useEffect(() => {
    if (historyIdx > maxIdx.current) maxIdx.current = historyIdx;
  }, [historyIdx]);

  // три состояния окна: оконный, на весь экран, полноэкранный
  const syncMode = useCallback(() => {
    Promise.all([appWindow.isFullscreen(), appWindow.isMaximized()])
      .then(([full, maximized]) => {
        setModeWindow(full ? 'fullscreen' : maximized ? 'maximized' : 'windowed');
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    syncMode();
    const unlisten = appWindow.onResized(syncMode);
    return () => {
      void unlisten.then((off) => off()).catch(() => {});
    };
  }, [syncMode]);

  // скрытый режим: виджет проявляется, когда курсор подошёл к правому верхнему углу
  // или уже лежит на нём. задержек нет, как у выдвигающегося рельса
  // после смены режима неактивный заголовок не должен помнить старый показ
  useEffect(() => {
    if (!active) setShown(false);
  }, [active]);

  useEffect(() => {
    if (!autoHide || mode !== 'hidden' || !active) return;
    const overBlock = (el: HTMLDivElement | null, x: number, y: number) => {
      const rect = el?.getBoundingClientRect();
      if (!rect || rect.width === 0) return false;
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };
    // пока курсор за окном, mousemove от webview может приходить с координатами
    // снаружи: такие события не должны прятать виджет, ждём возврата в окно
    let outside = false;
    const onMove = (e: MouseEvent) => {
      if (outside) return;
      if (
        e.clientX < 0 ||
        e.clientY < 0 ||
        e.clientX > window.innerWidth ||
        e.clientY > window.innerHeight
      )
        return;
      const nearTop = e.clientY <= CORNER_H;
      // над открытой очередью виджет выезжает только из самой верхней кромки:
      // иначе он раскрывается, когда тянешься к кнопкам шапки очереди
      const inQueue = !!(e.target as HTMLElement | null)?.closest?.('[data-queue-panel]');
      const cornerHit =
        nearTop &&
        e.clientX >= window.innerWidth - CORNER_W &&
        (!inQueue || e.clientY <= QUEUE_TOP_ZONE);
      setShown(cornerHit || overBlock(widgetRef.current, e.clientX, e.clientY));
    };
    // за пределы окна не прячем: курсор вернётся, и решение примет mousemove
    const onLeave = () => {
      outside = true;
    };
    const onEnter = () => {
      outside = false;
    };
    window.addEventListener('mousemove', onMove);
    document.addEventListener('mouseleave', onLeave);
    document.addEventListener('mouseenter', onEnter);
    return () => {
      window.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseleave', onLeave);
      document.removeEventListener('mouseenter', onEnter);
    };
  }, [autoHide, mode, active]);

  // полоса прячется как выдвигающийся сайдбар: выезжает от верхней кромки окна
  // и держится, пока курсор на ней самой. пока тянут окно - не прячем
  useEffect(() => {
    if (!autoHide || mode !== 'normal' || !active) return;
    // пока курсор за окном, mousemove от webview может приходить с координатами
    // снаружи: такие события не должны прятать полосу, ждём возврата в окно
    let outside = false;
    const onMove = (e: MouseEvent) => {
      if (outside || dragging.current) return;
      if (
        e.clientX < 0 ||
        e.clientY < 0 ||
        e.clientX > window.innerWidth ||
        e.clientY > window.innerHeight
      )
        return;
      const rect = barRef.current?.getBoundingClientRect();
      const overBar =
        !!rect && rect.width > 0 && e.clientX >= rect.left && e.clientX <= rect.right &&
        e.clientY >= rect.top && e.clientY <= rect.bottom;
      setShown(e.clientY <= TOP_ZONE || overBar);
    };
    // отпустили кнопку мыши: дальше решает следующий mousemove
    const onUp = () => {
      dragging.current = false;
      // после перетаскивания курсор снова над окном, даже если mouseleave успел прийти
      outside = false;
    };
    // за пределы окна не прячем: курсор вернётся, и решение примет mousemove
    const onLeave = () => {
      outside = true;
    };
    const onEnter = () => {
      outside = false;
    };
    window.addEventListener('mousemove', onMove);
    document.addEventListener('mouseleave', onLeave);
    document.addEventListener('mouseenter', onEnter);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseleave', onLeave);
      document.removeEventListener('mouseenter', onEnter);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
    };
  }, [autoHide, mode, active]);

  // открыт: режим выбран и либо автопоказ выключен, либо курсор его вызвал
  const open = active && (!autoHide || shown);

  const handleMinimize = async () => {
    try { await appWindow.minimize(); } catch {}
  };

  // цепочка: на весь экран <-> полноэкранный, оконный только предлагает развернуться
  const handleCycle = async () => {
    try {
      if (modeWindow === 'windowed') {
        await appWindow.maximize();
      } else if (modeWindow === 'maximized') {
        // из maximized полноэкранный на винде иначе остаётся в размере maximized
        await appWindow.unmaximize();
        await appWindow.setFullscreen(true);
      } else {
        await appWindow.setFullscreen(false);
        await appWindow.maximize();
      }
    } catch {}
    // событие resize может не прийти, состояние подтягиваем сами
    window.setTimeout(syncMode, 150);
  };

  const cycleIcon =
    modeWindow === 'windowed' ? 'square' : modeWindow === 'maximized' ? 'maximize' : 'minimize';
  const cycleLabel =
    modeWindow === 'windowed'
      ? 'развернуть на весь экран'
      : modeWindow === 'maximized'
        ? 'полноэкранный режим'
        : 'вернуть на весь экран';

  const handleClose = async () => {
    try { await flushLibrarySave(); } catch {}
    try { await saveNow(); } catch {}
    try { await appWindow.close(); } catch {}
  };

  const handleBack = () => {
    if (historyIdx > 0) navigate(-1);
  };

  const handleForward = () => {
    if (historyIdx < maxIdx.current) navigate(1);
  };

  // начали тянуть окно за полосу: прятать её до конца перетаскивания нельзя
  const handleBarPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).hasAttribute('data-tauri-drag-region')) {
      dragging.current = true;
      setShown(true);
    }
  };

  const historyControls = (
    <>
      <button
        onClick={handleBack}
        disabled={historyIdx <= 0}
        className={`${btnBase} disabled:pointer-events-none disabled:opacity-35`}
        aria-label="назад"
      >
        <Icon name="chevron-left" size={14} />
      </button>

      <button
        onClick={handleForward}
        disabled={historyIdx >= maxIdx.current}
        className={`${btnBase} disabled:pointer-events-none disabled:opacity-35`}
        aria-label="вперёд"
      >
        <Icon name="chevron-right" size={14} />
      </button>
    </>
  );

  const controls = (
    <>
      <button onClick={handleMinimize} className={btnBase} aria-label="свернуть">
        <Icon name="minus" size={12} />
      </button>

      <button onClick={handleCycle} className={btnBase} aria-label={cycleLabel}>
        <Icon name={cycleIcon} size={modeWindow === 'windowed' ? 10 : 12} />
      </button>

      <button
        onClick={handleClose}
        className={`${btnBase} hover:bg-red-500 hover:text-white`}
        aria-label="закрыть"
      >
        <Icon name="x" size={12} />
      </button>
    </>
  );

  if (mode === 'normal') {
    return (
      <div
        inert={!open}
        className={`grid flex-shrink-0 transition-[grid-template-rows] duration-200 ease-out ${
          open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
        }`}
      >
        <div className="overflow-hidden">
          <div
            ref={barRef}
            data-tauri-drag-region
            onPointerDown={handleBarPointerDown}
            style={glassStyle}
            className={`relative z-20 mb-2 flex h-9 items-center gap-0.5 rounded-xl px-1.5 ${
              cleanBg ? 'bg-bg-secondary' : ''
            } ${glassBlur ? 'panel-blur' : ''}`}
          >
            {/* середина тянет окно, история и кнопки окна стоят справа:
                у левого края их перекрывал бы выдвигающийся рельс */}
            <div data-tauri-drag-region className="h-full min-w-0 flex-1" />

            {historyControls}
            {controls}
          </div>
        </div>
      </div>
    );
  }

  // скрытый режим: один виджет в правом верхнем углу рабочей области,
  // история стоит левее кнопок окна, как в полосе
  return (
    <div
      ref={widgetRef}
      inert={!open}
      style={{ ['--panel-blur' as string]: `${background.elementBlur}px` }}
      className={`absolute right-0 top-0 z-50 flex items-center gap-0.5 rounded-bl-2xl px-1 py-1 transition-[opacity,transform] duration-200 ease-out ${
        cleanBg ? 'bg-bg-elevated' : 'bg-bg-primary/95'
      } ${!cleanBg && background.elementBlur > 0 ? 'panel-blur' : ''} ${
        open ? 'translate-y-0 opacity-100' : 'pointer-events-none -translate-y-2 opacity-0'
      }`}
    >
      {historyControls}
      {controls}
    </div>
  );
}
