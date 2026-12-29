import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';

export interface ContextMenuItem {
  // стабильный ключ и способ отличать пункты в тестах и логах
  id?: string;
  label: string;
  icon?: string;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  // постоянная подсветка выбранного значения, например уже поставленный лайк
  active?: boolean;
}

interface Props {
  x: number;
  y: number;
  items: ContextMenuItem[];
  anchor?: HTMLElement;
  onClose: () => void;
  forceClose?: number;
}

export function ContextMenu({ x, y, items, anchor, onClose, forceClose }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);
  const transparent = usePanelsTransparent();

  // меню переиспользуется при открытии на другой строке: старый таймер закрытия
  // не должен погасить новое меню
  useEffect(() => {
    closingRef.current = false;
    setClosing(false);
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, [x, y, items]);

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    },
    []
  );

  // позицию считаем до отрисовки: иначе меню на один кадр видно у курсора
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;

    const rect = el.getBoundingClientRect();
    let px = x;
    let py = y;
    if (px + rect.width > window.innerWidth - 8) px = window.innerWidth - rect.width - 8;
    if (py + rect.height > window.innerHeight - 8) py = window.innerHeight - rect.height - 8;
    if (px < 8) px = 8;
    if (py < 8) py = 8;
    setPos({ x: px, y: py });
  }, [x, y]);

  const startClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    closeTimerRef.current = window.setTimeout(onClose, 120);
  }, [onClose]);

  useEffect(() => {
    if (forceClose && forceClose > 0) {
      startClose();
    }
  }, [forceClose, startClose]);

  // фокус на первом пункте: меню можно закрыть и пройти стрелками
  useEffect(() => {
    const first = ref.current?.querySelector<HTMLButtonElement>('button:not(:disabled)');
    first?.focus({ preventScroll: true });
  }, [items]);

  // выдвигающийся сайдбар сдвигает контент: меню едет вместе со строкой.
  // обычный скролл при этом закрывает меню, поэтому движение гасим на закрытии
  useEffect(() => {
    if (!anchor) return;

    let raf = 0;
    let last = anchor.getBoundingClientRect();

    const tick = () => {
      if (closingRef.current || !anchor.isConnected) return;
      const rect = anchor.getBoundingClientRect();
      const dx = rect.left - last.left;
      const dy = rect.top - last.top;
      if (dx || dy) {
        last = rect;
        setPos((prev) => {
          const width = ref.current?.offsetWidth ?? 0;
          const height = ref.current?.offsetHeight ?? 0;
          return {
            x: Math.min(Math.max(8, prev.x + dx), Math.max(8, window.innerWidth - width - 8)),
            y: Math.min(Math.max(8, prev.y + dy), Math.max(8, window.innerHeight - height - 8)),
          };
        });
      }
      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [anchor]);

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target)) return;
      startClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        startClose();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;

      const buttons = Array.from(
        ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []
      );
      if (!buttons.length) return;
      e.preventDefault();

      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      let next = index;
      if (e.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % buttons.length;
      if (e.key === 'ArrowUp') next = index <= 0 ? buttons.length - 1 : index - 1;
      if (e.key === 'Home') next = 0;
      if (e.key === 'End') next = buttons.length - 1;
      buttons[next]?.focus({ preventScroll: true });
    };
    const onScroll = () => startClose();

    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);

    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [startClose]);

  return createPortal(
    <div
      ref={ref}
      role="menu"
      style={{ top: pos.y, left: pos.x }}
      className={`fixed z-[9999] min-w-[180px] border border-border-subtle rounded-xl py-1 shadow-2xl ${
        transparent ? 'bg-bg-card/80 backdrop-blur-xl' : 'bg-bg-card'
      } ${closing ? 'animate-menu-exit' : 'animate-menu-enter'}`}
    >
      {items.map((item) => (
        <button
          key={item.id ?? item.label}
          type="button"
          role="menuitem"
          disabled={item.disabled}
          aria-current={item.active ? 'true' : undefined}
          onClick={() => {
            if (item.disabled) return;
            startClose();
            item.onClick();
          }}
          className={`w-full flex items-center gap-2 px-3 py-2 text-sm text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent-primary)] disabled:cursor-default disabled:opacity-40 ${
            item.danger
              ? 'text-red-400 hover:bg-red-500/10'
              : item.active
                ? 'bg-[var(--accent-muted)] text-[var(--accent-primary)]'
                : 'text-text-secondary hover:bg-[var(--accent-muted)] hover:text-[var(--accent-primary)]'
          }`}
        >
          {item.icon && (
            <Icon name={item.icon} size={14} className={item.danger ? 'text-red-400' : ''} />
          )}
          <span className="flex-1 truncate">{item.label}</span>
        </button>
      ))}
    </div>,
    document.body
  );
}
