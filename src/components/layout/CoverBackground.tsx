import { useEffect, useRef, type CSSProperties } from 'react';
import { useStore } from '@store/store';
import { cssImageUrl, localCoverSrc, normalizeImageUrl } from '@lib/format';
import { useCoverBackground, COVER_FADE_MS, type CoverLayer } from '@hooks/ui/useCoverBackground';
import { useProxyReady } from '@hooks/app/useProxySync';
import { useCoverPalette } from '@hooks/ui/useCoverPalette';
import type { BackgroundBlurType } from '@store/slices/appearance';

// слой рисуется уменьшенным и растягивается, растр заметно дешевле полного
const SCALE = 4;
const SOURCE_PERCENT = 40;
// ниже этого радиуса растянутый растр заметен, рисуем в размер контейнера
const OPTIMIZED_FROM = 12;

// тип размытия это разный фильтр: стекло насыщает и подсвечивает, туман смягчает контраст
function blurFilter(amount: number, type: BackgroundBlurType, saturate: number): string {
  const base = `blur(${amount}px)`;
  if (type === 'glass') return `${base} saturate(${saturate * 1.15}) brightness(1.06) contrast(1.04)`;
  if (type === 'fog') return `${base} saturate(${saturate * 0.6}) contrast(0.86) brightness(1.12)`;
  return `${base} saturate(${saturate})`;
}

function ImageLayer({
  source,
  amount,
  type,
  durationMs,
  outgoing = false,
  onDone,
}: {
  source: CoverLayer;
  amount: number;
  type: BackgroundBlurType;
  durationMs: number;
  outgoing?: boolean;
  onDone?: () => void;
}) {
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  // страховка для режимов без анимации: animationend тогда не придет
  useEffect(() => {
    if (!outgoing) return;
    const timer = window.setTimeout(() => doneRef.current?.(), durationMs + 300);
    return () => window.clearTimeout(timer);
  }, [outgoing, durationMs]);
  const optimized = amount >= OPTIMIZED_FROM;
  const radius = optimized ? amount / SCALE : amount;
  // испеченная текстура мелкая: ее и растягиваем, исходник оставляем для малого размытия
  const url = optimized && source.texture ? source.texture : source.url;

  const geometry: CSSProperties = optimized
    ? {
        width: `${SOURCE_PERCENT}%`,
        height: `${SOURCE_PERCENT}%`,
        left: '50%',
        top: '50%',
        transform: `translate(-50%, -50%) scale(${SCALE})`,
      }
    : { inset: '-24px' };

  return (
    <div
      className={`cover-layer absolute ${outgoing ? 'cover-layer-exit' : 'cover-layer-enter'}`}
      onAnimationEnd={(event) => {
        if (outgoing && event.target === event.currentTarget) doneRef.current?.();
      }}
      style={{
        ...geometry,
        backgroundImage: `url("${url}")`,
        backgroundSize: 'cover',
        backgroundPosition: 'center',
        backgroundRepeat: 'no-repeat',
        filter: blurFilter(radius, type, 1.25),
        // при кроссфейде слои меняются ровно столько, сколько длится фейд
        animationDuration: `${durationMs}ms`,
      }}
    />
  );
}

export function CoverBackground() {
  const proxyReady = useProxyReady();
  const mode = useStore((s) => s.appearance.background.mode);
  const blur = useStore((s) => s.appearance.background.blur);
  const blurType = useStore((s) => s.appearance.background.blurType);
  const dim = useStore((s) => s.appearance.background.dim);
  const vignette = useStore((s) => s.appearance.background.vignette);
  const imagePath = useStore((s) => s.appearance.background.imagePath);
  const imageUrl = useStore((s) => s.appearance.background.imageUrl);
  const crop = useStore((s) => s.appearance.background.crop);
  const coverEnabled = useStore((s) => s.coverBackground.enabled);
  const coverOpacity = useStore((s) => s.coverBackground.opacity);
  const artwork = useStore(
    (s) => s.player.currentTrack?.artwork_url || s.player.currentTrack?.user?.avatar_url || null
  );
  const preview = useStore((s) => s.player.transitionPreview);

  const coverActive = mode === 'cover' && coverEnabled && proxyReady;
  // при кроссфейде фон уходит на входящую обложку с начала фейда, а не после коммита трека
  const incoming = preview
    ? preview.track.artwork_url || preview.track.user?.avatar_url || null
    : null;
  const nextFadeMs = preview
    ? Math.max(COVER_FADE_MS, preview.startedAt + preview.fadeSecs * 1000 - performance.now())
    : COVER_FADE_MS;
  const { current, outgoing, fadeMs, retire } = useCoverBackground(
    coverActive ? incoming ?? artwork : null,
    nextFadeMs,
    blur >= OPTIMIZED_FROM
  );
  // подсветка фона цветом обложки: размытый растр уже усреднен, но тон
  // задает именно палитра, поэтому фон не выглядит серым. слой уже берет
  // локальную копию с диска, если она есть
  const palette = useCoverPalette(
    coverActive && current ? current.url : null
  );

  const imageSrc = localCoverSrc(imagePath) ?? normalizeImageUrl(imageUrl);
  const visible = mode !== 'none' && (mode !== 'image' || Boolean(imageSrc));

  if (!visible) return null;

  const imageCrop = crop === 'fit' ? 'contain' : crop === 'center' ? 'auto' : 'cover';

  return (
    <div
      aria-hidden="true"
      data-potato-hide
      className="pointer-events-none absolute inset-0 overflow-hidden"
      style={{ ['--cover-opacity' as string]: String(coverOpacity) }}
    >
      <div className="absolute inset-0">
        {mode === 'cover' && (
          <>
            {outgoing.map((item) => (
              <ImageLayer
                key={`out-${item.id}`}
                source={item.layer}
                amount={blur}
                type={blurType}
                durationMs={item.fadeMs}
                outgoing
                onDone={() => retire(item.id)}
              />
            ))}
            {current && (
              <ImageLayer
                key={`curr-${current.url}`}
                source={current}
                amount={blur}
                type={blurType}
                durationMs={fadeMs}
              />
            )}
          </>
        )}

        {mode === 'image' && imageSrc && (
          // слой шире окна на радиус блюра, иначе размытие съедает края и дает рамку
          <div
            className="absolute"
            style={{
              inset: -Math.max(24, blur),
              backgroundImage: cssImageUrl(imageSrc),
              backgroundSize: imageCrop,
              backgroundPosition: 'center',
              backgroundRepeat: 'no-repeat',
              filter: blurFilter(blur, blurType, 1.1),
            }}
          />
        )}
      </div>

      {/* тон обложки: два радиальных пятна в ее цветах, слабые настолько,
          чтобы не спорить с размытием */}
      {mode === 'cover' && palette && (
        <div
          className="absolute inset-0"
          style={{
            opacity: 0.22 * (coverOpacity || 1),
            backgroundImage: `radial-gradient(120% 90% at 50% 0%, ${palette.primary}, transparent 68%), radial-gradient(90% 70% at 82% 100%, ${palette.secondary}, transparent 62%)`,
          }}
        />
      )}

      {/* стекло это не только фильтр: сверху лежит светлая подсветка угла */}
      {blurType === 'glass' && (
        <div
          className="absolute inset-0"
          style={{
            backgroundImage:
              'radial-gradient(120% 80% at 15% 0%, rgba(255,255,255,0.09), transparent 62%)',
          }}
        />
      )}

      {/* затемнение ровным слоем: градиент давал видимую полосу и разную яркость по высоте */}
      {dim > 0 && (
        <div
          className="absolute inset-0"
          style={{
            backgroundColor: `color-mix(in srgb, var(--bg-primary) ${Math.round(dim)}%, transparent)`,
          }}
        />
      )}

      {vignette > 0 && (
        <div
          className="absolute inset-0"
          style={{
            backgroundImage: `radial-gradient(ellipse at center, transparent 42%, color-mix(in srgb, var(--bg-primary) ${Math.round(
              vignette * 0.9
            )}%, transparent) 100%)`,
          }}
        />
      )}
    </div>
  );
}
