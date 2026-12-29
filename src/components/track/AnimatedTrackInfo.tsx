import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

export function MarqueeText({
  text,
  content,
  className = '',
  style,
  onClick,
  pxPerSec = 55,
}: {
  text: string;
  // готовая разметка вместо текста, например подсветка совпадений поиска
  content?: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  onClick?: () => void;
  pxPerSec?: number;
}) {
  const wrapRef = useRef<HTMLSpanElement>(null);
  const outerRef = useRef<HTMLSpanElement>(null);
  const innerRef = useRef<HTMLSpanElement>(null);
  const [delta, setDelta] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [atEnd, setAtEnd] = useState(false);

  const measure = useCallback(() => {
    if (!outerRef.current || !innerRef.current) return;
    const diff = innerRef.current.scrollWidth - outerRef.current.clientWidth;
    setDelta(Math.max(0, diff));
  }, []);

  useLayoutEffect(() => {
    measure();
  }, [text, measure]);

  // пересчёт и при смене текста, и при смене ширины слота или загрузке шрифта
  useEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;
    const observer = new ResizeObserver(measure);
    observer.observe(outer);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [measure]);

  useEffect(() => {
    if (!hovered) setAtEnd(false);
  }, [hovered]);

  // выход считаем по своей геометрии, а не по mouseleave: полоска перетаскивания окна
  // лежит поверх верхней части текста и забирает курсор, из-за чего ховер срывался
  useEffect(() => {
    if (!hovered) return;
    const onMove = (e: PointerEvent) => {
      const el = wrapRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
        setHovered(false);
      }
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => window.removeEventListener('pointermove', onMove);
  }, [hovered]);

  // ширины масок это зарегистрированные свойства, поэтому переходятся стопы градиента
  const maskStyle = useMemo<React.CSSProperties>(() => {
    if (delta <= 0) return {};
    const gradient =
      'linear-gradient(to right, transparent 0px, black var(--fade-l), black calc(100% - var(--fade-r)), transparent 100%)';
    return {
      maskImage: gradient,
      WebkitMaskImage: gradient,
      '--fade-l': hovered ? '14px' : '0px',
      '--fade-r': hovered && atEnd ? '0px' : '14px',
      transition: '--fade-l 220ms ease, --fade-r 220ms ease',
    } as React.CSSProperties;
  }, [delta, hovered, atEnd]);

  return (
    // зона ховера это внешний прямоугольник: ему можно добавить padding с компенсирующим
    // отрицательным margin, чтобы курсор брался чуть выше и ниже самих букв
    <span
      ref={wrapRef}
      className={`relative block min-w-0 ${className}`}
      style={style}
      onMouseEnter={() => {
        measure();
        setHovered(true);
      }}
    >
      <span
        ref={outerRef}
        className="block min-w-0 overflow-hidden text-left"
        style={maskStyle}
      >
        <span
          ref={innerRef}
          onClick={onClick}
          className={`inline-block whitespace-nowrap ${onClick ? 'cursor-pointer' : ''}`}
          onTransitionEnd={(e) => {
            if (e.target === e.currentTarget && e.propertyName === 'transform') {
              setAtEnd(hovered && delta > 0);
            }
          }}
          style={{
            transform: hovered && delta > 0 ? `translateX(-${delta + 4}px)` : 'translateX(0)',
            transition: hovered
              ? `transform ${Math.max(1000, (delta / pxPerSec) * 1000)}ms linear`
              : 'transform 300ms ease',
          }}
        >
          {content ?? text}
        </span>
      </span>
    </span>
  );
}
