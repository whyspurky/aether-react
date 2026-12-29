import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { parseColor, toCss, toHex, type HslColor } from '@lib/appearance/color';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';

const FALLBACK: HslColor = { h: 210, s: 45, l: 62, a: 1 };
const PANEL_WIDTH = 224;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

// своя палитра вместо системного input[type=color]: тот открывает окно webview
// с rgb-полями и не подчиняется ни теме, ни акценту приложения
export function ColorPicker({
  value,
  onChange,
  label,
  className = '',
}: {
  value: string;
  onChange: (hex: string) => void;
  label: string;
  className?: string;
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const squareRef = useRef<HTMLDivElement | null>(null);
  const hueRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const [color, setColor] = useState<HslColor>(() => parseColor(value) ?? FALLBACK);
  const [draft, setDraft] = useState<string | null>(null);
  const colorRef = useRef(color);
  const transparent = usePanelsTransparent();
  colorRef.current = color;

  const hex = toHex(color);

  // пока панель открыта, цвет ведёт она: иначе перерисовка стора двигала бы ползунки
  useEffect(() => {
    if (open) return;
    setColor(parseColor(value) ?? FALLBACK);
  }, [value, open]);

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel) return;
    const rect = trigger.getBoundingClientRect();
    const height = panel.offsetHeight;
    let x = rect.left;
    let y = rect.bottom + 8;
    if (x + PANEL_WIDTH > window.innerWidth - 8) x = window.innerWidth - PANEL_WIDTH - 8;
    if (y + height > window.innerHeight - 8) y = rect.top - height - 8;
    setPos({ x: Math.max(8, x), y: Math.max(8, y) });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    const onScroll = () => setOpen(false);

    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);

    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [open]);

  const emit = (next: HslColor) => {
    setColor(next);
    onChange(toHex(next));
  };

  const pickSquare = (clientX: number, clientY: number) => {
    const node = squareRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    emit({
      ...colorRef.current,
      s: Math.round(clamp(((clientX - rect.left) / rect.width) * 100, 0, 100)),
      l: Math.round(clamp(100 - ((clientY - rect.top) / rect.height) * 100, 0, 100)),
    });
  };

  const pickHue = (clientX: number) => {
    const node = hueRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    emit({
      ...colorRef.current,
      h: Math.round(clamp(((clientX - rect.left) / rect.width) * 360, 0, 359)),
    });
  };

  const commitHex = () => {
    const raw = (draft ?? '').trim().replace(/^#/, '');
    if (!/^[0-9a-f]{6}$/i.test(raw)) return;
    emit(parseColor(`#${raw}`) ?? colorRef.current);
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((state) => !state)}
        aria-label={label}
        aria-expanded={open}
        className={`flex items-center gap-2 rounded-lg border border-border-subtle bg-white/[0.03] px-2 py-1 transition-colors duration-200 hover:border-border-visible focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${className}`}
      >
        <span
          aria-hidden
          className="h-5 w-5 flex-shrink-0 rounded-[4px] border border-white/15"
          style={{ backgroundColor: value }}
        />
        <span className="font-mono text-[10px] uppercase text-text-secondary">{hex}</span>
      </button>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label={label}
            style={{ top: pos.y, left: pos.x, width: PANEL_WIDTH }}
            className={`animate-menu-enter fixed z-[9999] rounded-xl border border-border-subtle p-3 shadow-2xl ${
              transparent ? 'bg-bg-card/80 backdrop-blur-xl' : 'bg-bg-card'
            }`}
          >
            <div
              ref={squareRef}
              aria-label="насыщенность и светлота"
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId);
                pickSquare(event.clientX, event.clientY);
              }}
              onPointerMove={(event) => {
                if (event.buttons === 0) return;
                pickSquare(event.clientX, event.clientY);
              }}
              className="relative h-32 w-full cursor-crosshair touch-none select-none overflow-hidden rounded-lg"
              style={{
                background: `linear-gradient(to top, #000, transparent 50%, #fff), linear-gradient(to right, hsl(${color.h} 0% 50%), hsl(${color.h} 100% 50%))`,
              }}
            >
              <span
                aria-hidden
                className="pointer-events-none absolute h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_1px_4px_rgba(0,0,0,0.5)]"
                style={{
                  left: `${color.s}%`,
                  top: `${100 - color.l}%`,
                  backgroundColor: toCss({ ...color, a: 1 }),
                }}
              />
            </div>

            <div
              ref={hueRef}
              role="slider"
              tabIndex={0}
              aria-label="оттенок"
              aria-valuemin={0}
              aria-valuemax={360}
              aria-valuenow={color.h}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                event.preventDefault();
                const step = event.key === 'ArrowRight' ? 4 : -4;
                emit({ ...colorRef.current, h: (colorRef.current.h + step + 360) % 360 });
              }}
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId);
                pickHue(event.clientX);
              }}
              onPointerMove={(event) => {
                if (event.buttons === 0) return;
                pickHue(event.clientX);
              }}
              className="relative mt-3 h-2.5 w-full cursor-pointer touch-none rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
              style={{
                background:
                  'linear-gradient(to right, #f00 0%, #ff0 17%, #0f0 33%, #0ff 50%, #00f 67%, #f0f 83%, #f00 100%)',
              }}
            >
              <span
                aria-hidden
                className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_1px_4px_rgba(0,0,0,0.5)]"
                style={{
                  left: `${(color.h / 360) * 100}%`,
                  backgroundColor: `hsl(${color.h} 100% 50%)`,
                }}
              />
            </div>

            <div className="mt-3 flex items-center gap-2">
              <span
                aria-hidden
                className="h-6 w-6 flex-shrink-0 rounded-md border border-white/15"
                style={{ backgroundColor: hex }}
              />
              <input
                type="text"
                value={draft ?? hex.slice(1).toUpperCase()}
                onChange={(event) => setDraft(event.target.value)}
                onFocus={() => setDraft(hex.slice(1).toUpperCase())}
                onBlur={() => {
                  commitHex();
                  setDraft(null);
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return;
                  commitHex();
                  setDraft(null);
                }}
                aria-label="hex цвета"
                spellCheck={false}
                maxLength={7}
                className="min-w-0 flex-1 rounded-lg border border-border-subtle bg-white/[0.04] px-2 py-1 font-mono text-[11px] uppercase text-text-primary outline-none transition-colors duration-200 focus:border-[var(--accent-primary)]"
              />
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
