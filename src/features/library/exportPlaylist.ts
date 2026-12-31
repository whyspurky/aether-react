import type { Playlist, Track } from '@store/types';

export type PlaylistExportFormat = 'm3u8' | 'csv' | 'json';

function csvCell(value: string | number): string {
  const text = String(value ?? '');
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function artistOf(track: Track): string {
  return track.user?.username || 'unknown';
}

function download(name: string, content: string, type: string): void {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

// экспорт локального плейлиста: m3u8 для плееров, csv для таблиц и json для обмена
export function exportPlaylistFile(
  playlist: Playlist,
  format: PlaylistExportFormat = 'm3u8'
): void {
  const tracks = playlist.tracks ?? [];
  if (!tracks.length) return;

  const title = playlist.name || playlist.title || 'playlist';
  const safeName = title.replace(/[\\/:*?"<>|]/g, '_');

  if (format === 'csv') {
    const header = 'title,artist,duration_ms,url';
    const rows = tracks.map((track) =>
      [
        csvCell(track.title || ''),
        csvCell(artistOf(track)),
        csvCell(Math.round(track.duration || 0)),
        csvCell(track.permalink_url || ''),
      ].join(',')
    );
    download(`${safeName}.csv`, [header, ...rows].join('\n'), 'text/csv;charset=utf-8');
    return;
  }

  if (format === 'json') {
    const rows = tracks.map((track) => ({
      title: track.title || '',
      artist: artistOf(track),
      durationMs: Math.round(track.duration || 0),
      url: track.permalink_url || '',
      source: track.source ?? 'soundcloud',
      externalId: track.external_id,
    }));
    download(
      `${safeName}.json`,
      JSON.stringify(rows, null, 2),
      'application/json;charset=utf-8'
    );
    return;
  }

  const lines = ['#EXTM3U'];
  for (const track of tracks) {
    const seconds = Math.round((track.duration || 0) / 1000);
    lines.push(`#EXTINF:${seconds},${artistOf(track)} - ${track.title || 'без названия'}`);
    if (track.permalink_url) lines.push(track.permalink_url);
  }
  download(`${safeName}.m3u8`, lines.join('\n'), 'audio/x-mpegurl');
}
