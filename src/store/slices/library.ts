import type { SliceCreator } from './root';
import type { Track, Playlist, PlaylistCoverCrop } from '../types';
import { isDefaultCoverCrop, normalizeCoverCrop } from '@lib/coverCrop';
import type { LibrarySnapshot } from '@/features/library/model';
import { api } from '@lib/api';
import { isLocalCover } from '@lib/format';

const HISTORY_MAX = 200;

export interface LibrarySlice {
  library: LibrarySnapshot;
  libraryHydrated: boolean;
  hydrateLibrary: (snapshot: LibrarySnapshot) => void;
  replaceLibrary: (snapshot: LibrarySnapshot) => void;
  addToFavorites: (track: Track) => void;
  addTracksToFavorites: (tracks: Track[]) => void;
  removeFromFavorites: (trackId: number) => void;
  addToHistory: (track: Track) => void;
  removeFromHistory: (trackId: number) => void;
  clearHistory: () => void;
  clearFavorites: () => void;
  createPlaylist: (name: string) => string;
  importPlaylist: (
    name: string,
    tracks: Track[],
    artworkUrl?: string,
    sourceId?: string | number
  ) => string;
  updatePlaylist: (id: string | number, name: string) => void;
  addToPlaylist: (playlistId: string | number, track: Track) => void;
  addTracksToPlaylist: (playlistId: string | number, tracks: Track[]) => number;
  removeFromPlaylist: (playlistId: string | number, trackId: number) => void;
  removeTracksFromPlaylist: (playlistId: string | number, trackIds: number[]) => void;
  moveTracksToPlaylist: (
    fromId: string | number,
    toId: string | number,
    trackIds: number[]
  ) => void;
  setPlaylistCover: (playlistId: string | number, url?: string, crop?: PlaylistCoverCrop) => void;
  togglePlaylistPin: (playlistId: string | number) => void;
  deletePlaylist: (playlistId: string | number) => void;
}

// тот же трек уже лежит в библиотеке: берём существующий объект, чтобы не
// держать по копии в избранном, истории и плейлистах
function findKnown(library: LibrarySnapshot, track: Track): Track {
  if (!track || !track.id) return track;
  const same = (item: Track) => item?.id === track.id;
  const inFavorites = library.favorites.find(same);
  if (inFavorites) return inFavorites;
  const inHistory = library.history.find(same);
  if (inHistory) return inHistory;
  for (const playlist of library.playlists) {
    const inPlaylist = playlist.tracks?.find(same);
    if (inPlaylist) return inPlaylist;
  }
  return track;
}

function normalizeSnapshot(snapshot: LibrarySnapshot): LibrarySnapshot {
  // карта только на время разбора: она не должна пережить загрузку снапшота
  const byId = new Map<number, Track>();
  const canon = (track: Track): Track => {
    if (!track || !track.id) return track;
    const known = byId.get(track.id);
    if (known) return known;
    byId.set(track.id, track);
    return track;
  };
  const canonAll = (tracks: Track[]) => tracks.map(canon);
  return {
    favorites: canonAll(Array.isArray(snapshot?.favorites) ? snapshot.favorites : []),
    history: canonAll(Array.isArray(snapshot?.history) ? snapshot.history : []),
    playlists: (Array.isArray(snapshot?.playlists) ? snapshot.playlists : []).map(
      (playlist: Playlist) => ({
        ...playlist,
        tracks: canonAll(Array.isArray(playlist?.tracks) ? playlist.tracks : []),
      })
    ),
  };
}

export const createLibrarySlice: SliceCreator<LibrarySlice> = (set, get) => {
  // точечная запись одного плейлиста: снапшот целиком на каждую правку не гоняем
  const persistPlaylist = (id: string | number) => {
    const playlist = get().library.playlists.find((item: Playlist) => item.id === id);
    if (!playlist) return;
    void api.libraryPlaylistUpsert(playlist).catch(() => {});
  };

  return {
  library: {
    favorites: [],
    history: [],
    playlists: [],
  },
  libraryHydrated: false,

  hydrateLibrary: (snapshot: LibrarySnapshot) =>
    set({ library: normalizeSnapshot(snapshot), libraryHydrated: true }),

  replaceLibrary: (snapshot: LibrarySnapshot) =>
    set({ library: normalizeSnapshot(snapshot) }),

  addToFavorites: (track: Track) => {
    const shared = findKnown(get().library, track);
    get().recordListenEvent('like', shared);
    set((s) => ({
      library: {
        ...s.library,
        favorites: [shared, ...s.library.favorites.filter((t: Track) => t.id !== shared.id)],
      },
    }));
  },

  addTracksToFavorites: (tracks: Track[]) => {
    const ids = new Set(get().library.favorites.map((track: Track) => track.id));
    const fresh = tracks
      .filter((track: Track) => track.id && !ids.has(track.id))
      .map((track: Track) => findKnown(get().library, track));
    if (!fresh.length) return;
    for (const track of fresh) get().recordListenEvent('like', track);
    set((s) => ({
      library: {
        ...s.library,
        favorites: [...fresh, ...s.library.favorites],
      },
    }));
  },

  removeFromFavorites: (trackId: number) =>
    set((s) => ({
      library: { ...s.library, favorites: s.library.favorites.filter((t: Track) => t.id !== trackId) },
    })),

  addToHistory: (track: Track) => {
    const shared = findKnown(get().library, track);
    set((s) => ({
      library: {
        ...s.library,
        history: [shared, ...s.library.history.filter((t: Track) => t.id !== shared.id)].slice(0, HISTORY_MAX),
      },
    }));
    // на диск уходит одна строка: полный снапшот на каждый старт трека слишком дорог
    void api.libraryHistoryPush(shared).catch(() => {});
  },

  removeFromHistory: (trackId: number) => {
    set((s) => ({
      library: { ...s.library, history: s.library.history.filter((t: Track) => t.id !== trackId) },
    }));
    void api.libraryHistoryRemove(trackId).catch(() => {});
  },

  clearHistory: () => {
    set((s) => ({ library: { ...s.library, history: [] } }));
    void api.libraryHistoryClear().catch(() => {});
  },
  clearFavorites: () => set((s) => ({ library: { ...s.library, favorites: [] } })),

  createPlaylist: (name: string) => {
    const id = Date.now().toString();
    const pl: Playlist = { id, name, tracks: [], createdAt: Date.now(), dirty: true };
    set((s) => ({ library: { ...s.library, playlists: [pl, ...s.library.playlists] } }));
    persistPlaylist(id);
    return id;
  },

  // sourceId нужен импорту из soundcloud: повторный импорт обновляет тот же плейлист
  importPlaylist: (name: string, tracks: Track[], artworkUrl?: string, sourceId?: string | number) => {
    const source =
      sourceId !== undefined ? String(sourceId).replace(/^sc[-:]/, '') : undefined;
    const id = source !== undefined ? `sc-${source}` : Date.now().toString();
    set((s) => {
      const existing = s.library.playlists.find((item: Playlist) => item.id === id);
      // локальные правки не затираем повторным импортом
      if (existing?.dirty) return s;

      const pl: Playlist = {
        id,
        name,
        tracks: tracks.map((item: Track) => findKnown(s.library, item)),
        createdAt: existing?.createdAt ?? Date.now(),
        artwork_url: artworkUrl,
        customArtworkUrl: existing?.customArtworkUrl,
        coverCrop: existing?.coverCrop,
        pinned: existing?.pinned,
        sourceId: source,
        sourceTitle: name,
        sourceUpdatedAt: Date.now(),
        dirty: false,
      };
      const playlists = existing
        ? s.library.playlists.map((item: Playlist) => (item.id === id ? pl : item))
        : [pl, ...s.library.playlists];
      return { library: { ...s.library, playlists } };
    });
    persistPlaylist(id);
    return id;
  },

  updatePlaylist: (id: string | number, name: string) => {
    set((s) => ({
      library: {
        ...s.library,
        playlists: s.library.playlists.map((pl: Playlist) =>
          pl.id === id ? { ...pl, name, dirty: true } : pl
        ),
      },
    }));
    persistPlaylist(id);
  },

  addToPlaylist: (playlistId: string | number, track: Track) => {
    const shared = findKnown(get().library, track);
    const exists = get().library.playlists.some(
      (pl: Playlist) => pl.id === playlistId && pl.tracks.some((t: Track) => t.id === shared.id)
    );
    if (!exists) get().recordListenEvent('playlist', shared);

    set((s) => ({
      library: {
        ...s.library,
        playlists: s.library.playlists.map((pl: Playlist) =>
          pl.id === playlistId && !pl.tracks.some((t: Track) => t.id === shared.id)
            ? { ...pl, tracks: [shared, ...pl.tracks], dirty: true }
            : pl
        ),
      },
    }));
    persistPlaylist(playlistId);
  },

  // массовое добавление в плейлист одним обновлением стора и одной записью на диск
  addTracksToPlaylist: (playlistId: string | number, tracks: Track[]) => {
    const target = get().library.playlists.find((pl: Playlist) => pl.id === playlistId);
    if (!target || !tracks.length) return 0;
    const knownIds = new Set(target.tracks.map((track: Track) => track.id));
    const fresh: Track[] = [];
    for (const track of tracks) {
      if (!track || knownIds.has(track.id)) continue;
      knownIds.add(track.id);
      fresh.push(findKnown(get().library, track));
    }
    if (!fresh.length) return 0;

    set((s) => ({
      library: {
        ...s.library,
        playlists: s.library.playlists.map((pl: Playlist) =>
          pl.id === playlistId ? { ...pl, tracks: [...fresh, ...pl.tracks], dirty: true } : pl
        ),
      },
    }));
    persistPlaylist(playlistId);
    return fresh.length;
  },

  removeFromPlaylist: (playlistId: string | number, trackId: number) => {
    set((s) => ({
      library: {
        ...s.library,
        playlists: s.library.playlists.map((pl: Playlist) =>
          pl.id === playlistId
            ? { ...pl, tracks: pl.tracks.filter((t: Track) => t.id !== trackId), dirty: true }
            : pl
        ),
      },
    }));
    persistPlaylist(playlistId);
  },

  removeTracksFromPlaylist: (playlistId: string | number, trackIds: number[]) => {
    const ids = new Set(trackIds);
    if (!ids.size) return;
    set((s) => ({
      library: {
        ...s.library,
        playlists: s.library.playlists.map((pl: Playlist) =>
          pl.id === playlistId
            ? {
                ...pl,
                tracks: pl.tracks.filter((track: Track) => !ids.has(track.id)),
                dirty: true,
              }
            : pl
        ),
      },
    }));
    persistPlaylist(playlistId);
  },

  moveTracksToPlaylist: (
    fromId: string | number,
    toId: string | number,
    trackIds: number[]
  ) => {
    if (fromId === toId) return;
    const ids = new Set(trackIds);
    if (!ids.size) return;

    set((s) => {
      const source = s.library.playlists.find((pl: Playlist) => pl.id === fromId);
      const target = s.library.playlists.find((pl: Playlist) => pl.id === toId);
      if (!source || !target) return s;

      const moved = source.tracks.filter((track: Track) => ids.has(track.id));
      if (!moved.length) return s;
      const targetIds = new Set(target.tracks.map((track: Track) => track.id));
      const fresh = moved.filter((track: Track) => !targetIds.has(track.id));

      return {
        library: {
          ...s.library,
          playlists: s.library.playlists.map((pl: Playlist) => {
            if (pl.id === fromId) {
              return {
                ...pl,
                tracks: pl.tracks.filter((track: Track) => !ids.has(track.id)),
                dirty: true,
              };
            }
            if (pl.id === toId) {
              return { ...pl, tracks: [...fresh, ...pl.tracks], dirty: true };
            }
            return pl;
          }),
        },
      };
    });
    persistPlaylist(fromId);
    persistPlaylist(toId);
  },

  setPlaylistCover: (playlistId: string | number, url?: string, crop?: PlaylistCoverCrop) => {
    const trimmed = url?.trim() || undefined;
    const normalized =
      trimmed && crop && !isDefaultCoverCrop(crop) ? normalizeCoverCrop(crop) : undefined;
    set((s) => ({
      library: {
        ...s.library,
        playlists: s.library.playlists.map((pl: Playlist) =>
          pl.id === playlistId
            ? {
                ...pl,
                customArtworkUrl: trimmed,
                coverCrop: trimmed ? normalized : undefined,
                dirty: true,
              }
            : pl
        ),
      },
    }));
    persistPlaylist(playlistId);
  },

  togglePlaylistPin: (playlistId: string | number) => {
    set((s) => ({
      library: {
        ...s.library,
        playlists: s.library.playlists.map((pl: Playlist) =>
          pl.id === playlistId ? { ...pl, pinned: !pl.pinned } : pl
        ),
      },
    }));
    persistPlaylist(playlistId);
  },

  deletePlaylist: (playlistId: string | number) => {
    const removed = get().library.playlists.find((pl: Playlist) => pl.id === playlistId);
    set((s) => ({
      library: { ...s.library, playlists: s.library.playlists.filter((pl: Playlist) => pl.id !== playlistId) },
    }));
    void api.libraryPlaylistDelete(String(playlistId)).catch(() => {});
    // своя обложка ушла вместе с плейлистом: файл в каталоге больше не нужен
    if (removed?.customArtworkUrl && isLocalCover(removed.customArtworkUrl)) {
      void api.removeCoverFile(String(playlistId)).catch(() => {});
    }
  },
  };
};
