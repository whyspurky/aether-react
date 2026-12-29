import type { Playlist, Track } from '@store/types';

export type PlaylistId = string | number;

export const MAX_PLAYLIST_NAME_LENGTH = 16;

export interface LibrarySnapshot {
  favorites: Track[];
  history: Track[];
  playlists: Playlist[];
}

// канонический вид: sc-123 и sc:123 это один и тот же плейлист soundcloud
export function playlistKey(id: PlaylistId): string {
  return String(id).replace(/^sc[-:]/, 'sc:');
}

export function soundcloudPlaylistKey(sourceId: PlaylistId): string {
  return `sc:${String(sourceId).replace(/^sc[-:]/, '')}`;
}

// сравнивает локальную запись с id из soundcloud, включая старый формат sc-123
export function matchesSoundcloudPlaylist(id: PlaylistId, sourceId: PlaylistId): boolean {
  return playlistKey(id) === soundcloudPlaylistKey(sourceId) || String(id) === String(sourceId);
}

