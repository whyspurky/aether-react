import { api } from '@lib/api';
import { useStore } from '@store/store';
import type { Track } from '@store/types';

// журнал прослушиваний: считает реальное время звучания по wall-clock,
// upsert-ит событие на старте, раз в 15 с и при завершении; движок не трогает

interface ActivePlay {
  id: string;
  track: Track;
  startedAt: number;
  playedMs: number;
  resumeWall: number | null;
  lastSentWall: number;
  loopCount: number;
  context: string;
  origin: string;
}

let active: ActivePlay | null = null;
let lastTrackId: number | null = null;
let lastPositionSec = 0;
let sessionId = '';
let installed = false;

function makeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function ensureSession(): string {
  if (!sessionId) sessionId = makeId();
  return sessionId;
}

function send(play: ActivePlay, endReason: string): void {
  const track = play.track;
  void api
    .listeningUpsert({
      id: play.id,
      trackId: track.id,
      title: track.title ?? '',
      artist: track.user?.username ?? '',
      artistId: track.user?.id,
      genre: track.genre ?? '',
      durationMs: Math.max(0, Math.round(track.duration ?? 0)),
      playedMs: Math.max(0, Math.round(play.playedMs)),
      endReason,
      context: play.context,
      loopCount: play.loopCount,
      session: ensureSession(),
      origin: play.origin,
      startedAt: play.startedAt,
    })
    .catch(() => {});
}

function accumulate(play: ActivePlay, now: number): void {
  if (play.resumeWall !== null) {
    play.playedMs += Math.max(0, now - play.resumeWall);
    play.resumeWall = now;
  }
}

function finish(reason: string): void {
  if (!active) return;
  const now = Date.now();
  accumulate(active, now);
  active.resumeWall = null;
  send(active, reason);
  active = null;
}

function start(track: Track, context: string, origin: string, loopCount = 0): void {
  const now = Date.now();
  active = {
    id: makeId(),
    track,
    startedAt: now,
    playedMs: 0,
    resumeWall: now,
    lastSentWall: now,
    loopCount,
    context,
    origin,
  };
  send(active, '');
}

function startIfPlaying(track: Track, isPlaying: boolean, context: string, origin: string): void {
  if (!active && track && isPlaying) start(track, context, origin);
}

export function installListeningJournal(): void {
  if (installed) return;
  installed = true;

  const sync = () => {
    const state = useStore.getState();
    const player = state.player;
    const track = player.currentTrack;
    const now = Date.now();
    const positionSec = player.position ?? 0;
    const context = state.queue.source || 'unknown';
    const origin = 'app';

    if (active) {
      accumulate(active, now);
      if (player.isPlaying) active.resumeWall = now;
      else active.resumeWall = null;
    }

    const trackChanged = (track?.id ?? null) !== lastTrackId;
    if (trackChanged) {
      if (active) {
        const duration = active.track.duration ?? 0;
        const completed =
          duration > 0 && active.playedMs >= Math.max(duration * 0.85, duration - 1500);
        finish(completed ? 'completed' : 'skipped');
      }
      lastTrackId = track?.id ?? null;
      if (track) startIfPlaying(track, player.isPlaying, context, origin);
    } else if (active && track) {
      // повтор одного трека: позиция упала с конца в начало
      const duration = active.track.duration ?? 0;
      const looped =
        player.isPlaying &&
        duration > 0 &&
        lastPositionSec * 1000 >= duration - 3000 &&
        positionSec * 1000 < 3000;
      if (looped) {
        accumulate(active, now);
        send(active, 'completed');
        const loops = active.loopCount + 1;
        active = null;
        start(track, context, origin, loops);
      } else if (!active && player.isPlaying) {
        start(track, context, origin);
      }
    }

    if (active) {
      if (player.isPlaying !== (active.resumeWall !== null)) {
        active.resumeWall = player.isPlaying ? now : null;
      }
      if (now - active.lastSentWall >= 15_000) {
        active.lastSentWall = now;
        send(active, '');
      }
    }
    lastPositionSec = positionSec;
  };

  useStore.subscribe(sync);
  sync();

  window.addEventListener('pagehide', () => finish('closed'));
  window.addEventListener('beforeunload', () => finish('closed'));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && active) send(active, '');
  });
}

// тесты и отладочная точка: сбросить активную сессию без записи
export function resetListeningJournalForTests(): void {
  active = null;
  lastTrackId = null;
  lastPositionSec = 0;
  sessionId = '';
}
