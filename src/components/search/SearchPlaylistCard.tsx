import { useState } from 'react';
import { Icon } from '@components/ui/Icon';
import { Artwork } from '@components/ui/Artwork';
import { useStore } from '@store/store';
import { api } from '@lib/api';
import { usePlaylistDrawer } from '@components/playlist/PlaylistDrawerProvider';
import { isPlaylistImported, playlistArtwork } from '@/features/library/selectors';
import { useCoverShapeClass } from '@lib/coverShape';
import { playlistCoverStyle } from '@lib/coverCrop';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';
import type { Playlist } from '@store/types';

interface Props {
  playlist: Playlist;
}

const TYPE_LABELS: Record<string, string> = {
  album: 'альбом',
  ep: 'ep',
  playlist: 'плейлист',
};

export function SearchPlaylistCard({ playlist }: Props) {
  const { openPlaylist } = usePlaylistDrawer();
  const importPlaylist = useStore((s) => s.importPlaylist);
  const libraryPlaylists = useStore((s) => s.library.playlists);
  const coverShape = useCoverShapeClass();
  const transparent = usePanelsTransparent();

  const coverUrl = playlistArtwork(playlist) ?? null;

  const title = playlist.title || playlist.name || 'без названия';
  const typeLabel = TYPE_LABELS[playlist.playlist_type || 'playlist'];

  const isImported = isPlaylistImported(libraryPlaylists, playlist.id);

  const [importing, setImporting] = useState(false);
  const [justImported, setJustImported] = useState(false);

  const open = () => openPlaylist(playlist);

  const handleImport = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isImported || importing) return;

    setImporting(true);
    try {
      const tracks =
        playlist.source === 'ytmusic'
          ? await api.ytGetPlaylistTracks(playlist.external_id ?? String(playlist.id))
          : await api.getPlaylistTracks(String(playlist.id));
      const cover = playlistArtwork(playlist);
      importPlaylist(title, tracks, cover, playlist.id);
      setJustImported(true);
      window.setTimeout(() => setJustImported(false), 700);
    } catch {
    } finally {
      setImporting(false);
    }
  };

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={open}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      }}
      className={`flex items-center gap-3 p-3 rounded-xl border border-border-subtle hover:border-[color-mix(in_srgb,var(--accent-primary)_40%,transparent)] hover:bg-[var(--accent-muted)] transition-all duration-200 cursor-pointer group outline-none focus-visible:border-[color-mix(in_srgb,var(--accent-primary)_40%,transparent)] focus-visible:bg-[var(--accent-muted)] ${
        transparent ? 'bg-bg-card/60 backdrop-blur-sm' : 'bg-bg-card'
      }`}
    >
      <Artwork
        src={coverUrl}
        px={48}
        style={playlistCoverStyle(playlist)}
        fallbackIcon="folder"
        iconSize={20}
        className={`w-12 h-12 flex-shrink-0 object-cover ${coverShape}`}
      />

      <div className="flex-1 min-w-0">
        <h4 className="text-sm font-medium text-text-primary truncate transition-colors group-hover:text-[var(--accent-primary)]">
          {title}
        </h4>
        <p className="text-xs text-text-tertiary truncate">
          {typeLabel}
          {playlist.user && ` · ${playlist.user.username}`}
          {playlist.track_count && ` · ${playlist.track_count} треков`}
        </p>
      </div>

      <button
        type="button"
        onClick={handleImport}
        disabled={isImported || importing}
        style={
          justImported
            ? { animation: 'checkPop 0.45s cubic-bezier(0.34, 1.4, 0.64, 1)' }
            : undefined
        }
        className={`p-1.5 rounded-md transition-all flex-shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-primary)_35%,transparent)] ${
          isImported
            ? 'text-emerald-400 bg-emerald-500/15 cursor-default'
            : importing
            ? 'text-text-secondary'
            : 'text-text-tertiary hover:text-[var(--accent-primary)] hover:bg-[var(--accent-muted)] opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100'
        }`}
        aria-label={
          isImported
            ? 'уже в библиотеке'
            : importing
            ? 'добавляем в библиотеку'
            : `добавить плейлист ${title} в библиотеку`
        }
      >
        {importing ? (
          <span className="block w-4 h-4 border-2 border-text-secondary border-t-transparent rounded-full animate-spin" />
        ) : (
          <Icon
            name={isImported ? 'check' : 'plus'}
            size={16}
            className={isImported ? 'stroke-2' : ''}
          />
        )}
      </button>

      <Icon
        name="chevron-right"
        size={16}
        className=" group-hover:text-text-secondary transition-all duration-200 group-hover:translate-x-0.5 flex-shrink-0"
      />
    </div>
  );
}
