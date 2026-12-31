import { describe, expect, it } from 'vitest';
import { buildSmartPlaylists, type SmartPlaylistInput } from './smartPlaylists';
import type { ProfileState } from '@store/slices/profile';
import type { Track } from '@store/types';

const NOW = 2_000_000_000_000;

function makeTrack(id: number, artistId: number, username: string, genre = 'pop'): Track {
  return {
    id,
    title: `track ${id}`,
    permalink_url: `https://soundcloud.com/a/${id}`,
    duration: 200_000,
    genre,
    user: { id: artistId, username },
  };
}

function profile(overrides: Partial<ProfileState> = {}): ProfileState {
  return {
    version: 1,
    artists: {},
    tracks: {},
    genres: {},
    dislikedTracks: [],
    dislikedArtists: [],
    ...overrides,
  };
}

function input(overrides: Partial<SmartPlaylistInput> = {}): SmartPlaylistInput {
  return {
    favorites: [],
    history: [],
    playlists: [],
    profile: profile(),
    now: NOW,
    ...overrides,
  };
}

describe('smart playlists', () => {
  it('orders on-repeat by decayed profile weight and excludes disliked tracks and artists', () => {
    const tracks = [
      makeTrack(1, 10, 'A'),
      makeTrack(2, 10, 'A'),
      makeTrack(3, 11, 'B'),
      makeTrack(4, 12, 'C'),
      makeTrack(5, 200, 'Blocked'),
    ];
    const result = buildSmartPlaylists(
      input({
        favorites: tracks.slice(0, 3),
        history: [tracks[3], tracks[4]],
        profile: profile({
          tracks: {
            1: { id: 1, w: 10, updatedAt: NOW },
            2: { id: 2, w: 5, updatedAt: NOW },
            3: { id: 3, w: 30, updatedAt: NOW - 40 * 86_400_000 },
            4: { id: 4, w: 100, updatedAt: NOW },
          },
          dislikedTracks: [4],
          dislikedArtists: [200],
        }),
      })
    );
    const onRepeat = result.find((item) => item.id === 'on-repeat')!;
    expect(onRepeat.tracks.map((track) => track.id)).toEqual([1, 2, 3]);
  });

  it('falls back to history when the profile has no track weights', () => {
    const history = [makeTrack(1, 10, 'A'), makeTrack(2, 11, 'B')];
    const result = buildSmartPlaylists(input({ history }));
    expect(result.find((item) => item.id === 'on-repeat')!.tracks.map((track) => track.id)).toEqual([1, 2]);
  });

  it('shows only favorites missing from fresh history as forgotten', () => {
    const a = makeTrack(1, 10, 'A');
    const b = makeTrack(2, 11, 'B');
    const c = makeTrack(3, 12, 'C');
    const withHistory = buildSmartPlaylists(
      input({
        favorites: [a, b, c],
        history: [a],
        profile: profile({ dislikedTracks: [3] }),
      })
    );
    expect(withHistory.find((item) => item.id === 'forgotten-favorites')!.tracks.map((track) => track.id)).toEqual([2]);
    const noHistory = buildSmartPlaylists(input({ favorites: [a, b] }));
    expect(noHistory.find((item) => item.id === 'forgotten-favorites')!.tracks).toEqual([]);
  });

  it('taste radar prefers unseen local tracks from top artists and genres', () => {
    const a = makeTrack(11, 10, 'A', 'pop');
    const b = makeTrack(12, 30, 'B', 'rock');
    const c = makeTrack(13, 10, 'A', 'pop');
    const d = makeTrack(15, 10, 'A', 'pop');
    const result = buildSmartPlaylists(
      input({
        favorites: [a, d],
        history: [c],
        playlists: [{ id: 'p', name: 'p', tracks: [b, a] }],
        profile: profile({
          artists: { 10: { id: 10, username: 'A', w: 10, updatedAt: NOW } },
          genres: { rock: { w: 5, updatedAt: NOW } },
          dislikedTracks: [15],
        }),
      })
    );
    const radar = result.find((item) => item.id === 'taste-radar')!;
    expect(radar.tracks.map((track) => track.id)).toEqual([11, 12]);
  });

  it('returns empty radar without profile taste and never duplicates tracks', () => {
    const a = makeTrack(1, 10, 'A');
    const empty = buildSmartPlaylists(input({ favorites: [a], history: [a] }));
    expect(empty.find((item) => item.id === 'taste-radar')!.tracks).toEqual([]);
    const repeated = buildSmartPlaylists(
      input({
        favorites: [a],
        history: [a],
        playlists: [{ id: 'p', name: 'p', tracks: [a] }],
        profile: profile({
          artists: { 10: { id: 10, username: 'A', w: 10, updatedAt: NOW } },
        }),
      })
    );
    const radar = repeated.find((item) => item.id === 'taste-radar')!;
    expect(radar.tracks.map((track) => track.id)).toEqual([1]);
  });
});
