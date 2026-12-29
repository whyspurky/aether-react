import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { api } from '@lib/api';
import { isPlaylistImported, playlistSourceArtwork } from '@/features/library/selectors';
import { LibraryPlaylistDetail } from '@/features/library/components/LibraryPlaylistDetail';
import { useStore } from '@store/store';
import type { Playlist, Track } from '@store/types';

interface OpenOptions {
  tracks?: Track[];
  // локальная подборка без запроса к api: например микс дня
  local?: boolean;
}

interface PlaylistDrawerValue {
  openPlaylist: (playlist: Playlist, options?: OpenOptions) => void;
  close: () => void;
}

const PlaylistDrawerContext = createContext<PlaylistDrawerValue>({
  openPlaylist: () => {},
  close: () => {},
});

export const usePlaylistDrawer = () => useContext(PlaylistDrawerContext);

function shuffleTracks<T>(items: T[]): T[] {
  const next = [...items];
  for (let index = next.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [next[index], next[swap]] = [next[swap], next[index]];
  }
  return next;
}

export function PlaylistDrawerProvider({ children }: { children: ReactNode }) {
  const [playlist, setPlaylist] = useState<Playlist | null>(null);
  const [tracks, setTracks] = useState<Track[]>([]);
  const [loading, setLoading] = useState(false);
  const [closing, setClosing] = useState(false);
  const closeTimer = useRef<number | null>(null);
  const requestId = useRef(0);
  const location = useLocation();
  const importPlaylist = useStore((state) => state.importPlaylist);
  const imported = useStore((state) =>
    playlist ? isPlaylistImported(state.library.playlists, playlist.id) : false
  );

  const clearCloseTimer = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };

  const close = useCallback(() => {
    if (closing) return;
    requestId.current += 1;
    setClosing(true);
    clearCloseTimer();
    closeTimer.current = window.setTimeout(() => {
      setPlaylist(null);
      setTracks([]);
      setLoading(false);
      setClosing(false);
      closeTimer.current = null;
    }, 180);
  }, [closing]);

  useEffect(() => {
    return () => {
      clearCloseTimer();
    };
  }, []);

  useEffect(() => {
    if (playlist) close();
    // закрываем карточку при переходе по ссылке из трека или артиста
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname]);

  const openPlaylist = useCallback((next: Playlist, options?: OpenOptions) => {
    clearCloseTimer();
    setClosing(false);
    setPlaylist(next);
    const request = ++requestId.current;

    // готовый локальный срез играем и показываем сразу, без сети и skeleton
    if (options?.local) {
      setTracks(options.tracks ?? next.tracks ?? []);
      setLoading(false);
      return;
    }

    // не показываем первые 5 треков из поиска как готовый список:
    // сразу skeleton, потом полный список одним обновлением
    setTracks([]);
    setLoading(true);

    const id = String(next.id);
    // у yt music browseId лежит в external_id, числовой id это хэш
    const externalId = next.external_id ?? id;
    const yt = next.source === 'ytmusic';
    void Promise.all([
      (yt ? api.ytGetPlaylist(externalId) : api.getPlaylist(id)).catch(() => null),
      (yt ? api.ytGetPlaylistTracks(externalId) : api.getPlaylistTracks(id)).catch(
        () => [] as Track[]
      ),
    ]).then(([meta, loaded]) => {
      if (request !== requestId.current) return;

      if (meta) {
        // метаданные дают обложку и точное число треков, не подменяя уже загруженный список
        setPlaylist((current) =>
          current
            ? {
                ...current,
                ...meta,
                tracks: current.tracks,
                customArtworkUrl: current.customArtworkUrl ?? meta.customArtworkUrl,
              }
            : meta
        );
      }

      const full = loaded.length ? loaded : meta?.tracks ?? [];
      if (full.length) {
        setTracks(full);
      } else {
        // сеть не дала полный список: только теперь показываем запасной вариант
        setTracks(options?.tracks ?? next.tracks ?? []);
      }
      setLoading(false);
    });
  }, []);

  const localMix = !!playlist && String(playlist.id).startsWith('mix-');

  const play = (current: Playlist, shuffled = false) => {
    const list = shuffled ? shuffleTracks(tracks) : tracks;
    if (!list.length) return;
    void useStore
      .getState()
      .playTrack(list[0], list, 0, current.title || current.name || 'плейлист');
    close();
  };

  const addToLibrary = () => {
    if (!playlist || !tracks.length || imported) return;
    importPlaylist(
      playlist.title || playlist.name || 'плейлист',
      tracks,
      playlistSourceArtwork(playlist, false),
      playlist.id
    );
  };

  return (
    <PlaylistDrawerContext.Provider value={{ openPlaylist, close }}>
      {children}
      {playlist && (
        <LibraryPlaylistDetail
          playlist={{ ...playlist, tracks }}
          typeLabel={localMix ? 'микс дня' : undefined}
          icon={localMix ? 'audio-lines' : 'folder'}
          closing={closing}
          loading={loading}
          isImported={imported}
          onAddToLibrary={localMix ? undefined : addToLibrary}
          onClose={close}
          onPlay={play}
        />
      )}
    </PlaylistDrawerContext.Provider>
  );
}
