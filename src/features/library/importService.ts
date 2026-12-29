import { api } from '@lib/api';
import { flushLibrarySave } from '@lib/store/libraryStorage';
import type { LibraryImportProgress, LibraryImportService, LibraryRepository } from './repository';

// импорт это сеть плюс замена снимка: репозиторий отвечает только за данные
export function createLibraryImportService(
  repository: LibraryRepository
): LibraryImportService {
  return {
    importLikes: async (onProgress?: (progress: LibraryImportProgress) => void) => {
      // не теряем правки, сделанные за последние 500 мс
      await flushLibrarySave();
      const result = await api.libraryImportLikes(onProgress);
      repository.replace(result.snapshot);
      return result.imported;
    },

    importPlaylists: async (onProgress?: (progress: LibraryImportProgress) => void) => {
      await flushLibrarySave();
      const result = await api.libraryImportPlaylists(onProgress);
      repository.replace(result.snapshot);
      return result.imported;
    },
  };
}
