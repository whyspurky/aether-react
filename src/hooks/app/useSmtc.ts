import { useEffect, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import { smtcApi } from '@lib/api/smtc';
import type { SmtcTrackMeta } from '@lib/api/smtc';
import { artworkUrl } from '@lib/artwork';
import { useStore } from '@store/store';
import type { Track } from '@store/types';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';
import { srcToUi } from '@lib/timeline';

type SmtcAction = 'play' | 'pause' | 'next' | 'prev' | 'stop' | 'seek';

interface SmtcActionPayload {
  action: SmtcAction;
  position: number | null;
}

// одно нажатие гарнитуры может прийти и в smtc, и в глобальный бинд:
// smtc ждёт окно 300 мс и уступает, если бинд уже сработал или сработает в окне
const GUARD_MS = 300;
const lastBindAt = new Map<string, number>();
const pending = new Set<string>();

const guardKey = (action: string): string =>
  action === 'play' || action === 'pause' ? 'playpause' : action;

function applyAction(action: SmtcAction, position: number | null): void {
  const s = useStore.getState();

  switch (action) {
    case 'play':
      if (!s.player.isPlaying && !s.player.isLoading) void s.togglePlay();
      break;
    case 'pause':
      if (s.player.isPlaying) void s.togglePlay();
      break;
    case 'next':
      void s.nextTrack(true);
      break;
    case 'prev':
      void s.prevTrack(true);
      break;
    case 'stop':
      if (s.player.isPlaying) {
        void s.togglePlay().then(() => useStore.getState().setPosition(0));
      } else {
        s.setPosition(0);
      }
      break;
    case 'seek':
      if (position !== null && Number.isFinite(position)) {
        // smtc живёт в секундах файла, стор в секундах ui с учётом autoSpeed
        s.setPosition(srcToUi(position, s.audio.autoSpeed));
      }
      break;
  }
}

function handleSmtcAction(payload: SmtcActionPayload): void {
  const action = payload?.action;
  if (typeof action !== 'string') return;
  const key = guardKey(action);
  if (pending.has(key)) return;

  const now = performance.now();
  const bound = lastBindAt.get(key);
  if (bound !== undefined && now - bound <= GUARD_MS) return;

  pending.add(key);
  window.setTimeout(() => {
    pending.delete(key);
    const after = lastBindAt.get(key);
    // глобальный бинд сработал в окне ожидания: нажатие уже применено им
    if (after !== undefined && after > now) return;
    applyAction(action, payload.position ?? null);
  }, GUARD_MS);
}

let listenersPromise: Promise<unknown> | null = null;

function ensureListeners(): void {
  if (listenersPromise) return;
  listenersPromise = Promise.all([
    listen<string>('global-bind', (e) => {
      lastBindAt.set(guardKey(String(e.payload)), performance.now());
    }),
    listen<SmtcActionPayload>('smtc-action', (e) => {
      handleSmtcAction(e.payload);
    }),
  ]);
}

// копия играет под видом оригинала: движок знает id копии, а не id трека
function toSmtcTrack(track: Track, id: number): SmtcTrackMeta {
  const raw = track.artwork_url ?? track.user?.avatar_url ?? null;
  return {
    id,
    title: track.title || 'aether',
    artist: track.user?.username ?? '',
    // smtc качает обложку по uri сам: локальный файл ему недоступен
    coverUrl: raw && /^https?:\/\//i.test(raw) ? artworkUrl(raw, 480) : null,
    durationMs: Math.round((track.duration ?? 0) * 1000),
  };
}

export function useSmtc(): void {
  const hydrated = useStoreHydrated();
  const currentTrack = useStore((s) => s.player.currentTrack);
  const audioTrackId = useStore((s) => s.player.audioTrackId);
  const lastKey = useRef('');

  useEffect(() => {
    ensureListeners();
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    // обложка дозаполняется после старта трека, поэтому она тоже в ключе
    const key = currentTrack
      ? `${audioTrackId ?? currentTrack.id}:${currentTrack.id}:${currentTrack.title}:${currentTrack.artwork_url ?? ''}`
      : '';
    if (key === lastKey.current) return;
    lastKey.current = key;
    void smtcApi.setTrack(
      currentTrack ? toSmtcTrack(currentTrack, audioTrackId ?? currentTrack.id) : null
    );
  }, [currentTrack, audioTrackId, hydrated]);
}
