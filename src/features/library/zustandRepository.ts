import type { StoreApi } from 'zustand';
import { useStore } from '@store/store';
import type { RootState } from '@store/slices/root';
import type { LibraryRepository } from './repository';

type LibraryStore = Pick<StoreApi<RootState>, 'getState' | 'subscribe'>;

// адаптер к текущему zustand: экран и импорт ходят через порт,
// позже этот файл заменяется на адаптер к rust без правок потребителей
export function createZustandLibraryRepository(
  store: LibraryStore = useStore
): LibraryRepository {
  return {
    read: () => store.getState().library,
    subscribe: (listener) =>
      store.subscribe((state, previous) => {
        if (state.library !== previous.library) listener(state.library);
      }),
    replace: (snapshot) => store.getState().replaceLibrary(snapshot),

    addFavorite: (track) => store.getState().addToFavorites(track),
    addFavorites: (tracks) => store.getState().addTracksToFavorites(tracks),
    removeFavorite: (trackId) => store.getState().removeFromFavorites(trackId),
    clearFavorites: () => store.getState().clearFavorites(),

    addHistory: (track) => store.getState().addToHistory(track),
    removeHistory: (trackId) => store.getState().removeFromHistory(trackId),
    clearHistory: () => store.getState().clearHistory(),

    createPlaylist: (name) => store.getState().createPlaylist(name),
    importPlaylist: (input) =>
      store
        .getState()
        .importPlaylist(input.name, input.tracks, input.artworkUrl, input.sourceId),
    renamePlaylist: (id, name) => store.getState().updatePlaylist(id, name),
    deletePlaylist: (id) => store.getState().deletePlaylist(id),
    addTrackToPlaylist: (id, track) => store.getState().addToPlaylist(id, track),
    removeTrackFromPlaylist: (id, trackId) =>
      store.getState().removeFromPlaylist(id, trackId),
    removeTracksFromPlaylist: (id, trackIds) =>
      store.getState().removeTracksFromPlaylist(id, trackIds),
    moveTracksToPlaylist: (fromId, toId, trackIds) =>
      store.getState().moveTracksToPlaylist(fromId, toId, trackIds),
    setPlaylistCover: (id, url, crop) => store.getState().setPlaylistCover(id, url, crop),
    togglePlaylistPin: (id) => store.getState().togglePlaylistPin(id),
  };
}
