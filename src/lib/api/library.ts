import { listen } from '@tauri-apps/api/event';
import type { LibrarySnapshot } from '@/features/library/model';
import type { LibraryImportProgress } from '@/features/library/repository';
import type { Track, Playlist } from '@store/types';
import { invokeCmdStrict } from './client';

export interface LibraryImportResult {
  snapshot: LibrarySnapshot;
  imported: number;
  skipped: number;
  failed: number;
}

async function withProgress<T>(
  command: string,
  args: Record<string, unknown>,
  onProgress?: (progress: LibraryImportProgress) => void
): Promise<T> {
  const unlisten = await listen<LibraryImportProgress>('library:import-progress', (event) => {
    onProgress?.(event.payload);
  });

  try {
    return await invokeCmdStrict<T>(command, args);
  } finally {
    unlisten();
  }
}

export const libraryApi = {
  libraryLoad: () => invokeCmdStrict<LibrarySnapshot | null>('library_load'),
  // своя обложка копируется в каталог приложения, в сторе остаётся путь
  saveCoverFile: (key: string, src: string) =>
    invokeCmdStrict<string>('save_cover_file', { key, src }),
  removeCoverFile: (key: string) =>
    invokeCmdStrict<void>('remove_cover_file', { key }),
  librarySave: (snapshot: LibrarySnapshot) =>
    invokeCmdStrict<LibrarySnapshot>('library_save', { snapshot }),
  // одна запись вместо всего снапшота: так пишется каждый старт трека
  libraryHistoryPush: (track: Track) =>
    invokeCmdStrict<void>('library_history_push', { track }),
  libraryHistoryRemove: (trackId: number) =>
    invokeCmdStrict<void>('library_history_remove', { trackId }),
  libraryHistoryClear: () => invokeCmdStrict<void>('library_history_clear'),
  // плейлист пишется целиком, но одним: остальные и снапшот не трогаются
  libraryPlaylistUpsert: (playlist: Playlist) =>
    invokeCmdStrict<void>('library_playlist_upsert', { playlist }),
  libraryPlaylistDelete: (id: string) =>
    invokeCmdStrict<void>('library_playlist_delete', { id }),
  libraryClear: () => invokeCmdStrict<void>('library_clear'),
  libraryImportLikes: (onProgress?: (progress: LibraryImportProgress) => void) =>
    withProgress<LibraryImportResult>('library_import_likes', { limit: 1000 }, onProgress),
  libraryImportPlaylists: (onProgress?: (progress: LibraryImportProgress) => void) =>
    withProgress<LibraryImportResult>('library_import_playlists', { limit: 50 }, onProgress),
};
