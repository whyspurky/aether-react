import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@components/ui/Icon';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';
import { useSleepTimer } from '@store/sleepTimer';
import { api } from '@lib/api';

const OPTIONS = [1, 5, 15, 30, 60];

function labelFor(min: number): string {
  if (min === 1) return '1 минута';
  return `${min} минут`;
}

function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

type Menu = 'main' | 'timer' | null;

interface Pos {
  right: number;
  bottom: number;
}

export function SleepTimerControl() {
  const endsAt = useSleepTimer((s) => s.endsAt);
  const minutes = useSleepTimer((s) => s.minutes);
  const start = useSleepTimer((s) => s.start);
  const cancel = useSleepTimer((s) => s.cancel);
  const transparent = usePanelsTransparent();

  const [menu, setMenu] = useState<Menu>(null);
  const [now, setNow] = useState(() => Date.now());
  const [pos, setPos] = useState<Pos | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const active = endsAt !== null;
  const remaining = active ? Math.max(0, endsAt - now) : 0;
  const tip = active ? `ещё, таймер сна: ${formatRemaining(remaining)}` : 'ещё';

  // обратный отсчет раз в секунду, пока таймер идет
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);

  // меню в портале над кнопкой: и главное, и выбор таймера живут на одном месте
  useEffect(() => {
    if (!menu) return;

    const place = () => {
      const rect = buttonRef.current?.getBoundingClientRect();
      if (!rect) return;
      setPos({
        right: Math.max(8, window.innerWidth - rect.right),
        bottom: Math.max(8, window.innerHeight - rect.top + 8),
      });
    };

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenu(null);
        buttonRef.current?.focus();
      }
    };

    place();
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', place);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', place);
    };
  }, [menu]);

  const optionClass = (selected: boolean) =>
    `flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
      selected
        ? 'bg-[var(--accent-muted)] text-[var(--accent-primary)]'
        : 'text-text-secondary hover:bg-white/[0.06] hover:text-text-primary'
    }`;

  const itemClass =
    'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-text-secondary transition-colors duration-150 hover:bg-white/[0.06] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]';

  const surface = transparent ? 'bg-bg-card/80 backdrop-blur-xl' : 'bg-bg-card';

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setMenu((value) => (value ? null : 'main'))}
        aria-label={tip}
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        data-tooltip={tip}
        data-tooltip-side="top"
        className={`relative flex h-8 w-8 items-center justify-center rounded-md transition-ui duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
          active
            ? 'bg-[var(--accent-muted)] text-[var(--accent-primary)]'
            : 'text-text-tertiary hover:text-text-primary'
        }`}
      >
        <Icon name="ellipsis-vertical" size={16} />
        {active && (
          <span
            aria-hidden
            className="pointer-events-none absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)]"
          />
        )}
      </button>

      {menu &&
        pos &&
        createPortal(
          menu === 'main' ? (
            <div
              ref={menuRef}
              role="menu"
              aria-label="дополнительно"
              style={{ right: pos.right, bottom: pos.bottom }}
              className={`fixed z-[85] w-48 overflow-hidden rounded-xl border border-border-subtle p-1 shadow-xl animate-menu-enter ${surface}`}
            >
              <button
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                onClick={() => setMenu('timer')}
                className={itemClass}
              >
                <Icon name="moon" size={14} />
                <span className="flex-1">таймер сна</span>
                {active && (
                  <span className="text-[11px] tabular-nums text-text-tertiary">
                    {formatRemaining(remaining)}
                  </span>
                )}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenu(null);
                  void api.miniToggle().catch(() => {});
                }}
                className={itemClass}
              >
                <Icon name="picture-in-picture-2" size={14} />
                <span className="flex-1">мини-плеер</span>
              </button>
            </div>
          ) : (
            <div
              ref={menuRef}
              role="menu"
              aria-label="таймер сна"
              style={{ right: pos.right, bottom: pos.bottom }}
              className={`fixed z-[85] w-48 overflow-hidden rounded-xl border border-border-subtle p-1 shadow-xl animate-content-fade-in ${surface}`}
            >
              <p className="px-2.5 pb-1 pt-1.5 text-[11px] text-text-tertiary">
                {active ? `осталось ${formatRemaining(remaining)}` : 'пауза по таймеру'}
              </p>
              {OPTIONS.map((min) => {
                const selected = active && minutes === min;
                return (
                  <button
                    key={min}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    onClick={() => {
                      start(min);
                      setMenu(null);
                    }}
                    className={optionClass(selected)}
                  >
                    {labelFor(min)}
                    {selected && <Icon name="check" size={14} />}
                  </button>
                );
              })}
              {active && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    cancel();
                    setMenu(null);
                  }}
                  className="mt-1 flex w-full items-center rounded-lg border-t border-border-subtle px-2.5 pb-2 pt-2.5 text-left text-xs text-text-tertiary transition-colors duration-150 hover:bg-white/[0.06] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                >
                  выключить таймер
                </button>
              )}
            </div>
          ),
          document.body
        )}
    </>
  );
}
