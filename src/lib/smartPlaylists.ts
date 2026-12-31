import { decayed, type ProfileState } from '@store/slices/profile';
import type { Playlist, Track } from '@store/types';

// умные подборки считаются на лету из профиля и локальной библиотеки, без сети

export type SmartPlaylistId = 'on-repeat' | 'forgotten-favorites' | 'taste-radar';

export interface SmartPlaylist {
  id: SmartPlaylistId;
  title: string;
  description: string;
  tracks: Track[];
}

export interface SmartPlaylistInput {
  favorites: Track[];
  history: Track[];
  playlists: Playlist[];
  profile: ProfileState;
  now?: number;
  limit?: number;
}

export const SMART_PLAYLIST_LIMIT = 20;

function collectTracks(input: Omit<SmartPlaylistInput, 'profile'>): Map<number, Track> {
  const tracks = new Map<number, Track>();
  for (const track of input.favorites) tracks.set(track.id, track);
  for (const track of input.history) if (!tracks.has(track.id)) tracks.set(track.id, track);
  for (const playlist of input.playlists) {
    for (const track of playlist.tracks ?? []) {
      if (!tracks.has(track.id)) tracks.set(track.id, track);
    }
  }
  return tracks;
}

function isAllowed(track: Track, profile: ProfileState): boolean {
  if (profile.dislikedTracks.includes(track.id)) return false;
  const artistId = track.user?.id;
  return !(artistId !== undefined && profile.dislikedArtists.includes(artistId));
}

function normalizedGenre(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

export function buildSmartPlaylists(input: SmartPlaylistInput): SmartPlaylist[] {
  const now = input.now ?? Date.now();
  const limit = input.limit ?? SMART_PLAYLIST_LIMIT;
  const { profile, favorites, history } = input;
  const known = collectTracks(input);

  // на повторе: самый весомый свежий интерес к треку; без весов остаётся история
  const onRepeat: Track[] = [];
  const weightedTracks = Object.values(profile.tracks)
    .map((item) => ({ id: item.id, weight: decayed(item.w, item.updatedAt, now) }))
    .filter((item) => item.weight > 0)
    .sort((a, b) => b.weight - a.weight);
  for (const item of weightedTracks) {
    const track = known.get(item.id);
    if (track && isAllowed(track, profile)) onRepeat.push(track);
    if (onRepeat.length >= limit) break;
  }
  if (onRepeat.length === 0) {
    for (const track of history) {
      if (isAllowed(track, profile)) onRepeat.push(track);
      if (onRepeat.length >= limit) break;
    }
  }

  // забытые фавориты: любимые треки, которых нет в последних прослушиваниях
  const recentIds = new Set(history.slice(0, 30).map((track) => track.id));
  const forgotten = history.length === 0
    ? []
    : favorites
        .filter((track) => isAllowed(track, profile) && !recentIds.has(track.id))
        .slice(0, limit);

  // вкусовой радар: артисты и жанры из профиля, сначала треки не из свежей истории
  const artistWeights = new Map<number, number>();
  for (const artist of Object.values(profile.artists)) {
    const weight = decayed(artist.w, artist.updatedAt, now);
    if (weight > 0) artistWeights.set(artist.id, weight);
  }
  const genreWeights = new Map<string, number>();
  for (const [genre, item] of Object.entries(profile.genres)) {
    const weight = decayed(item.w, item.updatedAt, now);
    if (weight > 0) genreWeights.set(genre, weight);
  }
  const historyIds = new Set(history.map((track) => track.id));
  const pool = [...known.values()].filter((track) => isAllowed(track, profile));
  const unseen = pool.filter((track) => !historyIds.has(track.id));
  const radarPool = unseen.length > 0 ? unseen : pool;
  const scored = radarPool
    .map((track) => {
      const artist = track.user?.id !== undefined ? artistWeights.get(track.user.id) ?? 0 : 0;
      const genre = genreWeights.get(normalizedGenre(track.genre)) ?? 0;
      return { track, score: artist + genre * 0.5 };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.track.id - b.track.id);
  const radar = artistWeights.size === 0 && genreWeights.size === 0
    ? []
    : scored.slice(0, limit).map((item) => item.track);

  return [
    {
      id: 'on-repeat',
      title: 'на повторе',
      description: 'треки, к которым вы чаще всего возвращались',
      tracks: onRepeat,
    },
    {
      id: 'forgotten-favorites',
      title: 'забытые фавориты',
      description: 'любимые треки, которых давно нет в истории',
      tracks: forgotten,
    },
    {
      id: 'taste-radar',
      title: 'вкусовой радар',
      description: 'артисты и жанры из вашего вкуса, без свежей истории',
      tracks: radar,
    },
  ];
}
