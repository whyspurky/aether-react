import { useEffect, useRef } from 'react';
import { useStore } from '@store/store';
import type { Track } from '@store/types';
import { scrobbleApi } from '@lib/api/scrobble';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';

// копия играет под видом оригинала: скробблим по id реально играющего трека
const toScrobbleTrack = (track: Track, id: number) => ({
  id,
  title: track.title,
  artist: track.user?.username ?? '',
  durationMs: Math.round(track.duration ?? 0),
});

// фронт отдаёт аккаунты и метаданные, зачёт и отправку считает rust
export function useScrobbling() {
  const listenbrainz = useStore((s) => s.scrobble.listenbrainz);
  const lastfm = useStore((s) => s.scrobble.lastfm);
  const librefm = useStore((s) => s.scrobble.librefm);
  const maloja = useStore((s) => s.scrobble.maloja);
  const currentTrack = useStore((s) => s.player.currentTrack);
  const audioTrackId = useStore((s) => s.player.audioTrackId);
  const hydrated = useStoreHydrated();
  const lastKey = useRef('');

  const active =
    (listenbrainz.enabled && listenbrainz.token.trim() !== '') ||
    (lastfm.enabled && lastfm.session !== '') ||
    (librefm.enabled && librefm.session !== '') ||
    (maloja.enabled && maloja.key.trim() !== '');

  useEffect(() => {
    if (!hydrated) return;
    // токен вводят посимвольно: не дёргаем rust на каждую букву
    const timer = window.setTimeout(() => {
      void scrobbleApi.configure({
        listenbrainz: {
          enabled: listenbrainz.enabled,
          token: listenbrainz.token,
        },
        lastfm: {
          enabled: lastfm.enabled,
          key: lastfm.key,
          secret: lastfm.secret,
          session: lastfm.session,
          name: lastfm.name,
        },
        librefm: {
          enabled: librefm.enabled,
          session: librefm.session,
          name: librefm.name,
        },
        maloja: {
          enabled: maloja.enabled,
          server: maloja.server,
          key: maloja.key,
          name: maloja.name,
        },
      });
    }, 400);
    return () => window.clearTimeout(timer);
  }, [
    hydrated,
    listenbrainz.enabled,
    listenbrainz.token,
    lastfm.enabled,
    lastfm.key,
    lastfm.secret,
    lastfm.session,
    lastfm.name,
    librefm.enabled,
    librefm.session,
    librefm.name,
    maloja.enabled,
    maloja.server,
    maloja.key,
    maloja.name,
  ]);

  useEffect(() => {
    if (!hydrated) return;
    if (!active) {
      lastKey.current = '';
      void scrobbleApi.setTrack(null);
      return;
    }

    const key = currentTrack
      ? `${audioTrackId ?? currentTrack.id}:${currentTrack.id}:${currentTrack.title}`
      : '';
    if (key === lastKey.current) return;
    lastKey.current = key;
    void scrobbleApi.setTrack(
      currentTrack ? toScrobbleTrack(currentTrack, audioTrackId ?? currentTrack.id) : null
    );
  }, [currentTrack, audioTrackId, active, hydrated]);
}
