import type { Playlist } from '@store/types';

export function exportPlaylistFile(playlist: Playlist): void {
  const tracks = playlist.tracks ?? [];
  if (!tracks.length) return;

  const title = playlist.name || playlist.title || 'playlist';
  const lines = ['#EXTM3U'];
  for (const track of tracks) {
    const seconds = Math.round((track.duration || 0) / 1000);
    const artist = track.user?.username || 'unknown';
    lines.push(`#EXTINF:${seconds},${artist} - ${track.title || 'без названия'}`);
    if (track.permalink_url) lines.push(track.permalink_url);
  }

  const blob = new Blob([lines.join('\n')], { type: 'audio/x-mpegurl' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${title.replace(/[\\/:*?"<>|]/g, '_')}.m3u`;
  anchor.click();
  URL.revokeObjectURL(url);
}
