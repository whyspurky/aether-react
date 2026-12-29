import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';

type Side = 'right' | 'left' | 'top' | 'bottom';

interface Tip {
  text: string;
  x: number;
  y: number;
  side: Side;
  transform: string;
}

const DELAY_MS = 350;
const OFFSET_PX = 10;

// один менеджер на все подсказки: элементы помечаются data-tooltip, title= не используем
export function TooltipHost() {
  const [tip, setTip] = useState<Tip | null>(null);
  const transparent = usePanelsTransparent();

  useEffect(() => {
    let timer: number | null = null;

    const clear = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const hide = () => {
      clear();
      setTip(null);
    };

    const onOver = (e: MouseEvent) => {
      const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-tooltip]');
      if (!target) return;
      clear();
      timer = window.setTimeout(() => {
        const text = target.getAttribute('data-tooltip');
        if (!text) return;
        const side = (target.getAttribute('data-tooltip-side') as Side | null) ?? 'right';
        const r = target.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;

        if (side === 'right') {
          setTip({ text, x: r.right + OFFSET_PX, y: cy, side, transform: 'translateY(-50%)' });
        } else if (side === 'left') {
          setTip({ text, x: r.left - OFFSET_PX, y: cy, side, transform: 'translate(-100%, -50%)' });
        } else if (side === 'top') {
          setTip({ text, x: cx, y: r.top - OFFSET_PX, side, transform: 'translate(-50%, -100%)' });
        } else {
          setTip({ text, x: cx, y: r.bottom + OFFSET_PX, side, transform: 'translate(-50%, 0)' });
        }
      }, DELAY_MS);
    };

    document.addEventListener('mouseover', onOver);
    document.addEventListener('mouseout', hide);
    document.addEventListener('mousedown', hide);
    document.addEventListener('scroll', hide, true);
    window.addEventListener('blur', hide);

    return () => {
      clear();
      document.removeEventListener('mouseover', onOver);
      document.removeEventListener('mouseout', hide);
      document.removeEventListener('mousedown', hide);
      document.removeEventListener('scroll', hide, true);
      window.removeEventListener('blur', hide);
    };
  }, []);

  if (!tip) return null;

  return createPortal(
    <div
      role="tooltip"
      className={`pointer-events-none fixed z-[90] whitespace-nowrap rounded-lg border border-border-subtle px-2 py-1 text-xs text-text-secondary shadow-lg animate-content-fade-in ${
        transparent ? 'bg-bg-elevated/95' : 'bg-bg-elevated'
      }`}
      style={{ left: tip.x, top: tip.y, transform: tip.transform }}
    >
      {tip.text}
    </div>,
    document.body
  );
}
