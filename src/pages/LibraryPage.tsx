import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useStore } from '@store/store';
import { buildSmartPlaylists, type SmartPlaylist } from '@lib/smartPlaylists';
import { CreatePlaylistModal } from '@components/library/CreatePlaylistModal';
import { ConfirmModal } from '@components/ui/ConfirmModal';
import type { Playlist } from '@store/types';
import { LibraryCollections } from '@/features/library/components/LibraryCollections';
import { ImportPlaylistModal } from '@/features/library/components/ImportPlaylistModal';
import { LibraryPlaylistDetail } from '@/features/library/components/LibraryPlaylistDetail';
import { useLibraryView } from '@/features/library/hooks/useLibraryView';
import { usePlaylistMenu } from '@/features/library/hooks/usePlaylistMenu';

export default function LibraryPage() {
  const navigate = useNavigate();

  const [deleteTarget, setDeleteTarget] = useState<Playlist | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [smartTarget, setSmartTarget] = useState<SmartPlaylist | null>(null);
  const profile = useStore((s) => s.profile);
  const [historyClosing, setHistoryClosing] = useState(false);
  const historyTimer = useRef<number | null>(null);

  const {
    favorites,
    history,
    playlists,
    maxNameLength,
    showCreateModal,
    openCreate,
    closeCreate,
    createPlaylist,
    deletePlaylist,
    clearHistory,
    playPlaylist,
  } = useLibraryView();

  const smartPlaylists = useMemo(
    () => buildSmartPlaylists({ favorites, history, playlists, profile }),
    [favorites, history, playlists, profile]
  );

  useEffect(() => {
    return () => {
      if (historyTimer.current !== null) window.clearTimeout(historyTimer.current);
    };
  }, []);

  const openHistory = () => {
    if (historyTimer.current !== null) window.clearTimeout(historyTimer.current);
    setHistoryClosing(false);
    setHistoryOpen(true);
  };

  const closeHistory = () => {
    if (historyClosing) return;
    setHistoryClosing(true);
    if (historyTimer.current !== null) window.clearTimeout(historyTimer.current);
    historyTimer.current = window.setTimeout(() => {
      setHistoryOpen(false);
      setHistoryClosing(false);
      historyTimer.current = null;
    }, 180);
  };

  const { openPlaylistMenu } = usePlaylistMenu(setDeleteTarget);

  return (
    <>
      <LibraryCollections
        playlists={playlists}
        favorites={favorites}
        historyCount={history.length}
        smartPlaylists={smartPlaylists}
        onOpenSmart={setSmartTarget}
        onCreate={openCreate}
        onOpenFavorites={() => navigate('/library/favorites')}
        onOpenHistory={openHistory}
        onImport={() => setImportOpen(true)}
        onOpenPlaylist={(playlist) => navigate(`/library/${playlist.id}`)}
        onContextMenuPlaylist={openPlaylistMenu}
      />

      {historyOpen && (
        <LibraryPlaylistDetail
          playlist={{ id: 'history', name: 'история', tracks: history }}
          typeLabel="история"
          icon="history"
          playlistId="history"
          coverFromTracks
          closing={historyClosing}
          onClose={closeHistory}
          onPlay={(playlist, shuffled) => {
            playPlaylist(playlist, shuffled);
            closeHistory();
          }}
          onClear={() => {
            clearHistory();
            closeHistory();
          }}
        />
      )}

      {smartTarget && (
        <LibraryPlaylistDetail
          playlist={{
            id: `smart-${smartTarget.id}`,
            name: smartTarget.title,
            tracks: smartTarget.tracks,
          }}
          typeLabel="умная подборка"
          icon="music"
          playlistId={`smart-${smartTarget.id}`}
          coverFromTracks
          onClose={() => setSmartTarget(null)}
          onPlay={(playlist, shuffled) => {
            playPlaylist(playlist, shuffled);
            setSmartTarget(null);
          }}
        />
      )}

      <ImportPlaylistModal isOpen={importOpen} onClose={() => setImportOpen(false)} />

      <CreatePlaylistModal
        isOpen={showCreateModal}
        maxLength={maxNameLength}
        onClose={closeCreate}
        onCreate={createPlaylist}
      />

      <ConfirmModal
        isOpen={deleteTarget !== null}
        title="удаление плейлиста"
        message={
          deleteTarget
            ? `удалить «${deleteTarget.name || deleteTarget.title || 'без названия'}» из библиотеки?`
            : ''
        }
        confirmText="удалить"
        onConfirm={() => {
          if (deleteTarget) deletePlaylist(deleteTarget.id);
          setDeleteTarget(null);
        }}
        onCancel={() => setDeleteTarget(null)}
      />
    </>
  );
}
