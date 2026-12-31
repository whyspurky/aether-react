import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Playlist, Track } from '@store/types';
import { exportPlaylistFile } from './exportPlaylist';

function track(partial: Partial<Track>): Track {
  return {
    id: 1,
    title: 'Song',
    duration: 180_000,
    ...partial,
  } as Track;
}

function playlist(tracks: Track[]): Playlist {
  return { id: 'p1', name: 'my:list?', tracks } as Playlist;
}

describe('exportPlaylistFile', () => {
  const blobs: Blob[] = [];
  let clickSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    blobs.length = 0;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn((blob: Blob) => {
        blobs.push(blob);
        return 'blob:mock';
      }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  afterEach(() => {
    clickSpy.mockRestore();
  });

  it('writes m3u8 with extinf, url and sanitized name', async () => {
    exportPlaylistFile(
      playlist([
        track({ title: 'A', duration: 61_400, permalink_url: 'https://sc.test/a', user: { username: 'One' } as Track['user'] }),
        track({ id: 2, title: 'без ссылки', user: { username: 'Two' } as Track['user'] }),
      ]),
      'm3u8'
    );
    expect(clickSpy).toHaveBeenCalledTimes(1);
    const text = await blobs[0].text();
    expect(text.split('\n')).toEqual([
      '#EXTM3U',
      '#EXTINF:61,One - A',
      'https://sc.test/a',
      '#EXTINF:180,Two - без ссылки',
    ]);
  });

  it('escapes csv cells and keeps duration in milliseconds', async () => {
    exportPlaylistFile(
      playlist([track({ title: 'say "hi", ok', duration: 1234.6, permalink_url: 'https://sc.test/x', user: { username: 'a,b' } as Track['user'] })]),
      'csv'
    );
    const text = await blobs[0].text();
    expect(text.split('\n')).toEqual([
      'title,artist,duration_ms,url',
      '"say ""hi"", ok","a,b",1235,https://sc.test/x',
    ]);
  });

  it('writes json rows with source and externalId', async () => {
    exportPlaylistFile(
      playlist([track({ title: 'X', source: 'ytmusic', external_id: 'vid', user: { username: 'U' } as Track['user'] })]),
      'json'
    );
    const rows = JSON.parse(await blobs[0].text());
    expect(rows).toEqual([
      { title: 'X', artist: 'U', durationMs: 180000, url: '', source: 'ytmusic', externalId: 'vid' },
    ]);
  });

  it('does nothing for an empty playlist', () => {
    exportPlaylistFile(playlist([]), 'm3u8');
    expect(clickSpy).not.toHaveBeenCalled();
    expect(blobs).toHaveLength(0);
  });
});
