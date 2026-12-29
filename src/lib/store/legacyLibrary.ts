import type { LibrarySnapshot } from '@/features/library/model';

let legacy: LibrarySnapshot | null = null;

// старый стор хранил библиотеку целиком: забираем ее до того, как persist
// перезапишет файл уже без library
export function stashLegacyLibrary(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  const source = value as Partial<LibrarySnapshot>;
  const hasArray =
    Array.isArray(source.favorites) ||
    Array.isArray(source.history) ||
    Array.isArray(source.playlists);
  if (!hasArray) return;

  legacy = {
    favorites: Array.isArray(source.favorites) ? source.favorites : [],
    history: Array.isArray(source.history) ? source.history : [],
    playlists: Array.isArray(source.playlists) ? source.playlists : [],
  };
}

export function takeLegacyLibrary(): LibrarySnapshot | null {
  const value = legacy;
  legacy = null;
  return value;
}
