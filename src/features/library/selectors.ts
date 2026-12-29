import type { Playlist } from '@store/types';
import { matchesSoundcloudPlaylist, type PlaylistId } from './model';

// маршрут /library/sc-123 должен находить локальную копию
export function findPlaylistByRouteId(playlists: Playlist[], routeId: string): Playlist | null {
  return (
    playlists.find(
      (playlist) =>
        String(playlist.id) === routeId || matchesSoundcloudPlaylist(playlist.id, routeId)
    ) ?? null
  );
}

export function isPlaylistImported(playlists: Playlist[], sourceId: PlaylistId): boolean {
  return playlists.some((playlist) => matchesSoundcloudPlaylist(playlist.id, sourceId));
}

// обложка плейлиста: своя, потом обложка источника, потом первый трек.
// размер под отрисовку считает Artwork, здесь только выбор картинки
export function playlistArtwork(playlist: Playlist, fallbackToTrack = true): string | undefined {
  return (
    playlist.customArtworkUrl ||
    playlist.artwork_url ||
    (fallbackToTrack ? trackArtwork(playlist) : undefined)
  );
}

// та же обложка, но без своего файла: второй шанс, если файл пропал с диска
export function playlistSourceArtwork(
  playlist: Playlist,
  fallbackToTrack = true
): string | undefined {
  return (
    playlist.artwork_url || (fallbackToTrack ? trackArtwork(playlist) : undefined) || undefined
  );
}

const trackArtwork = (playlist: Playlist): string | undefined =>
  playlist.tracks?.[0]?.artwork_url || playlist.tracks?.[0]?.user?.avatar_url || undefined;
