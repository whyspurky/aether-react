import { useRef } from 'react';
import { Icon } from '@components/ui/Icon';
import { PlayPauseGlyph } from '@components/ui/PlayPauseGlyph';
import { Artwork } from '@components/ui/Artwork';
import { CrossfadeCover } from '@components/ui/CrossfadeCover';
import { useHoldZoom } from '@components/ui/HoldZoom';
import { LikeButton } from '@components/ui/LikeButton';
import { useStore } from '@store/store';
import { api } from '@lib/api';
import { HERO_COVER_PX } from '@lib/artwork';
import { useNavigate } from 'react-router-dom';
import { useTrackAnimation } from '@hooks/player/useTrackAnimation';
import { PlayerProgressBar } from '@components/player/PlayerProgressBar';
// временно не используются: волна, панель лирики и комментарии убраны из ui, логика и бекенд сохранены
import { StoreVolumeControl } from '@components/player/VolumeControl';
import { PlayerQueue } from '@components/player/PlayerQueue';
import { usePlayerProgress } from '@hooks/player/usePlayerProgress';
import { useSeekDrag } from '@hooks/player/useSeekDrag';
import { useTransitionOverlay } from '@hooks/player/useTransitionOverlay';
import { SpeedControl } from '@components/player/SpeedControl';
import { MarqueeText } from '@components/track/AnimatedTrackInfo';
import { UserAvatar } from '@components/ui/UserAvatar';
import { useAddToPlaylist } from '@components/playlist/AddToPlaylistProvider';
import { trackCacheActions } from '@hooks/ui/useTrackCache';
import { usePlayerControlsLayout } from '@hooks/player/usePlayerControlsLayout';
import { formatCount } from '@lib/format';
import { altTrackById, forgetAltCopy } from '@lib/altUpload';
import { isInstantTrackSwap } from '@lib/instantTrackSwap';
import type { Track } from '@store/types';
import { useCoverShapeClass } from '@lib/coverShape';

// почему вместо оригинала играет копия: sc режет звук по региону или отдает превью
function copyReason(track: Track): string {
  if (track.access === 'blocked' || track.policy === 'BLOCK') {
    return 'оригинал закрыт в вашем регионе';
  }
  if (track.access === 'preview' || track.policy === 'SNIP') {
    return 'оригинал доступен только превью';
  }
  return 'оригинал недоступен';
}

export default function PlayerPage() {
  const currentTrack = useStore((s) => s.player.currentTrack);
  // чистый фон: страница не тонируется цветом окна
  const cleanBg = useStore((s) => s.appearance.background.mode === 'none');
  const coverShape = useCoverShapeClass();
  const isPlaying = useStore((s) => s.player.isPlaying);
  const isLoading = useStore((s) => s.player.isLoading);
  const isAudioReady = useStore((s) => s.player.isAudioReady);
  const shuffle = useStore((s) => s.player.shuffle);
  const repeat = useStore((s) => s.player.repeat);
  const duration = useStore((s) => s.player.duration);
  const { overlay, animating } = useTransitionOverlay();

  const queueTracks = useStore((s) => s.queue.tracks);

  const togglePlay = useStore((s) => s.togglePlay);
  const nextTrack = useStore((s) => s.nextTrack);
  const prevTrack = useStore((s) => s.prevTrack);
  const setShuffle = useStore((s) => s.setShuffle);
  const setRepeat = useStore((s) => s.setRepeat);
  const removeFromQueue = useStore((s) => s.removeFromQueue);
  const navigate = useNavigate();
  const favorites = useStore((s) => s.library.favorites);
  const cacheEntry = useStore((s) =>
    currentTrack ? s.offline.entries[currentTrack.id] : undefined
  );
  const cacheProgress = useStore((s) =>
    currentTrack ? s.offline.progress[currentTrack.id] : undefined
  );
  const addToFavorites = useStore((s) => s.addToFavorites);
  const removeFromFavorites = useStore((s) => s.removeFromFavorites);
  const { open: openAddToPlaylist } = useAddToPlaylist();
  const trackRef = useRef<HTMLDivElement | null>(null);
  const fillRef = useRef<HTMLDivElement | null>(null);
  const knobRef = useRef<HTMLDivElement | null>(null);

  const { displayTrack, isTrackChanging } = useTrackAnimation(currentTrack);
  const audioTrackId = useStore((s) => s.player.audioTrackId);
  // копия играет под видом оригинала: движок держит другой id
  const isCopyPlaying =
    !!currentTrack &&
    displayTrack?.id === currentTrack.id &&
    !isTrackChanging &&
    !animating &&
    audioTrackId !== null &&
    audioTrackId !== currentTrack.id;

  // копия могла прийти с другой платформы: об этом надо сказать прямо
  const copyTrack = isCopyPlaying && audioTrackId !== null ? altTrackById(audioTrackId) : null;
  const copyFromOther =
    copyTrack?.source !== undefined &&
    copyTrack.source !== (currentTrack?.source ?? 'soundcloud');

  const forgetCopy = async () => {
    const state = useStore.getState();
    const track = state.player.currentTrack;
    const audioId = state.player.audioTrackId;
    if (!track || audioId === null || audioId === track.id) return;
    // разбор: исходник и выбранная копия уходят в errors до чистки кэша
    const report = JSON.stringify({
      at: new Date().toISOString(),
      reason: copyReason(track),
      queueSource: state.queue.source,
      queueIndex: state.queue.currentIndex,
      original: track,
      copy: altTrackById(audioId),
      copyId: audioId,
      cacheEntry: state.offline.entries[track.id] ?? null,
    });
    // копия больше не должна играть: забываем ее, чистим кэш и ищем другую загрузку
    forgetAltCopy(track.id, audioId);
    await api.saveAltReport(report, track.id, audioId);
    await api.trackRemoveCached(track.id);
    // файл отклоненной копии тоже убираем: он уже не нужен
    await api.trackRemoveCached(audioId).catch(() => {});
    state.removeCacheEntry(track.id);
    const { tracks, currentIndex, source } = state.queue;
    await state.playTrack(track, tracks, currentIndex, source);
  };

  const coverUrl = currentTrack?.artwork_url || currentTrack?.user?.avatar_url || null;
  const holdZoom = useHoldZoom(coverUrl);
  // кроссфейд уже показал входящую обложку своим слоем: база меняется без анимации
  const coverInstant = currentTrack ? isInstantTrackSwap(currentTrack.id) : false;
  const overlayCover = overlay
    ? overlay.track.artwork_url || overlay.track.user?.avatar_url || null
    : null;
  // входящий трек: либо слой кроссфейда, либо обычный свап при ручном переключении
  const incomingTrack = overlay?.track ?? (isTrackChanging ? currentTrack : null);
  const isFav = currentTrack ? favorites.some((f) => f.id === currentTrack.id) : false;

  const effectiveDuration = duration > 0
    ? duration
    : (currentTrack?.duration ? currentTrack.duration / 1000 : 0);

  const seekToRef = useRef<(pos: number) => void>(() => {});

  const { isDragging, dragPosRef, handleMouseDown } = useSeekDrag({
    trackRef,
    effectiveDuration,
    onSeek: (pos) => {
      seekToRef.current(pos);
      useStore.getState().setPosition(pos);
      void api.savePosition(pos, currentTrack?.id ?? null);
    },
  });

  const controlsContainerRef = useRef<HTMLDivElement | null>(null);
  const centerRef = useRef<HTMLDivElement | null>(null);
  const rightButtonsRef = useRef<HTMLDivElement | null>(null);

  const { volumeWidth, volumeMode, right } = usePlayerControlsLayout({
    containerRef: controlsContainerRef,
    centerRef,
  });

  const { progressRef, seekTo } = usePlayerProgress({
    currentTrackId: currentTrack?.id,
    isPlaying,
    isLoading,
    isAudioReady,
    duration,
    isDragging,
    onTrackEnd: () => {
      useStore.getState().nextTrack();
    },
  });
  seekToRef.current = seekTo;

  if (!currentTrack) {
    return (
      <div data-scroll-fade className={`h-full overflow-auto p-6 ${cleanBg ? '' : 'bg-bg-primary/40'}`}>
        <div className="max-w-4xl mx-auto">
          <div className="flex flex-col items-center justify-center min-h-[60vh] text-center">
            <div className="relative mb-6">
              <div className="glow-blob absolute inset-0 bg-bg-secondary rounded-full blur-xl" />
              <div className="relative w-24 h-24 rounded-full bg-bg-secondary flex items-center justify-center">
                <Icon name="music" size={40} />
              </div>
            </div>
            <h2 className="text-2xl font-medium text-text-secondary mb-2">ничего не играет</h2>
            <p className=" text-sm max-w-sm">добавьте треки из поиска, чтобы начать слушать</p>
          </div>
        </div>
      </div>
    );
  }

  const coverSize = 'min(248px, calc(50vh - 120px))';

  return (
    <div className="h-full flex flex-col pb-4">
      {holdZoom.preview}
      <div className="flex-1 flex flex-col min-h-0">
        <div className="relative flex gap-8 min-h-0" style={{ minHeight: coverSize }}>
          <div
            {...holdZoom.bind}
            className={`relative flex-shrink-0 animate-cover-breathe overflow-hidden bg-bg-primary ${coverShape}`}
            style={{
              width: coverSize,
              height: coverSize,
              animationPlayState: isPlaying ? 'running' : 'paused',
            }}
          >
            {/* база не гаснет: входящий слой проявляется поверх непрозрачной обложки,
                иначе на время перехода просвечивает фон и по кромке видна светлая рамка */}
            <div className="absolute inset-0 z-10">
              {/* во время кроссфейда база держит уходящую обложку: входящую
                  показывает верхний слой, а после коммита меняем без анимации */}
              <CrossfadeCover
                src={coverUrl}
                px={HERO_COVER_PX}
                priority
                iconSize={64}
                instant={coverInstant}
              />
            </div>

            {overlay && (
              <div
                className={`pointer-events-none absolute inset-0 z-20 ${
                  animating ? 'transition-track-in' : ''
                }`}
                style={
                  animating
                    ? {
                        animationDuration: `${overlay.fadeSecs}s`,
                        animationPlayState: isPlaying ? 'running' : 'paused',
                      }
                    : undefined
                }
              >
                <Artwork
                  src={overlayCover}
                  px={HERO_COVER_PX}
                  priority
                  alt={overlay.track.title || 'track'}
                  className="w-full h-full object-cover"
                  iconSize={64}
                />
              </div>
            )}
          </div>

          <div className="flex-1 min-w-0 flex flex-col" style={{ minHeight: coverSize }}>
            <div className="relative min-w-0">
              <div
                className={`min-w-0 ${animating ? 'transition-track-out' : ''} ${
                  overlay && !animating ? 'opacity-0' : ''
                }`}
                style={
                  animating && overlay
                    ? {
                        animationDuration: `${overlay.fadeSecs}s`,
                        animationPlayState: isPlaying ? 'running' : 'paused',
                      }
                    : undefined
                }
              >
                <div
                  key={displayTrack?.id}
                  className={isTrackChanging ? 'track-swap-out' : ''}
                >
                  <div className="flex min-w-0 items-center">
                    <MarqueeText
                      text={displayTrack?.title || 'без названия'}
                      className="min-w-0 flex-1 py-3 -my-3 font-medium text-text-primary"
                      style={{
                        width: 'auto',
                        fontSize: 'clamp(1.4rem, 3.5vw, 3rem)',
                        lineHeight: '1.15',
                      }}
                      pxPerSec={130}
                    />
                  </div>
                </div>

                <div
                  key={`meta-${displayTrack?.id}`}
                  className={`mt-1 ${isTrackChanging ? 'track-swap-out' : ''}`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <UserAvatar
                      url={displayTrack?.user?.avatar_url}
                      size={18}
                      className="flex-shrink-0"
                    />
                    <MarqueeText
                      text={displayTrack?.user?.username || ''}
                      className="min-w-0 flex-1 py-1.5 -my-1.5 text-text-secondary"
                      style={{ fontSize: 'clamp(0.85rem, 1.5vw, 1.25rem)' }}
                      pxPerSec={130}
                      onClick={
                        displayTrack?.user?.id
                          ? () => navigate(`/artist/${displayTrack.user!.id}`)
                          : undefined
                      }
                    />
                  </div>

                  {(typeof displayTrack?.playback_count === 'number' ||
                    displayTrack?.genre ||
                    (isCopyPlaying && displayTrack)) && (
                    <div className="flex items-center gap-3 mt-2 text-xs text-text-tertiary">
                      {typeof displayTrack?.playback_count === 'number' && (
                        <span className="flex items-center gap-1 tabular-nums">
                          <Icon name="play" size={12} filled/>
                          {formatCount(displayTrack.playback_count)}
                        </span>
                      )}
                      {displayTrack?.genre && (
                        <span className="px-2 py-0.5 rounded-full bg-white/[0.08]">
                          {displayTrack.genre}
                        </span>
                      )}
                      {isCopyPlaying && displayTrack && (
                        <span className="group/copy relative inline-flex items-center gap-1">
                          <button
                            type="button"
                            aria-label="почему играет копия"
                            aria-describedby="player-copy-hint"
                            className="flex-shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                          >
                            <Icon
                              name="info"
                              size={12}
                              className="text-text-tertiary transition-colors group-hover/copy:text-text-secondary"
                            />
                          </button>
                          <span
                            id="player-copy-hint"
                            className="invisible absolute bottom-full left-0 z-10 w-56 pb-1.5 opacity-0 transition-opacity duration-150 group-hover/copy:visible group-hover/copy:opacity-100 group-focus-within/copy:visible group-focus-within/copy:opacity-100"
                          >
                            <span className="block rounded-lg border-2 border-border-subtle bg-bg-card px-2.5 py-2 text-left text-[10px] leading-snug text-text-secondary shadow-xl">
                              играет копия: {copyReason(displayTrack)}.{' '}
                              {copyFromOther ? 'источник youtube music, ' : ''}это другая
                              загрузка того же трека, поэтому звук может отличаться
                              <button
                                type="button"
                                onClick={() => {
                                  void forgetCopy();
                                }}
                                className="mt-2 flex items-center gap-1 rounded-full bg-white/[0.06] px-2 py-1 text-[10px] text-text-tertiary transition-colors hover:bg-white/[0.1] hover:text-text-secondary"
                              >
                                <Icon name="rotate-ccw" size={10} />
                                играет не то? забыть
                              </button>
                            </span>
                          </span>
                        </span>
                      )}
                    </div>
                  )}

                </div>
              </div>

              {incomingTrack && (
                <div
                  className={`pointer-events-none absolute inset-0 min-w-0 ${
                    animating ? 'transition-track-in' : isTrackChanging ? 'track-swap-in' : ''
                  }`}
                  style={
                    animating && overlay
                      ? {
                          animationDuration: `${overlay.fadeSecs}s`,
                          animationPlayState: isPlaying ? 'running' : 'paused',
                        }
                      : undefined
                  }
                >
                  <div className="flex min-w-0 items-center">
                    <span
                      className="block min-w-0 truncate font-medium text-text-primary"
                      style={{
                        fontSize: 'clamp(1.4rem, 3.5vw, 3rem)',
                        lineHeight: '1.15',
                      }}
                    >
                      {incomingTrack.title || 'без названия'}
                    </span>
                  </div>
                  <div
                    className="mt-1 flex min-w-0 items-center gap-2 text-text-secondary"
                    style={{ fontSize: 'clamp(0.85rem, 1.5vw, 1.25rem)' }}
                  >
                    <UserAvatar
                      url={incomingTrack.user?.avatar_url}
                      size={18}
                      className="flex-shrink-0"
                    />
                    <span className="truncate">{incomingTrack.user?.username || ''}</span>
                  </div>
                  {(typeof incomingTrack.playback_count === 'number' || incomingTrack.genre) && (
                    <div className="flex items-center gap-3 mt-2 text-xs text-text-tertiary">
                      {typeof incomingTrack.playback_count === 'number' && (
                        <span className="flex items-center gap-1 tabular-nums">
                          <Icon name="play" size={12} filled/>
                          {formatCount(incomingTrack.playback_count)}
                        </span>
                      )}
                      {incomingTrack.genre && (
                        <span className="px-2 py-0.5 rounded-full bg-white/[0.08]">
                          {incomingTrack.genre}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* временно не используются: лирика и волна не рендерятся, логика остаётся в api/компонентах */}
            <div className="flex-1" />

            <PlayerProgressBar
              trackRef={trackRef}
              fillRef={fillRef}
              knobRef={knobRef}
              progressRef={progressRef}
              dragPosRef={dragPosRef}
              effectiveDuration={effectiveDuration}
              isPlaying={isPlaying}
              isDragging={isDragging}
              trackId={currentTrack?.id}
              audioTrackId={audioTrackId}
              onMouseDown={handleMouseDown}
              onSeek={(pos) => {
                seekToRef.current(pos);
                useStore.getState().setPosition(pos);
                void api.savePosition(pos, currentTrack?.id ?? null);
              }}
            />

            <div ref={controlsContainerRef} className="relative flex shrink-0 items-center mt-2 h-14 min-w-0">
              <div className="relative z-10 flex items-center min-w-0" style={{ width: volumeWidth }}>
                <StoreVolumeControl
                  isLoading={isLoading}
                  variant={volumeMode === 'icon' ? 'icon' : 'inline'}
                />
              </div>

              <div ref={centerRef} className="absolute left-1/2 -translate-x-1/2 flex items-center gap-2">
                <button
                  onClick={() => setShuffle(!shuffle)}
                  aria-label="перемешать"
                  className={`relative z-10 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full transition-colors duration-200 ${shuffle ? 'text-text-secondary' : 'text-text-tertiary hover:text-text-secondary'}`}
                >
                  <Icon name="shuffle" size={18} />
                </button>
                <button
                  onClick={() => prevTrack(true)}
                  aria-label="предыдущий трек"
                  className="relative z-10 flex h-8 w-8 items-center justify-center rounded-full text-text-tertiary hover:text-text-primary transition-colors duration-200"
                >
                  <Icon name="skip-back" size={22} filled/>
                </button>
                <button
                  onClick={() => { if (!isLoading) void togglePlay(); }}
                  disabled={isLoading}
                  aria-label={isPlaying ? 'пауза' : 'воспроизвести'}
                  className={`relative z-10 w-14 h-14 rounded-full flex items-center justify-center text-[var(--accent-primary)] transition-[transform,color] duration-[120ms] ${
                    isLoading ? 'cursor-wait' : 'hover:scale-105 active:scale-[0.92]'
                  }`}
                >
                  <PlayPauseGlyph playing={isPlaying} loading={isLoading} size={26} />
                </button>
                <button
                  onClick={() => nextTrack(true)}
                  aria-label="следующий трек"
                  className="relative z-10 flex h-8 w-8 items-center justify-center rounded-full text-text-tertiary hover:text-text-primary transition-colors duration-200"
                >
                  <Icon name="skip-forward" size={22} filled/>
                </button>
                <button
                  onClick={() => {
                    const modes = ['none', 'all', 'one'] as const;
                    setRepeat(modes[(modes.indexOf(repeat) + 1) % 3]);
                  }}
                  aria-label="повтор"
                  className={`relative z-10 flex h-8 w-8 items-center justify-center rounded-full transition-colors duration-200 ${repeat !== 'none' ? 'text-text-secondary' : 'text-text-tertiary hover:text-text-secondary'}`}
                >
                  <Icon name={repeat === 'one' ? 'repeat-1' : 'repeat'} size={18} />
                </button>
              </div>

              <div ref={rightButtonsRef} className="relative z-10 flex items-center justify-end gap-2 ml-auto">
                {currentTrack && right.heart && (
                  <LikeButton
                    isFav={isFav}
                    onToggle={() => {
                      if (isFav) removeFromFavorites(currentTrack.id);
                      else addToFavorites(currentTrack);
                    }}
                    size={18}
                    className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full transition-colors duration-200 ${
                      isFav
                        ? 'text-[var(--accent-primary)]'
                        : 'text-text-tertiary hover:text-[var(--accent-primary)]'
                    }`}
                    iconClassName={isFav ? 'fill-current' : ''}
                  />
                )}

                <SpeedControl compact={right.speedCompact} flat />

                {currentTrack && right.cache && (
                  <button
                    onClick={() => {
                      void trackCacheActions.toggleOffline(
                        currentTrack,
                        useStore.getState().player.audioTrackId ?? currentTrack.id
                      ).catch(() => {});
                    }}
                    className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full transition-colors duration-200 ${
                      cacheEntry?.offline
                        ? 'text-[var(--accent-primary)]'
                        : 'text-text-tertiary hover:text-[var(--accent-primary)]'
                    }`}
                    aria-label={
                      cacheEntry?.offline
                        ? 'убрать из офлайн'
                        : cacheEntry
                          ? 'в кэше, сохранить офлайн'
                          : 'сохранить офлайн'
                    }
                  >
                    {cacheProgress !== undefined && cacheProgress < 1 ? (
                      <span className="text-[10px] tabular-nums">
                        {Math.round(cacheProgress * 100)}%
                      </span>
                    ) : (
                      <Icon
                        name={cacheEntry?.offline ? 'download-cloud' : cacheEntry ? 'database' : 'download-cloud'}
                        size={18}
                        className="animate-content-fade-in"
                      />
                    )}
                  </button>
                )}

                {currentTrack && right.plus && (
                  <button
                    onClick={(e) => openAddToPlaylist(currentTrack, e.currentTarget as HTMLElement)}
                    aria-label="добавить в плейлист"
                    className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full text-text-tertiary hover:text-text-secondary transition-colors duration-200"
                  >
                    <Icon name="plus-circle" size={18} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>


        {queueTracks.length > 0 && (
          <div className="mt-3 flex min-h-0 flex-1 flex-col rounded-2xl bg-white/[0.045] p-3 pb-0">
            <PlayerQueue
              tracks={queueTracks}
              onRemove={removeFromQueue}
            />
          </div>
        )}
      </div>
    </div>
  );
}
