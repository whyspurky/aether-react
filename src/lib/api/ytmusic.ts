import { invokeCmd, invokeCmdStrict } from './client';
import { parseList, parseOne, playlistSchema, trackSchema } from './schemas';
import type { Playlist, Track } from '@store/types';

interface PagePayload {
  collection?: unknown;
  has_more?: boolean;
  count?: number;
  next_cursor?: string | null;
}

export interface YtSearchPage<T> {
  items: T[];
  // continuation token следующей страницы, у yt music вместо offset
  cursor?: string;
}

export const ytmusicApi = {
  ytSearchTracks: async (query: string, limit = 20, cursor?: string): Promise<YtSearchPage<Track>> => {
    if (!query.trim()) return { items: [] };
    const data = await invokeCmdStrict<PagePayload>('yt_search_tracks', {
      query,
      limit,
      cursor: cursor ?? null,
    });
    return {
      items: parseList(trackSchema, data?.collection),
      cursor: data?.next_cursor ?? undefined,
    };
  },

  ytSearchPlaylists: async (query: string, limit = 20, cursor?: string): Promise<YtSearchPage<Playlist>> => {
    if (!query.trim()) return { items: [] };
    const data = await invokeCmdStrict<PagePayload>('yt_search_playlists', {
      query,
      limit,
      cursor: cursor ?? null,
    });
    return {
      items: parseList(playlistSchema, data?.collection),
      cursor: data?.next_cursor ?? undefined,
    };
  },

  ytGetPlaylist: async (urlOrId: string): Promise<Playlist | null> => {
    const data = await invokeCmd<unknown>('yt_get_playlist', { urlOrId });
    return parseOne(playlistSchema, data);
  },

  ytGetPlaylistTracks: async (urlOrId: string): Promise<Track[]> => {
    const data = await invokeCmd<PagePayload>('yt_get_playlist_tracks', { urlOrId });
    return parseList(trackSchema, data?.collection);
  },

  ytDlpStatus: async (): Promise<{
    installed: boolean;
    path?: string;
    version?: string | null;
  } | null> => {
    return await invokeCmd<{ installed: boolean; path?: string; version?: string | null }>(
      'yt_dlp_status'
    );
  },

  ytDlpInstall: async (): Promise<void> => {
    // установка качает бинарь: ошибку нужно показать, а не проглотить
    await invokeCmdStrict('yt_dlp_install');
  },

  ytDlpUpdate: async (): Promise<void> => {
    await invokeCmdStrict('yt_dlp_update');
  },
};
