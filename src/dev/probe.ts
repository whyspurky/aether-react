import { api } from '../lib/api';
import { getLivePosition } from '../lib/playbackPosition';
import { useStore } from '../store/store';

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function playerState(): string {
  const state = useStore.getState();
  const player = state.player;
  const queue = state.queue;
  const track = player.currentTrack;
  return JSON.stringify({
    route: window.location.pathname + window.location.search,
    track: track
      ? {
          id: track.id,
          title: track.title,
          artist: track.user?.username ?? null,
          source: track.source ?? 'soundcloud',
        }
      : null,
    playing: player.isPlaying,
    loading: player.isLoading,
    buffering: player.isBuffering,
    ready: player.isAudioReady,
    // player.position обновляется только на seek/паузе, живой прогресс лежит отдельно
    pos: round(player.isPlaying ? getLivePosition() : player.position),
    duration: round(player.duration),
    audioId: player.audioTrackId,
    pendingSeek: player.pendingSeek,
    queue: { index: queue.currentIndex, total: queue.tracks.length },
    volume: player.volume,
    shuffle: player.shuffle,
    repeat: player.repeat,
    theme: state.themeId,
  });
}

const probe = {
  store: useStore,
  api,
  p: playerState,
};

type ProbeWindow = Window & { __aether?: typeof probe };

if (import.meta.env.DEV && typeof window !== 'undefined') {
  (window as ProbeWindow).__aether = probe;
}
