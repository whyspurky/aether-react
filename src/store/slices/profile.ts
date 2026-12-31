import type { SliceCreator } from './root';

export type ListenEvent = 'start' | 'complete' | 'skip' | 'like' | 'dislike' | 'playlist';

export interface ProfileTrackLike {
  id?: number;
  genre?: string;
  user?: {
    id?: number;
    username?: string;
    avatar_url?: string;
  };
}

interface Weighted {
  w: number;
  updatedAt: number;
}

export interface ProfileArtist extends Weighted {
  id: number;
  username: string;
  avatar_url?: string;
}

export interface ProfileTrack extends Weighted {
  id: number;
}

export interface ProfileState {
  // растет на каждом событии: по нему волна понимает, что вкус изменился
  version: number;
  artists: Record<number, ProfileArtist>;
  tracks: Record<number, ProfileTrack>;
  genres: Record<string, Weighted>;
  dislikedTracks: number[];
  dislikedArtists: number[];
}

export interface ProfileSlice {
  profile: ProfileState;
  recordListenEvent: (kind: ListenEvent, track: ProfileTrackLike) => void;
  // серверная история и лайки аккаунта дополняют профиль только новыми треками
  mergeServerTaste: (history: ProfileTrackLike[], likedIds: number[]) => void;
  recordDislike: (track: ProfileTrackLike, scope?: 'track' | 'artist') => void;
  restoreDislike: (trackId: number) => void;
  restoreDislikeArtist: (artistId: number) => void;
  resetProfile: () => void;
}

export const PROFILE_WEIGHTS: Record<ListenEvent, number> = {
  start: 1,
  complete: 5,
  skip: -3,
  like: 8,
  dislike: -10,
  playlist: 6,
};

const HALF_LIFE_DAYS = 14;
const ARTISTS_MAX = 300;
const TRACKS_MAX = 500;
const GENRES_MAX = 50;
const DISLIKED_MAX = 200;

export function decayed(weight: number, updatedAt: number, now = Date.now()): number {
  const days = Math.max(0, now - updatedAt) / 86_400_000;
  return weight * Math.pow(0.5, days / HALF_LIFE_DAYS);
}

function normalizeGenre(genre: string | undefined): string | null {
  if (!genre) return null;
  const value = genre.trim().toLowerCase();
  return value.length > 0 ? value : null;
}

function trimNumeric<T extends Weighted>(
  items: Record<number, T>,
  max: number,
  now: number
): Record<number, T> {
  const keys = Object.keys(items).map(Number);
  if (keys.length <= max) return items;
  const kept = keys
    .sort((a, b) => decayed(items[b].w, items[b].updatedAt, now) - decayed(items[a].w, items[a].updatedAt, now))
    .slice(0, max);
  const next: Record<number, T> = {};
  for (const key of kept) next[key] = items[key];
  return next;
}

function trimNamed<T extends Weighted>(items: Record<string, T>, max: number, now: number): Record<string, T> {
  const keys = Object.keys(items);
  if (keys.length <= max) return items;
  const kept = keys
    .sort((a, b) => decayed(items[b].w, items[b].updatedAt, now) - decayed(items[a].w, items[a].updatedAt, now))
    .slice(0, max);
  const next: Record<string, T> = {};
  for (const key of kept) next[key] = items[key];
  return next;
}

export const initialProfileState: ProfileState = {
  version: 0,
  artists: {},
  tracks: {},
  genres: {},
  dislikedTracks: [],
  dislikedArtists: [],
};

export function seedProfile(
  history: ProfileTrackLike[],
  favorites: ProfileTrackLike[]
): ProfileState {
  const now = Date.now();
  const state: ProfileState = {
    ...initialProfileState,
    artists: {},
    tracks: {},
    genres: {},
    dislikedTracks: [],
    dislikedArtists: [],
  };

  const apply = (track: ProfileTrackLike, weight: number) => {
    const artist = track.user;
    if (artist?.id) {
      const prev = state.artists[artist.id];
      state.artists[artist.id] = {
        id: artist.id,
        username: artist.username || prev?.username || '',
        avatar_url: artist.avatar_url || prev?.avatar_url,
        w: (prev?.w ?? 0) + weight,
        updatedAt: now,
      };
    }
    if (track.id) {
      const prev = state.tracks[track.id];
      state.tracks[track.id] = { id: track.id, w: (prev?.w ?? 0) + weight, updatedAt: now };
    }
    const genre = normalizeGenre(track.genre);
    if (genre) {
      const prev = state.genres[genre];
      state.genres[genre] = { w: (prev?.w ?? 0) + weight, updatedAt: now };
    }
  };

  for (const track of Array.isArray(history) ? history : []) apply(track, PROFILE_WEIGHTS.start);
  for (const track of Array.isArray(favorites) ? favorites : []) apply(track, PROFILE_WEIGHTS.like);

  state.artists = trimNumeric(state.artists, ARTISTS_MAX, now);
  state.tracks = trimNumeric(state.tracks, TRACKS_MAX, now);
  state.genres = trimNamed(state.genres, GENRES_MAX, now);
  return state;
}

export function topArtists(profile: ProfileState, limit: number): ProfileArtist[] {
  return Object.values(profile.artists)
    .map((artist) => ({ ...artist, w: decayed(artist.w, artist.updatedAt) }))
    .filter((artist) => artist.w > 0)
    .sort((a, b) => b.w - a.w)
    .slice(0, limit);
}

export function topTracks(profile: ProfileState, limit: number): ProfileTrack[] {
  return Object.values(profile.tracks)
    .map((track) => ({ ...track, w: decayed(track.w, track.updatedAt) }))
    .filter((track) => track.w > 0)
    .sort((a, b) => b.w - a.w)
    .slice(0, limit);
}

export function topGenres(profile: ProfileState, limit: number): { name: string; w: number }[] {
  return Object.entries(profile.genres)
    .map(([name, value]) => ({ name, w: decayed(value.w, value.updatedAt) }))
    .filter((genre) => genre.w > 0)
    .sort((a, b) => b.w - a.w)
    .slice(0, limit);
}

// артисты, которые уже звучали: новинкой считается артист вне этого списка
export function heardArtists(profile: ProfileState, limit: number): number[] {
  return topArtists(profile, limit).map((artist) => artist.id);
}

// волна строится только когда есть на чем: положительный вес у артиста или трека
export function hasProfileSeeds(profile: ProfileState): boolean {
  return topArtists(profile, 1).length > 0 || topTracks(profile, 1).length > 0;
}

export const createProfileSlice: SliceCreator<ProfileSlice> = (set, get) => ({
  profile: initialProfileState,

  recordListenEvent: (kind: ListenEvent, track: ProfileTrackLike) => {
    const delta = PROFILE_WEIGHTS[kind];
    if (!delta) return;

    set((s) => {
      const now = Date.now();
      const artists = { ...s.profile.artists };
      const tracks = { ...s.profile.tracks };
      const genres = { ...s.profile.genres };

      const user = track.user;
      if (user?.id) {
        const prev = artists[user.id];
        artists[user.id] = {
          id: user.id,
          username: user.username || prev?.username || '',
          avatar_url: user.avatar_url || prev?.avatar_url,
          w: (prev ? decayed(prev.w, prev.updatedAt, now) : 0) + delta,
          updatedAt: now,
        };
      }

      if (track.id) {
        const prev = tracks[track.id];
        tracks[track.id] = {
          id: track.id,
          w: (prev ? decayed(prev.w, prev.updatedAt, now) : 0) + delta,
          updatedAt: now,
        };
      }

      const genre = normalizeGenre(track.genre);
      if (genre) {
        const prev = genres[genre];
        genres[genre] = {
          w: (prev ? decayed(prev.w, prev.updatedAt, now) : 0) + delta,
          updatedAt: now,
        };
      }

      return {
        profile: {
          ...s.profile,
          version: s.profile.version + 1,
          artists: trimNumeric(artists, ARTISTS_MAX, now),
          tracks: trimNumeric(tracks, TRACKS_MAX, now),
          genres: trimNamed(genres, GENRES_MAX, now),
        },
      };
    });
  },

  mergeServerTaste: (history: ProfileTrackLike[], likedIds: number[]) => {
    const incoming = new Map<number, { track: ProfileTrackLike; weight: number }>();
    for (const track of Array.isArray(history) ? history : []) {
      if (track?.id) incoming.set(track.id, { track, weight: PROFILE_WEIGHTS.start });
    }
    for (const id of Array.isArray(likedIds) ? likedIds : []) {
      const prev = incoming.get(id);
      incoming.set(id, {
        track: prev?.track ?? { id },
        weight: prev ? Math.max(prev.weight, PROFILE_WEIGHTS.like) : PROFILE_WEIGHTS.like,
      });
    }
    if (incoming.size === 0) return;

    set((s) => {
      const now = Date.now();
      const artists = { ...s.profile.artists };
      const tracks = { ...s.profile.tracks };
      const genres = { ...s.profile.genres };
      let changed = false;

      for (const [id, { track, weight }] of incoming) {
        // локальная история первична: трек с локальным весом не дублируем
        if (tracks[id]) continue;
        changed = true;
        tracks[id] = { id, w: weight, updatedAt: now };

        const artist = track.user;
        if (artist?.id) {
          const prev = artists[artist.id];
          artists[artist.id] = {
            id: artist.id,
            username: artist.username || prev?.username || '',
            avatar_url: artist.avatar_url || prev?.avatar_url,
            w: (prev ? decayed(prev.w, prev.updatedAt, now) : 0) + weight,
            updatedAt: now,
          };
        }

        const genre = normalizeGenre(track.genre);
        if (genre) {
          const prev = genres[genre];
          genres[genre] = {
            w: (prev ? decayed(prev.w, prev.updatedAt, now) : 0) + weight,
            updatedAt: now,
          };
        }
      }

      if (!changed) return {};
      return {
        profile: {
          ...s.profile,
          version: s.profile.version + 1,
          artists: trimNumeric(artists, ARTISTS_MAX, now),
          tracks: trimNumeric(tracks, TRACKS_MAX, now),
          genres: trimNamed(genres, GENRES_MAX, now),
        },
      };
    });
  },

  recordDislike: (track: ProfileTrackLike, scope: 'track' | 'artist' = 'track') => {
    get().recordListenEvent('dislike', track);

    set((s) => {
      const dislikedTracks = track.id
        ? [track.id, ...s.profile.dislikedTracks.filter((id) => id !== track.id)].slice(0, DISLIKED_MAX)
        : s.profile.dislikedTracks;
      const artistId = track.user?.id;
      const dislikedArtists =
        scope === 'artist' && artistId
          ? [artistId, ...s.profile.dislikedArtists.filter((id) => id !== artistId)].slice(0, DISLIKED_MAX)
          : s.profile.dislikedArtists;
      return { profile: { ...s.profile, dislikedTracks, dislikedArtists } };
    });
  },

  restoreDislike: (trackId: number) =>
    set((s) => ({
      profile: {
        ...s.profile,
        dislikedTracks: s.profile.dislikedTracks.filter((id) => id !== trackId),
      },
    })),

  restoreDislikeArtist: (artistId: number) =>
    set((s) => ({
      profile: {
        ...s.profile,
        dislikedArtists: s.profile.dislikedArtists.filter((id) => id !== artistId),
      },
    })),

  resetProfile: () => set({ profile: { ...initialProfileState } }),
});
