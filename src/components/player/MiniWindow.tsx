import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Icon } from '@components/ui/Icon';
import { MorphPlayIcon } from '@components/ui/MorphPlayIcon';
import { MarqueeText } from '@components/track/AnimatedTrackInfo';
import { ensureFontFaces } from '@lib/appearance/fonts';

type MiniBackdrop = 'theme' | 'cover' | 'image';

interface MiniState {
  trackId: number | null;
  title: string;
  artist: string;
  cover: string | null;
  isPlaying: boolean;
  isLoading: boolean;
  hasTrack: boolean;
  position: number;
  duration: number;
  rate: number;
  fontFamily: string;
  fontCustomUrl: string | null;
  fontWeight: number;
  fontTracking: number;
  backdrop: MiniBackdrop;
  backdropImage: string | null;
  backdropDim: number;
  theme: Record<string, string>;
  motion: boolean;
}

const EMPTY: MiniState = {
  trackId: null,
  title: 'ничего не играет',
  artist: '',
  cover: null,
  isPlaying: false,
  isLoading: false,
  hasTrack: false,
  position: 0,
  duration: 0,
  rate: 1,
  fontFamily: 'var(--ui-font)',
  fontCustomUrl: null,
  fontWeight: 400,
  fontTracking: 0,
  backdrop: 'theme',
  backdropImage: null,
  backdropDim: 35,
  theme: {},
  motion: true,
};

// копия CONTROL_CLASS из оверлея liner: одна коробка и один размер иконок у всех кнопок
// цвет не анимируем: при смене темы все иконки должны перекраситься в тот же кадр
const CONTROL_CLASS =
  'flex h-[30px] w-[30px] shrink-0 cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent p-0 outline-none transition-transform duration-150 active:scale-90 disabled:cursor-default disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]';

type MiniAction = 'toggle' | 'prev' | 'next';

// спиннер загрузки без стора, как и остальные данные мини-окна
function MiniSpinner() {
  return (
    <svg width={20} height={20} viewBox="0 0 24 24" fill="none" aria-hidden className="animate-spin">
      <circle
        cx="12"
        cy="12"
        r="9"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeDasharray="42 18"
      />
    </svg>
  );
}

// позиция тикает только в этом маленьком компоненте: оверлей не перерисовывается 2 Гц
function MiniProgressFill({
  trackId,
  position,
  isPlaying,
  duration,
  rate,
  themeMode,
}: {
  trackId: number | null;
  position: number;
  isPlaying: boolean;
  duration: number;
  rate: number;
  themeMode: boolean;
}) {
  const anchorRef = useRef({ position: 0, at: 0 });
  const [now, setNow] = useState(() => performance.now());

  useEffect(() => {
    anchorRef.current = { position, at: performance.now() };
    setNow(performance.now());
  }, [trackId, position, isPlaying, duration, rate]);

  useEffect(() => {
    if (!isPlaying || duration <= 0) return;
    let id = 0;
    const stop = () => {
      if (!id) return;
      window.clearInterval(id);
      id = 0;
    };
    const start = () => {
      stop();
      if (document.hidden) return;
      setNow(performance.now());
      id = window.setInterval(() => setNow(performance.now()), 500);
    };
    const onVisibility = () => {
      if (document.hidden) stop();
      else start();
    };
    start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [isPlaying, duration]);

  const elapsed = isPlaying
    ? Math.max(0, ((now - anchorRef.current.at) / 1000) * rate)
    : 0;
  const livePosition = isPlaying
    ? Math.min(
        duration > 0 ? duration : Number.POSITIVE_INFINITY,
        anchorRef.current.position + elapsed
      )
    : anchorRef.current.position;
  const ratio = duration > 0 ? Math.min(1, Math.max(0, livePosition / duration)) : 0;

  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-y-0 left-0 z-[1] rounded-none"
      style={{
        backgroundColor: themeMode
          ? 'color-mix(in srgb, var(--accent-primary) 18%, transparent)'
          : 'rgba(255, 255, 255, 0.08)',
        width: `${ratio * 100}%`,
        transition: 'width 600ms cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    />
  );
}

// окно оверлея liner 320x56: прозрачный только внешний контур под скругление,
// фон карточки по теме, обложка или картинка пользователя только по настройкам нашего фона
export function MiniWindow() {
  const [state, setState] = useState<MiniState>(EMPTY);
  const [backdrop, setBackdrop] = useState<{ current: string | null; previous: string | null }>({
    current: null,
    previous: null,
  });
  useEffect(() => {
    ensureFontFaces();
  }, []);

  // палитра приходит из главного окна сразу при смене темы; ставим до отрисовки кадра
  useLayoutEffect(() => {
    const root = document.documentElement;
    for (const [key, value] of Object.entries(state.theme)) {
      if (value) root.style.setProperty(key, value);
    }
  }, [state.theme]);

  // свой шрифт из настроек подключается тем же именем AetherCustom
  useEffect(() => {
    const id = 'aether-mini-custom-font';
    const existing = document.getElementById(id);
    if (!state.fontCustomUrl) {
      if (existing) existing.remove();
      return;
    }
    let node = existing as HTMLStyleElement | null;
    if (!node) {
      node = document.createElement('style');
      node.id = id;
      document.head.appendChild(node);
    }
    node.textContent = `@font-face { font-family: "AetherCustom"; src: url(${JSON.stringify(
      state.fontCustomUrl
    )}); font-display: swap; }`;
  }, [state.fontCustomUrl]);

  useEffect(() => {
    let disposed = false;
    let offState: (() => void) | undefined;

    void (async () => {
      try {
        const unlisten = await listen<MiniState>('mini:state', (event) => {
          if (event.payload) setState(event.payload);
        });
        if (disposed) {
          unlisten();
          return;
        }
        offState = unlisten;
        await emit('mini:ready');
      } catch {}
    })();

    return () => {
      disposed = true;
      offState?.();
    };
  }, []);

  // фон из обложки меняется медленнее обложки: новый слой проявляется поверх старого
  useEffect(() => {
    if (state.backdrop !== 'cover') {
      setBackdrop({ current: null, previous: null });
      return;
    }
    setBackdrop((prev) =>
      prev.current === state.cover ? prev : { current: state.cover, previous: prev.current }
    );
  }, [state.backdrop, state.cover]);

  const send = (action: MiniAction) => {
    void emit('mini:action', { action }).catch(() => {});
  };

  const themeMode = state.backdrop === 'theme';
  // небольшой затемняющий слой обязателен поверх картинки, иначе светлый фон съедает белый текст
  const dim = Math.max(0.25, Math.min(90, Math.max(0, state.backdropDim)) / 100);

  const titleColor = themeMode ? 'text-text-primary' : 'text-white';
  const subColor = themeMode ? 'text-text-tertiary' : 'text-white/50';
  // Icon резолвит text-text-* в акцент, поэтому цвет иконок задаем css-переменными темы явно
  const noteColor = 'text-[var(--accent-primary)] opacity-70';
  const controlIdle = 'text-[var(--accent-primary)] hover:brightness-125';

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement).closest('button')) return;
    void getCurrentWindow().startDragging().catch(() => {});
  };

  const backdropStyle = (fit: 'cover' | 'contain') => ({
    position: 'absolute' as const,
    inset: '-48px',
    width: 'calc(100% + 96px)',
    height: 'calc(100% + 96px)',
    objectFit: fit,
    filter: 'blur(22px) saturate(1.3)',
  });

  return (
    <div
      onPointerDown={handlePointerDown}
      style={{
        fontFamily: state.fontFamily || 'var(--ui-font)',
        fontWeight: state.fontWeight,
        letterSpacing: `${state.fontTracking}px`,
      }}
      className="relative m-0 flex h-screen w-screen select-none flex-col justify-start overflow-hidden border-0 bg-transparent p-1 antialiased"
    >
      <div
        className="relative z-10 flex w-full shrink-0 flex-col overflow-hidden rounded-[16px]"
        style={{
          height: 48,
          backgroundColor: themeMode ? 'var(--bg-card)' : 'transparent',
          transformOrigin: 'center center',
        }}
      >
        {/* фон из обложки или картинки пользователя только когда он включен в нашей системе */}
        <div className="pointer-events-none absolute inset-0 z-0 overflow-hidden">
          {state.backdrop === 'cover' && (
            <>
              {backdrop.previous && (
                <img
                  src={backdrop.previous}
                  alt=""
                  draggable={false}
                  style={backdropStyle('cover')}
                />
              )}
              {backdrop.current && (
                <img
                  key={backdrop.current}
                  src={backdrop.current}
                  alt=""
                  draggable={false}
                  className="mini-backdrop-in"
                  style={backdropStyle('cover')}
                />
              )}
              <div
                className="absolute inset-0"
                style={{ backgroundColor: `rgba(0, 0, 0, ${dim})` }}
              />
            </>
          )}

          {state.backdrop === 'image' && state.backdropImage && (
            <>
              <img
                src={state.backdropImage}
                alt=""
                draggable={false}
                style={backdropStyle('cover')}
              />
              <div
                className="absolute inset-0"
                style={{ backgroundColor: `rgba(0, 0, 0, ${dim})` }}
              />
            </>
          )}
        </div>

        {/* полоса прогресса: прямоугольная заливка на всю высоту карточки */}
        <MiniProgressFill
          trackId={state.trackId}
          position={state.position}
          isPlaying={state.isPlaying}
          duration={state.duration}
          rate={state.rate}
          themeMode={themeMode}
        />

        <div className="relative z-[2] flex h-full w-full items-center justify-between pl-[5px] pr-[10px]">
          <div className="flex min-w-0 flex-1 cursor-default items-center gap-[10px] overflow-hidden pr-2">
            <div
              className={`relative h-[38px] w-[38px] shrink-0 overflow-hidden rounded-[10px] ${
                themeMode ? 'bg-white/[0.06]' : 'bg-[#16161a]'
              }`}
            >
              {state.cover ? (
                <img
                  key={state.cover}
                  src={state.cover}
                  alt=""
                  draggable={false}
                  className="mini-cover-in pointer-events-none h-full w-full select-none object-cover"
                />
              ) : (
                <div
                  className={`flex h-full w-full select-none items-center justify-center text-[11px] ${noteColor}`}
                >
                  ♪
                </div>
              )}
            </div>

            <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] overflow-hidden">
              <div
                key={state.trackId ?? 'none'}
                className="mini-text-in col-start-1 row-start-1 flex min-w-0 flex-col justify-center"
              >
                <MarqueeText
                  text={state.title}
                  className={`w-full text-[13px] leading-[16px] ${titleColor}`}
                  style={{ fontWeight: state.fontWeight }}
                  pxPerSec={55}
                />
                <MarqueeText
                  text={state.artist || '\u00a0'}
                  className={`mt-px w-full text-[11px] leading-[14px] ${subColor}`}
                  style={{ fontWeight: Math.max(300, state.fontWeight - 100) }}
                  pxPerSec={55}
                />
              </div>
            </div>
          </div>

          <div
            className="flex shrink-0 items-center gap-[2px] pl-1"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              onClick={() => send('prev')}
              disabled={!state.hasTrack}
              aria-label="предыдущий трек"
              className={`${CONTROL_CLASS} ${controlIdle}`}
            >
              <Icon name="skip-back" size={18} filled />
            </button>

            <button
              type="button"
              onClick={() => send('toggle')}
              disabled={!state.hasTrack || state.isLoading}
              aria-label={state.isPlaying ? 'пауза' : 'воспроизвести'}
              className={`${CONTROL_CLASS} text-[var(--accent-primary)]`}
            >
              <span
                className={`flex items-center justify-center transition-transform ${
                  state.isPlaying ? '' : 'translate-x-px'
                }`}
              >
                {state.isLoading ? (
                  <MiniSpinner />
                ) : (
                  <MorphPlayIcon
                    playing={state.isPlaying}
                    size={20}
                    motion={state.motion}
                  />
                )}
              </span>
            </button>

            <button
              type="button"
              onClick={() => send('next')}
              disabled={!state.hasTrack}
              aria-label="следующий трек"
              className={`${CONTROL_CLASS} ${controlIdle}`}
            >
              <Icon name="skip-forward" size={18} filled />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
