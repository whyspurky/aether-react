import type { Track } from '@store/types';
import type { PlaylistSort } from '@store/slices/ui';

function duplicateKey(track: Track): string {
  return `${(track.title || '').trim().toLowerCase()}|${(track.user?.username || '').trim().toLowerCase()}`;
}

export function sortPlaylistTracks(tracks: Track[], sort: PlaylistSort): Track[] {
  const next = [...tracks];

  if (sort === 'title') {
    next.sort((a, b) => (a.title || '').localeCompare(b.title || '', 'ru'));
  } else if (sort === 'artist') {
    next.sort((a, b) =>
      (a.user?.username || '').localeCompare(b.user?.username || '', 'ru')
    );
  } else if (sort === 'duration') {
    next.sort((a, b) => (a.duration || 0) - (b.duration || 0));
  } else if (sort === 'duplicates') {
    const counts = new Map<string, number>();
    for (const track of next) {
      const key = duplicateKey(track);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return next.filter((track) => (counts.get(duplicateKey(track)) || 0) > 1);
  }

  return next;
}
