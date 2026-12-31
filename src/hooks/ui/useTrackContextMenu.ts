import { useStore } from '@store/store';
import { useAddToPlaylist } from '@components/playlist/AddToPlaylistProvider';
import { useContextMenu } from '@components/ui/ContextMenuProvider';
import { toast } from '@components/ui/Toast';
import { trackCacheActions } from '@hooks/ui/useTrackCache';
import { trackShareUrl } from '@lib/share';
import type { ContextMenuItem } from '@components/ui/ContextMenu';
import type { Track } from '@store/types';

export interface TrackMenuOptions {
  // строка плейлиста: вместо добавления показываем удаление
  playlistId?: string | number;
  // строка очереди: добавляем удаление из очереди
  queue?: boolean;
  // строка моей волны: добавляем удаление из подбора
  onDropFromWave?: () => void;
  onRemove?: (track: Track) => void;
  // открыть меню под кнопкой, а не по курсору
  below?: boolean;
}

export function useTrackContextMenu() {
  const contextMenu = useContextMenu();
  const { open: openAddToPlaylist } = useAddToPlaylist();
  const { stateOf, ensureOffline, removeOffline, removeTemp } = trackCacheActions;

  const openTrackMenu = (
    track: Track,
    e: React.MouseEvent<HTMLElement>,
    options?: TrackMenuOptions
  ) => {
    const anchor = e.currentTarget;
    const rect = anchor.getBoundingClientRect();

    const x = options?.below ? rect.left : e.clientX;
    const y = options?.below ? rect.bottom + 4 : e.clientY;

    // состояние читаем в момент открытия: хук не должен подписывать каждую строку на избранное
    const state = useStore.getState();
    const cacheState = stateOf(track.id);
    const isFav = state.library.favorites.some((t) => t.id === track.id);
    const disliked = state.profile.dislikedTracks.includes(track.id);
    const artistId = track.user?.id;
    const dislikedArtist = artistId ? state.profile.dislikedArtists.includes(artistId) : false;
    const link = trackShareUrl(track);

    const items: ContextMenuItem[] = [
      {
        id: 'radio',
        label: 'начать станцию',
        icon: 'audio-waveform',
        onClick: () => void state.startRadio(track),
      },
      {
        id: 'play-next',
        label: 'играть следующим',
        icon: 'skip-forward',
        onClick: () => {
          if (state.player.currentTrack?.id === track.id) {
            toast('уже играет', track.title);
            return;
          }
          state.playNext(track);
          toast('играет следующим', track.title);
        },
      },
      {
        id: 'add-to-queue',
        label: 'добавить в очередь',
        icon: 'list',
        onClick: () => {
          state.addToQueue(track);
          toast('в очереди', track.title);
        },
      },
      {
        id: 'like',
        label: isFav ? 'убрать лайк' : 'нравится',
        icon: 'heart',
        active: isFav,
        onClick: () => {
          if (isFav) state.removeFromFavorites(track.id);
          else state.addToFavorites(track);
        },
      },
    ];

    if (options?.playlistId === undefined) {
      items.push({
        id: 'add-to-playlist',
        label: 'добавить в плейлист',
        icon: 'folder',
        // позиционируем по точке, где открылось меню, а не по краю строки
        onClick: () => openAddToPlaylist(track, { x, y }),
      });
    }

    items.push({
      id: 'track-note',
      label: 'заметка',
      icon: 'square-text',
      onClick: () => window.dispatchEvent(new CustomEvent('aether:track-note', { detail: track })),
    });

    if (link) {
      items.push({
        id: 'share',
        label: 'поделиться',
        icon: 'square-arrow-up-right-enter',
        onClick: () => {
          void navigator.clipboard
            .writeText(link)
            .then(() => toast('ссылка скопирована', track.title))
            .catch(() => toast('не удалось скопировать', track.title, 'error'));
        },
      });
    }

    items.push({
      id: 'hide-track',
      label: disliked ? 'снова рекомендовать' : 'не рекомендовать',
      icon: 'shield-ban',
      onClick: () => {
        if (disliked) {
          state.restoreDislike(track.id);
          toast('снова в рекомендациях', track.title);
          return;
        }
        state.recordDislike(track, 'track');
        toast('не рекомендуем', track.title, 'default', {
          label: 'вернуть',
          onClick: () => state.restoreDislike(track.id),
        });
      },
    });

    if (artistId) {
      items.push({
        id: 'hide-artist',
        label: dislikedArtist ? 'снова рекомендовать артиста' : 'не рекомендовать артиста',
        icon: 'user',
        onClick: () => {
          if (dislikedArtist) {
            state.restoreDislikeArtist(artistId);
            toast('артист снова в рекомендациях', track.user?.username);
            return;
          }
          state.recordDislike(track, 'artist');
          toast('не рекомендуем артиста', track.user?.username, 'default', {
            label: 'вернуть',
            onClick: () => state.restoreDislikeArtist(artistId),
          });
        },
      });
    }

    if (options?.onDropFromWave) {
      items.push({
        id: 'drop-from-wave',
        label: 'убрать из волны',
        icon: 'x',
        onClick: options.onDropFromWave,
      });
    }

    if (cacheState !== 'offline') {
      items.push({
        id: 'save-offline',
        label: 'сохранить офлайн',
        icon: 'download-cloud',
        onClick: () => {
          void ensureOffline(track)
            .then(() => toast('сохранено офлайн', track.title))
            .catch(() => toast('не удалось сохранить', track.title, 'error'));
        },
      });
    }

    // danger всегда в конце, кэш перед ним
    if (cacheState === 'temp') {
      items.push({
        id: 'remove-cache',
        label: 'удалить из кэша',
        icon: 'trash-2',
        danger: true,
        onClick: () => {
          void removeTemp(track)
            .then(() => toast('кэш очищен', track.title))
            .catch(() => toast('не удалось очистить', track.title, 'error'));
        },
      });
    }

    if (cacheState === 'offline') {
      items.push({
        id: 'remove-offline',
        label: 'удалить из офлайн',
        icon: 'trash-2',
        danger: true,
        onClick: () => {
          void removeOffline(track)
            .then(() => toast('убрано из офлайн', track.title))
            .catch(() => toast('не удалось убрать', track.title, 'error'));
        },
      });
    }

    if (options?.playlistId !== undefined) {
      const playlistId = options.playlistId;
      const isFavorites = playlistId === 'favorites';
      const isHistory = playlistId === 'history';
      items.push({
        id: 'remove-from-playlist',
        label: isFavorites
          ? 'удалить из избранного'
          : isHistory
            ? 'удалить из истории'
            : 'удалить из плейлиста',
        icon: 'trash-2',
        danger: true,
        onClick: () => {
          if (isFavorites) {
            state.removeFromFavorites(track.id);
            toast('убрано из избранного', track.title, 'default', {
              label: 'вернуть',
              onClick: () => state.addToFavorites(track),
            });
            return;
          }
          if (isHistory) {
            state.removeFromHistory(track.id);
            toast('убрано из истории', track.title, 'default', {
              label: 'вернуть',
              onClick: () => state.addToHistory(track),
            });
            return;
          }
          state.removeFromPlaylist(playlistId, track.id);
          toast('удалено из плейлиста', track.title, 'default', {
            label: 'вернуть',
            onClick: () => state.addToPlaylist(playlistId, track),
          });
        },
      });
    }

    if (options?.queue) {
      items.push({
        id: 'remove-from-queue',
        label: 'удалить из очереди',
        icon: 'trash-2',
        danger: true,
        onClick: () => {
          if (options.onRemove) options.onRemove(track);
          else state.removeFromQueue(track.id);
          toast('убрано из очереди', track.title, 'default', {
            label: 'вернуть',
            onClick: () => state.addToQueue(track),
          });
        },
      });
    } else if (options?.onRemove) {
      items.push({
        id: 'remove',
        label: 'удалить',
        icon: 'trash-2',
        danger: true,
        onClick: () => options.onRemove!(track),
      });
    }

    contextMenu.open(x, y, items, anchor);
  };

  return { openTrackMenu };
}
