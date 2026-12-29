import { invokeCmd, invokeCmdStrict } from './client';
import { parseList, parseOne, playlistSchema, trackSchema, userSchema, feedItemSchema } from './schemas';
import type { FeedItem, Track, User, Playlist } from '@store/types';

export interface ArtistSectionResult<T> {
  items: T[];
  hasMore: boolean;
  // сколько элементов пришло в сыром ответе, для смещения пагинации
  count?: number;
  // курсор следующей страницы из next_href
  cursor?: string;
}

// ответ команды: конверт страницы из rust
interface PagePayload {
  collection?: unknown;
  has_more?: boolean;
  count?: number;
  next_cursor?: string | null;
}

export const soundcloudApi = {
  searchTracks: async (query: string, limit = 20, offset = 0): Promise<Track[]> => {
    if (!query || !query.trim()) return [];
    const data = await invokeCmdStrict<PagePayload>('search_tracks', { query, limit, offset });
    return parseList(trackSchema, data?.collection);
  },

  searchUsers: async (query: string, offset = 0, limit = 50): Promise<User[]> => {
    const data = await invokeCmdStrict<PagePayload>('search_users', { query, limit, offset });
    // без треков артист в поиске бесполезен
    return parseList(userSchema, data?.collection).filter((user) => (user.track_count ?? 0) > 0);
  },

  searchPlaylists: async (query: string, limit = 10, offset = 0): Promise<Playlist[]> => {
    const data = await invokeCmdStrict<PagePayload>('search_playlists', { query, limit, offset });
    return parseList(playlistSchema, data?.collection);
  },

  getUserTracks: async (
    userId: number,
    limit = 30,
    offset = 0,
    sort: 'popular' | 'new' = 'new',
    cursor?: string
  ): Promise<ArtistSectionResult<Track>> => {
    const data = await invokeCmdStrict<PagePayload>('get_user_tracks', {
      userId: String(userId),
      limit,
      offset,
      cursor: cursor ?? null,
      sort,
    });
    return {
      items: parseList(trackSchema, data?.collection),
      hasMore: !!data?.has_more,
      count: typeof data?.count === 'number' ? data.count : undefined,
      cursor: typeof data?.next_cursor === 'string' ? data.next_cursor : undefined,
    };
  },

  getUserPopularTracks: async (userId: number, limit = 10): Promise<ArtistSectionResult<Track>> => {
    const data = await invokeCmdStrict<PagePayload>('get_user_popular_tracks', { userId: String(userId), limit });
    return {
      items: parseList(trackSchema, data?.collection),
      hasMore: !!data?.has_more,
      count: typeof data?.count === 'number' ? data.count : undefined,
    };
  },

  getRelatedArtists: async (
    userId: number,
    limit = 12,
    offset = 0
  ): Promise<ArtistSectionResult<User>> => {
    const data = await invokeCmdStrict<PagePayload>('get_related_artists', {
      userId: String(userId),
      limit,
      offset,
    });
    return {
      items: parseList(userSchema, data?.collection),
      hasMore: !!data?.has_more,
      count: typeof data?.count === 'number' ? data.count : undefined,
    };
  },

  // в репостах бывают и треки и альбомы, разбираем на два списка
  getUserReposts: async (
    userId: number,
    limit = 30,
    offset = 0
  ): Promise<ArtistSectionResult<Track> & { playlists: Playlist[] }> => {
    const data = await invokeCmdStrict<PagePayload>('get_user_reposts', { userId: String(userId), limit, offset });
    const collection = Array.isArray(data?.collection) ? data.collection : [];
    const tracks: Track[] = [];
    const playlists: Playlist[] = [];

    for (const item of collection) {
      const track = parseOne(trackSchema, (item as { track?: unknown })?.track);
      const playlist = parseOne(playlistSchema, (item as { playlist?: unknown })?.playlist);
      if (track) tracks.push(track);
      else if (playlist) playlists.push(playlist);
    }

    return {
      items: tracks,
      playlists,
      hasMore: !!data?.has_more,
      count: collection.length,
    };
  },

  getUser: async (userId: number): Promise<User | null> => {
    const data = await invokeCmdStrict<unknown>('get_user', { userId: String(userId) });
    return parseOne(userSchema, data);
  },

  getPlaylist: async (playlistId: string): Promise<Playlist | null> => {
    const data = await invokeCmd<unknown>('get_playlist', { urlOrId: playlistId });
    return parseOne(playlistSchema, data);
  },

  getPlaylistTracks: async (playlistId: string): Promise<Track[]> => {
    const data = await invokeCmd<PagePayload>('get_playlist_tracks', { urlOrId: playlistId });
    return parseList(trackSchema, data?.collection);
  },

  getUserPlaylists: async (userId: number, limit = 30, offset = 0): Promise<ArtistSectionResult<Playlist>> => {
    const data = await invokeCmdStrict<PagePayload>('get_user_playlists', { userId: String(userId), limit, offset });
    return {
      items: parseList(playlistSchema, data?.collection),
      hasMore: !!data?.has_more,
      count: typeof data?.count === 'number' ? data.count : undefined,
    };
  },

  fetchUrl: async (url: string): Promise<any> => {
    return await invokeCmd('fetch_url', { url });
  },

  // лайки аккаунта, только чтение: запись наружу не делаем
  myLikes: async (cursor?: string, limit = 200): Promise<{ collection: Track[]; hasMore: boolean; cursor: string | null }> => {
    const data = await invokeCmdStrict<PagePayload>('my_likes', { cursor: cursor ?? null, limit });
    return {
      collection: parseList(trackSchema, data?.collection),
      hasMore: Boolean(data?.has_more),
      cursor: data?.next_cursor ?? null,
    };
  },

  // плейлисты аккаунта, тоже только чтение
  myPlaylists: async (cursor?: string, limit = 50): Promise<{ collection: Playlist[]; hasMore: boolean; cursor: string | null }> => {
    const data = await invokeCmdStrict<PagePayload>('my_playlists', { cursor: cursor ?? null, limit });
    return {
      collection: parseList(playlistSchema, data?.collection),
      hasMore: Boolean(data?.has_more),
      cursor: data?.next_cursor ?? null,
    };
  },

  // лента подписок, нормализованные активности
  myFeed: async (cursor?: string, limit = 20): Promise<{ collection: FeedItem[]; hasMore: boolean; cursor: string | null }> => {
    const data = await invokeCmdStrict<PagePayload>('my_feed', { cursor: cursor ?? null, limit });
    return {
      collection: parseList(feedItemSchema, data?.collection),
      hasMore: Boolean(data?.has_more),
      cursor: data?.next_cursor ?? null,
    };
  },
};
