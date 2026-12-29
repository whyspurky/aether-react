import type { Track } from '@store/types';

// ссылка на трек: soundcloud отдает permalink_url, у yt music есть только video id
export function trackShareUrl(track: Track): string | null {
  if (track.permalink_url) return track.permalink_url;
  if (track.source === 'ytmusic' && track.external_id) {
    return `https://music.youtube.com/watch?v=${track.external_id}`;
  }
  return null;
}
