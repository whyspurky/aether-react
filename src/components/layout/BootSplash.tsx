import { useEffect, useState, type CSSProperties } from 'react';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';

const WORD = 'aether';

// экран загрузки: пока стор гидрируется, название собирается по буквам снизу вверх.
// гаснем по готовности экрана, без таймера на минимум
export function BootSplash() {
  const hydrated = useStoreHydrated();
  const [ready, setReady] = useState(false);
  const [gone, setGone] = useState(false);

  // один кадр после гидратации: под сплэшем уже отрисован готовый экран
  useEffect(() => {
    if (!hydrated) return;
    const raf = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(raf);
  }, [hydrated]);

  useEffect(() => {
    if (!ready) return;
    const timer = window.setTimeout(() => setGone(true), 180);
    return () => window.clearTimeout(timer);
  }, [ready]);

  if (gone) return null;

  return (
    <div
      aria-hidden
      className={`boot-splash fixed inset-0 z-[120] flex flex-col items-center justify-center bg-bg-primary ${
        ready ? 'boot-splash-out' : ''
      }`}
    >
      <div className="flex items-end text-4xl font-medium tracking-tight text-text-primary">
        {WORD.split('').map((char, index) => (
          <span
            key={index}
            className="boot-letter inline-block"
            style={{ ['--i' as string]: index } as CSSProperties}
          >
            {char}
          </span>
        ))}
      </div>
      <div className="boot-bar mt-6 h-[2px] w-24 overflow-hidden rounded-full bg-white/[0.08]">
        <span className="boot-bar-fill block h-full w-1/3 rounded-full bg-[var(--accent-primary)]" />
      </div>
    </div>
  );
}
