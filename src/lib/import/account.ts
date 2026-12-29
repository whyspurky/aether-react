import { createLibraryImportService } from '@/features/library/importService';
import { createZustandLibraryRepository } from '@/features/library/zustandRepository';
import type { LibraryImportProgress } from '@/features/library/repository';

const service = createLibraryImportService(createZustandLibraryRepository());

export type ImportProgress = LibraryImportProgress;

// сеть, пагинация и слияние живут в rust: фронт только забирает готовый снимок
export const importLikes = service.importLikes;
export const importPlaylists = service.importPlaylists;
