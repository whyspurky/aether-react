import { useEffect, useMemo, useRef } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { api } from '@lib/api';
import { useStore } from '@store/store';
import { artworkUrl, coverCapPx } from '@lib/artwork';
import { resolveFontStack } from '@lib/appearance/fonts';
import { localCoverSrc, normalizeImageUrl } from '@lib/format';
import { getLivePosition } from '@lib/playbackPosition';
import { useCachedCover } from '@hooks/ui/useCachedCover';

export type MiniBackdrop = 'theme' | 'cover' | 'image';

// переменные, которые нужны карточке мини-плеера; читаем с html, где их держит useTheme
const THEME_KEYS = [
  '--bg-primary',
  '--bg-secondary',
  '--bg-card',
  '--bg-elevated',
  '--text-primary',
  '--text-secondary',
  '--text-tertiary',
  '--accent-primary',
  '--accent-muted',
] as const;

function readThemeVars(): Record<string, string> {
  const root = document.documentElement;
  const computed = getComputedStyle(root);
  const vars: Record<string, string> = {};
  for (const key of THEME_KEYS) {
    // акцент зарегистрирован через @property и в главном окне плавно анимируется:
    // computed в этот момент отдает еще старое значение, поэтому берем заданную цель из inline
    const value = (root.style.getPropertyValue(key) || computed.getPropertyValue(key)).trim();
    if (value) vars[key] = value;
  }
  return vars;
}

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
  // сколько секунд исходника проходит за секунду вывода: скорость * компенсация копии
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

// главное окно шлет оверлею трек, прогресс, шрифт и правила фона из нашей системы оформления
export function useMiniPlayer() {
  const track = useStore((s) => s.player.currentTrack);
  const isPlaying = useStore((s) => s.player.isPlaying);
  const isLoading = useStore((s) => s.player.isLoading);
  const position = useStore((s) => s.player.position);
  const duration = useStore((s) => s.player.duration);
  const speed = useStore((s) => s.audio.speed);
  const autoSpeed = useStore((s) => s.audio.autoSpeed);
  const quality = useStore((s) => s.perf.coverQuality);
  const miniOnMinimize = useStore((s) => s.appearance.layout.miniOnMinimize);
  const type = useStore((s) => s.appearance.type);
  const background = useStore((s) => s.appearance.background);
  const coverBackgroundEnabled = useStore((s) => s.coverBackground.enabled);
  const motionTransitions = useStore((s) => s.perf.motionTransitions);
  const motionSpeed = useStore((s) => s.appearance.motion.speed);

  const rawCover = track?.artwork_url || track?.user?.avatar_url || null;
  const coverKey = useMemo(
    () => (rawCover ? artworkUrl(rawCover, 200, coverCapPx(quality)) : null),
    [rawCover, quality]
  );
  const cachedCover = useCachedCover(coverKey);
  const cover = cachedCover ?? coverKey ?? null;
  const hasTrack = !!track;
  const effectiveDuration =
    duration > 0 ? duration : track?.duration ? track.duration / 1000 : 0;

  const fontFamily = useMemo(() => resolveFontStack(type.fontId), [type.fontId]);
  const fontCustomUrl = useMemo(() => {
    if (type.fontId !== 'custom' || !type.customFontPath) return null;
    try {
      return convertFileSrc(type.customFontPath);
    } catch {
      return null;
    }
  }, [type.fontId, type.customFontPath]);

  // фон по нашей системе: тема по умолчанию, обложка только при включенном фоне из обложки,
  // картинка пользователя только когда выбран режим своего фона
  const backgroundImage =
    background.mode === 'image'
      ? localCoverSrc(background.imagePath) ?? normalizeImageUrl(background.imageUrl) ?? null
      : null;
  let backdrop: MiniBackdrop = 'theme';
  if (background.mode === 'cover' && coverBackgroundEnabled && rawCover) backdrop = 'cover';
  else if (backgroundImage) backdrop = 'image';

  const themeRef = useRef<Record<string, string>>(readThemeVars());

  const payload: MiniState = {
    trackId: track?.id ?? null,
    title: track?.title || 'ничего не играет',
    artist: track?.user?.username || '',
    cover,
    isPlaying,
    isLoading,
    hasTrack,
    // стор не обновляет позицию на каждом тике: пока играем, якорь берем из живого прогресса
    position: hasTrack ? Math.max(0, isPlaying ? getLivePosition() : position) : 0,
    duration: hasTrack ? Math.max(0, effectiveDuration) : 0,
    rate: Math.min(2, Math.max(0.5, speed * autoSpeed)),
    fontFamily,
    fontCustomUrl,
    fontWeight: type.weight,
    fontTracking: type.tracking,
    backdrop,
    backdropImage: backdrop === 'image' ? backgroundImage : null,
    backdropDim: background.dim,
    theme: themeRef.current,
    motion: motionTransitions && motionSpeed > 0,
  };
  const payloadRef = useRef(payload);
  payloadRef.current = payload;

  useEffect(() => {
    api.miniSetAuto(miniOnMinimize).catch(() => {});
  }, [miniOnMinimize]);

  // тема меняется в главном окне (включая акцент из обложки): ловим запись css-переменных
  // на html и сразу шлем мини-плееру готовую палитру, свой стор у мини может отставать
  useEffect(() => {
    const root = document.documentElement;
    const syncTheme = () => {
      themeRef.current = readThemeVars();
      const current = payloadRef.current;
      const position =
        current.hasTrack && current.isPlaying
          ? Math.max(0, getLivePosition())
          : current.position;
      payloadRef.current = { ...current, position, theme: themeRef.current };
      void emit('mini:state', payloadRef.current).catch(() => {});
    };
    const observer = new MutationObserver(syncTheme);
    observer.observe(root, { attributes: true, attributeFilter: ['style'] });
    return () => observer.disconnect();
  }, []);

  // при открытии окно просит актуальный снимок, дальше каждое изменение уходит само
  useEffect(() => {
    void emit('mini:state', payloadRef.current).catch(() => {});
  }, [
    payload.trackId,
    payload.title,
    payload.artist,
    payload.cover,
    payload.isPlaying,
    payload.isLoading,
    payload.hasTrack,
    payload.position,
    payload.duration,
    payload.rate,
    payload.fontFamily,
    payload.fontCustomUrl,
    payload.fontWeight,
    payload.fontTracking,
    payload.backdrop,
    payload.backdropImage,
    payload.backdropDim,
    payload.motion,
  ]);

  useEffect(() => {
    let disposed = false;
    let offReady: (() => void) | undefined;
    let offAction: (() => void) | undefined;

    void (async () => {
      try {
        const ready = await listen('mini:ready', () => {
          const current = payloadRef.current;
          const position =
            current.hasTrack && current.isPlaying
              ? Math.max(0, getLivePosition())
              : current.position;
          payloadRef.current = { ...current, position };
          void emit('mini:state', payloadRef.current).catch(() => {});
        });
        const action = await listen<{ action?: string }>('mini:action', (event) => {
          const name = event.payload?.action;
          const state = useStore.getState();
          if (name === 'toggle') void state.togglePlay();
          else if (name === 'prev') void state.prevTrack(true);
          else if (name === 'next') void state.nextTrack(true);
        });
        if (disposed) {
          ready();
          action();
          return;
        }
        offReady = ready;
        offAction = action;
      } catch {}
    })();

    return () => {
      disposed = true;
      offReady?.();
      offAction?.();
    };
  }, []);
}
