import type { Track, PlaylistCoverCrop } from '@store/types';
import type { LibrarySnapshot, PlaylistId } from './model';

export interface LibraryImportProgress {
  phase: 'likes' | 'playlists';
  done: number;
  total: number;
}

export interface ImportPlaylistInput {
  name: string;
  tracks: Track[];
  artworkUrl?: string;
  sourceId?: PlaylistId;
}

// порт хранилища: страница и импорт не должны знать, zustand внутри или rust
export interface LibraryRepository {
  read(): LibrarySnapshot;
  subscribe(listener: (snapshot: LibrarySnapshot) => void): () => void;
  replace(snapshot: LibrarySnapshot): void;

  addFavorite(track: Track): void;
  addFavorites(tracks: Track[]): void;
  removeFavorite(trackId: number): void;
  clearFavorites(): void;

  addHistory(track: Track): void;
  removeHistory(trackId: number): void;
  clearHistory(): void;

  createPlaylist(name: string): string;
  importPlaylist(input: ImportPlaylistInput): string;
  renamePlaylist(id: PlaylistId, name: string): void;
  deletePlaylist(id: PlaylistId): void;
  addTrackToPlaylist(id: PlaylistId, track: Track): void;
  removeTrackFromPlaylist(id: PlaylistId, trackId: number): void;
  removeTracksFromPlaylist(id: PlaylistId, trackIds: number[]): void;
  moveTracksToPlaylist(fromId: PlaylistId, toId: PlaylistId, trackIds: number[]): void;
  setPlaylistCover(id: PlaylistId, url?: string, crop?: PlaylistCoverCrop): void;
  togglePlaylistPin(id: PlaylistId): void;
}

// импорт отдельно от crud: у него есть сеть, прогресс, отмена и пачки
export interface LibraryImportService {
  importLikes(onProgress?: (progress: LibraryImportProgress) => void): Promise<number>;
  importPlaylists(onProgress?: (progress: LibraryImportProgress) => void): Promise<number>;
}
