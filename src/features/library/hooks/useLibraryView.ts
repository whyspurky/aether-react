import { useMemo, useState, useSyncExternalStore } from 'react';
import type { Playlist } from '@store/types';
import { useStore } from '@store/store';
import { MAX_PLAYLIST_NAME_LENGTH, type PlaylistId } from '../model';
import { createZustandLibraryRepository } from '../zustandRepository';

function shuffleTracks<T>(items: T[]): T[] {
  const next = [...items];
  for (let index = next.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [next[index], next[swap]] = [next[swap], next[index]];
  }
  return next;
}

export function useLibraryView() {
  const repository = useMemo(() => createZustandLibraryRepository(), []);
  const library = useSyncExternalStore(
    repository.subscribe,
    repository.read,
    repository.read
  );
  const { favorites, history, playlists } = library;
  const createPlaylistAction = repository.createPlaylist;
  const deletePlaylistAction = repository.deletePlaylist;
  const clearFavorites = repository.clearFavorites;
  const clearHistory = repository.clearHistory;

  const [showCreateModal, setShowCreateModal] = useState(false);

  const playPlaylist = (playlist: Playlist, shuffled = false) => {
    const tracks = playlist.tracks ?? [];
    if (!tracks.length) return;
    const queue = shuffled ? shuffleTracks(tracks) : tracks;
    void useStore
      .getState()
      .playTrack(queue[0], queue, 0, playlist.name || playlist.title || 'плейлист');
  };

  const openCreate = () => setShowCreateModal(true);
  const closeCreate = () => setShowCreateModal(false);

  const createPlaylist = (name: string) => {
    if (name.length > MAX_PLAYLIST_NAME_LENGTH) return;
    createPlaylistAction(name);
    setShowCreateModal(false);
  };

  const deletePlaylist = (id: PlaylistId) => deletePlaylistAction(id);

  return {
    favorites,
    history,
    playlists,
    maxNameLength: MAX_PLAYLIST_NAME_LENGTH,
    showCreateModal,
    openCreate,
    closeCreate,
    createPlaylist,
    deletePlaylist,
    clearFavorites,
    clearHistory,
    playPlaylist,
  };
}
