import { useNavigate } from 'react-router-dom';
import { useContextMenu } from '@components/ui/ContextMenuProvider';
import { toast } from '@components/ui/Toast';
import { api } from '@lib/api';
import { cachePlaylistTracks } from '@lib/cachePlaylist';
import { isLocalCover } from '@lib/format';
import { useStore } from '@store/store';
import type { Playlist } from '@store/types';
import { exportPlaylistFile } from '../exportPlaylist';

function shuffleTracks<T>(items: T[]): T[] {
  const next = [...items];
  for (let index = next.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [next[index], next[swap]] = [next[swap], next[index]];
  }
  return next;
}

export function usePlaylistMenu(onDeleteRequest: (playlist: Playlist) => void) {
  const contextMenu = useContextMenu();
  const navigate = useNavigate();

  const openPlaylistMenu = (event: React.MouseEvent<HTMLElement>, playlist: Playlist) => {
    const state = useStore.getState();
    const tracks = playlist.tracks ?? [];
    const playPlaylist = (shuffled = false) => {
      if (!tracks.length) return;
      const queue = shuffled ? shuffleTracks(tracks) : tracks;
      void state.playTrack(queue[0], queue, 0, playlist.name || playlist.title || 'плейлист');
    };
    const enqueuePlaylist = () => {
      for (const track of tracks) state.addToQueue(track);
      if (tracks.length) toast('в очереди', `${playlist.title}, ${tracks.length} трек(ов)`);
    };
    const cachePlaylist = () => {
      if (!tracks.length) return;
      void cachePlaylistTracks(tracks, { quality: state.offline.quality }).catch(() => {});
    };

    // меню открываем в точке клика, а не под карточкой
    contextMenu.open(
      event.clientX,
      event.clientY,
      [
        { label: 'слушать', icon: 'play', onClick: () => playPlaylist() },
        {
          label: 'перемешать',
          icon: 'shuffle',
          onClick: () => playPlaylist(true),
        },
        { label: 'в очередь', icon: 'plus', onClick: enqueuePlaylist },
        {
          label: 'вкус по плейлисту',
          icon: 'sparkles',
          onClick: () => {
            for (const track of tracks) {
              state.recordListenEvent('playlist', track);
            }
          },
        },
        {
          label: 'кэшировать',
          icon: 'download-cloud',
          onClick: cachePlaylist,
        },
        ...(playlist.sourceId !== undefined && !playlist.dirty
          ? [
              {
                label: 'обновить',
                icon: 'rotate-ccw',
                onClick: () => {
                  void api
                    .getPlaylistTracks(String(playlist.sourceId))
                    .then((fresh) =>
                      state.importPlaylist(
                        playlist.name || playlist.title || 'плейлист',
                        fresh,
                        // свой файл обложки нельзя писать в artwork_url: он не переживёт сброс
                        playlist.customArtworkUrl && !isLocalCover(playlist.customArtworkUrl)
                          ? playlist.customArtworkUrl
                          : playlist.artwork_url,
                        playlist.sourceId
                      )
                    )
                    .catch(() => {});
                },
              },
            ]
          : []),
        {
          label: playlist.pinned ? 'открепить' : 'закрепить',
          icon: 'bookmark',
          onClick: () => state.togglePlaylistPin(playlist.id),
        },
        {
          label: 'редактировать',
          icon: 'pencil',
          onClick: () => navigate(`/library/${playlist.id}?edit=1`),
        },
        {
          label: 'в m3u8',
          icon: 'download',
          onClick: () => exportPlaylistFile(playlist, 'm3u8'),
        },
        {
          label: 'в csv',
          icon: 'download',
          onClick: () => exportPlaylistFile(playlist, 'csv'),
        },
        {
          label: 'в json',
          icon: 'download',
          onClick: () => exportPlaylistFile(playlist, 'json'),
        },
        {
          label: 'удалить',
          icon: 'trash-2',
          danger: true,
          onClick: () => onDeleteRequest(playlist),
        },
      ],
      event.currentTarget
    );
  };

  return { openPlaylistMenu };
}
