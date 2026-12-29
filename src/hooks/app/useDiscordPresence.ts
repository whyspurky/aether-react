import { useEffect, useRef } from 'react';
import { useStore } from '@store/store';
import type { Track } from '@store/types';
import { discordApi } from '@lib/api/discord';
import { artworkUrl } from '@lib/artwork';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';

// копия играет под видом оригинала: движок знает id копии, а не id трека
const toDiscordTrack = (track: Track, id: number) => ({
  id,
  title: track.title,
  artist: track.user?.username ?? '',
  // discord сам не меняет размер: отдаём готовую ссылку на 480px
  coverUrl: artworkUrl(track.artwork_url ?? track.user?.avatar_url, 480),
  permalinkUrl: track.permalink_url ?? null,
  durationMs: Math.round(track.duration ?? 0),
});

// фронт отдаёт метаданные трека и настройки, остальное rust берёт из движка
export function useDiscordPresence() {
  const enabled = useStore((s) => s.discord.enabled);
  const showPaused = useStore((s) => s.discord.showPaused);
  const showButton = useStore((s) => s.discord.showButton);
  const currentTrack = useStore((s) => s.player.currentTrack);
  const audioTrackId = useStore((s) => s.player.audioTrackId);
  const hydrated = useStoreHydrated();
  const lastKey = useRef('');

  useEffect(() => {
    if (!hydrated) return;
    void discordApi.setConfig(enabled, showPaused, showButton);
  }, [hydrated, enabled, showPaused, showButton]);

  useEffect(() => {
    if (!hydrated) return;
    if (!enabled) {
      lastKey.current = '';
      void discordApi.setTrack(null);
      return;
    }

    // обложка дозаполняется после старта трека, поэтому она тоже в ключе
    const key = currentTrack
      ? `${audioTrackId ?? currentTrack.id}:${currentTrack.id}:${currentTrack.title}:${currentTrack.artwork_url ?? ''}`
      : '';
    if (key === lastKey.current) return;
    lastKey.current = key;
    void discordApi.setTrack(
      currentTrack ? toDiscordTrack(currentTrack, audioTrackId ?? currentTrack.id) : null
    );
  }, [currentTrack, audioTrackId, enabled, hydrated]);
}
