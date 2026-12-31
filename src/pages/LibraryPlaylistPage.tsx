import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Icon } from '@components/ui/Icon';
import { Artwork } from '@components/ui/Artwork';
import { ConfirmModal } from '@components/ui/ConfirmModal';
import { TrackList } from '@components/track/TrackList';
import { toast } from '@components/ui/Toast';
import { cachePlaylistTracks, type PlaylistCacheProgress } from '@lib/cachePlaylist';
import { formatDuration, formatTracks } from '@lib/format';
import { useCoverShapeClass } from '@lib/coverShape';
import { playlistCoverStyle } from '@lib/coverCrop';
import { useStore } from '@store/store';
import type { Playlist } from '@store/types';
import type { PlaylistSort } from '@store/slices/ui';
import { MAX_PLAYLIST_NAME_LENGTH } from '@/features/library/model';
import { PlaylistCoverModal } from '@/features/library/components/PlaylistCoverModal';
import { PlaylistDuplicatesModal } from '@/features/library/components/PlaylistDuplicatesModal';
import { usePlaylistMenu } from '@/features/library/hooks/usePlaylistMenu';
import { sortPlaylistTracks } from '@/features/library/playlistSort';
import { findPlaylistByRouteId, playlistArtwork, playlistSourceArtwork } from '@/features/library/selectors';

const SORTS: { id: PlaylistSort; label: string }[] = [
  { id: 'added', label: 'добавлено' },
  { id: 'title', label: 'название' },
  { id: 'artist', label: 'исполнитель' },
  { id: 'duration', label: 'длительность' },
  { id: 'duplicates', label: 'дубликаты' },
];

function shuffleTracks<T>(items: T[]): T[] {
  const next = [...items];
  for (let index = next.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [next[index], next[swap]] = [next[swap], next[index]];
  }
  return next;
}

export default function LibraryPlaylistPage() {
  const { playlistId } = useParams<{ playlistId: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const scrollRef = useRef<HTMLDivElement>(null);
  const coverShape = useCoverShapeClass();

  const isFavorites = playlistId === 'favorites';
  const hydrated = useStore((s) => s.libraryHydrated);
  const playlists = useStore((s) => s.library.playlists);
  const favorites = useStore((s) => s.library.favorites);
  const playlistSorts = useStore((s) => s.playlistSorts);
  const setPlaylistSort = useStore((s) => s.setPlaylistSort);
  const updatePlaylist = useStore((s) => s.updatePlaylist);
  const setPlaylistCover = useStore((s) => s.setPlaylistCover);
  const deletePlaylist = useStore((s) => s.deletePlaylist);
  const removeTracksFromPlaylist = useStore((s) => s.removeTracksFromPlaylist);
  const moveTracksToPlaylist = useStore((s) => s.moveTracksToPlaylist);
  const addTracksToPlaylist = useStore((s) => s.addTracksToPlaylist);
  const addToQueue = useStore((s) => s.addToQueue);
  const addTracksToFavorites = useStore((s) => s.addTracksToFavorites);
  const removeFromFavorites = useStore((s) => s.removeFromFavorites);
  const playTrack = useStore((s) => s.playTrack);
  const quality = useStore((s) => s.offline.quality);

  const playlist = useMemo<Playlist | null>(() => {
    if (isFavorites) {
      return { id: 'favorites', name: 'любимое', tracks: favorites };
    }
    return playlistId ? findPlaylistByRouteId(playlists, playlistId) : null;
  }, [favorites, isFavorites, playlists, playlistId]);

  const [query, setQuery] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [anchorId, setAnchorId] = useState<number | null>(null);
  const [bulkTarget, setBulkTarget] = useState('');
  const [bulkCacheProgress, setBulkCacheProgress] = useState<PlaylistCacheProgress | null>(null);
  const bulkCacheCancelRef = useRef(false);
  const [isRenaming, setIsRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [coverOpen, setCoverOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [duplicatesOpen, setDuplicatesOpen] = useState(false);
  const [cacheProgress, setCacheProgress] = useState<PlaylistCacheProgress | null>(null);
  const cacheCancelRef = useRef(false);
  const { openPlaylistMenu } = usePlaylistMenu(() => setConfirmDelete(true));

  useEffect(() => {
    if (hydrated && !playlist) navigate('/library', { replace: true });
  }, [hydrated, navigate, playlist]);

  useEffect(() => {
    cacheCancelRef.current = true;
    bulkCacheCancelRef.current = true;
    setEditMode(false);
    setSelectedIds(new Set());
    setAnchorId(null);
    setQuery('');
    setFiltersOpen(false);
    setBulkTarget('');
    setBulkCacheProgress(null);
    setIsRenaming(false);
    setCoverOpen(false);
    setDuplicatesOpen(false);
    setCacheProgress(null);
  }, [playlistId]);

  useEffect(() => {
    return () => {
      cacheCancelRef.current = true;
      bulkCacheCancelRef.current = true;
    };
  }, []);

  const editFromUrl = searchParams.get('edit') === '1';
  useEffect(() => {
    if (editFromUrl) setEditMode(true);
  }, [editFromUrl]);

  const tracks = playlist?.tracks ?? [];
  const sort = playlist ? playlistSorts[String(playlist.id)] ?? 'added' : 'added';

  const visibleTracks = useMemo(() => {
    const value = query.trim().toLowerCase();
    const filtered = value
      ? tracks.filter(
          (track) =>
            (track.title || '').toLowerCase().includes(value) ||
            (track.user?.username || '').toLowerCase().includes(value)
        )
      : tracks;
    return sortPlaylistTracks(filtered, sort);
  }, [tracks, query, sort]);

  const selectedTracks = useMemo(
    () => tracks.filter((track) => selectedIds.has(track.id)),
    [tracks, selectedIds]
  );
  const allSelected =
    visibleTracks.length > 0 && visibleTracks.every((track) => selectedIds.has(track.id));

  // в режиме выделения: Esc снимает выделение, ctrl+a выбирает все видимые треки
  useEffect(() => {
    if (!editMode) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (isRenaming || coverOpen || confirmDelete) return;
        setSelectedIds(new Set());
        setAnchorId(null);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'a') {
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)
        ) {
          return;
        }
        event.preventDefault();
        if (allSelected) {
          setSelectedIds(new Set());
          setAnchorId(null);
        } else {
          setSelectedIds(new Set(visibleTracks.map((track) => track.id)));
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editMode, isRenaming, coverOpen, confirmDelete, allSelected, visibleTracks]);

  if (!hydrated) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-text-secondary border-t-transparent" />
      </div>
    );
  }

  if (!playlist) return null;

  const cover = playlistArtwork(playlist);
  // если свой файл обложки пропал с диска, показываем исходную картинку источника
  const fallbackCover = playlistSourceArtwork(playlist);
  const title = playlist.name || playlist.title || 'без названия';
  const totalMs = tracks.reduce((sum, track) => sum + (track.duration || 0), 0);
  const duration = totalMs > 0 ? formatDuration(totalMs) : '';
  const cacheRunning = cacheProgress !== null;
  const otherPlaylists = isFavorites
    ? playlists
    : playlists.filter((item) => item.id !== playlist.id);

  const toggleSelect = (
    trackId: number,
    index: number,
    modifiers: { range: boolean; additive: boolean }
  ) => {
    if (modifiers.range && anchorId !== null) {
      const anchorIndex = visibleTracks.findIndex((track) => track.id === anchorId);
      if (anchorIndex >= 0) {
        const from = Math.min(anchorIndex, index);
        const to = Math.max(anchorIndex, index);
        setSelectedIds((current) => {
          const next = new Set(current);
          for (const track of visibleTracks.slice(from, to + 1)) next.add(track.id);
          return next;
        });
        return;
      }
    }

    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(trackId)) next.delete(trackId);
      else next.add(trackId);
      return next;
    });
    setAnchorId(trackId);
  };

  const toggleAll = () => {
    if (allSelected) {
      setSelectedIds(new Set());
      setAnchorId(null);
      return;
    }
    setSelectedIds(new Set(visibleTracks.map((track) => track.id)));
    setAnchorId(null);
  };

  const enqueueSelected = () => {
    if (!selectedTracks.length) return;
    for (const track of selectedTracks) addToQueue(track);
    toast('в очереди', `${selectedTracks.length} трек(ов)`);
  };

  const addSelectedToPlaylist = () => {
    if (!bulkTarget || !selectedTracks.length) return;
    const added = addTracksToPlaylist(bulkTarget, selectedTracks);
    const target = playlists.find((item) => String(item.id) === bulkTarget);
    const label = target?.name || target?.title || 'плейлист';
    if (added > 0) toast('добавлено в плейлист', `${label}, ${added} трек(ов)`);
    else toast('в плейлисте уже есть', label);
  };

  const bulkCaching = bulkCacheProgress !== null;

  const cacheSelected = () => {
    if (bulkCaching) {
      bulkCacheCancelRef.current = true;
      return;
    }
    if (!selectedTracks.length) return;
    bulkCacheCancelRef.current = false;
    setBulkCacheProgress({ done: 0, total: selectedTracks.length, failed: 0 });
    void cachePlaylistTracks(selectedTracks, {
      quality,
      onProgress: setBulkCacheProgress,
      shouldCancel: () => bulkCacheCancelRef.current,
    })
      .then((result) => {
        if (result.cancelled) toast('офлайн отменён', `${result.done}/${result.total}`);
        else toast('сохранено офлайн', `${result.total - result.failed} из ${result.total}`);
      })
      .finally(() => setBulkCacheProgress(null));
  };

  const play = (shuffled = false) => {
    const queue = shuffled ? shuffleTracks(visibleTracks) : visibleTracks;
    if (!queue.length) return;
    void playTrack(queue[0], queue, 0, title);
  };

  const enqueue = () => {
    if (!visibleTracks.length) return;
    for (const track of visibleTracks) addToQueue(track);
    toast('в очереди', `${visibleTracks.length} трек(ов)`);
  };

  const cache = () => {
    if (cacheRunning) {
      cacheCancelRef.current = true;
      return;
    }
    if (!tracks.length) return;
    cacheCancelRef.current = false;
    setCacheProgress({ done: 0, total: tracks.length, failed: 0 });
    void cachePlaylistTracks(tracks, {
      quality,
      onProgress: setCacheProgress,
      shouldCancel: () => cacheCancelRef.current,
    }).finally(() => setCacheProgress(null));
  };

  const removeSelected = () => {
    if (!selectedIds.size) return;
    if (isFavorites) {
      for (const trackId of selectedIds) removeFromFavorites(trackId);
    } else {
      removeTracksFromPlaylist(playlist.id, [...selectedIds]);
    }
    setSelectedIds(new Set());
    setAnchorId(null);
  };

  const favoriteSelected = () => {
    if (!selectedTracks.length) return;
    addTracksToFavorites(selectedTracks);
    setSelectedIds(new Set());
    setAnchorId(null);
  };

  const moveSelected = () => {
    if (!bulkTarget || !selectedIds.size || isFavorites) return;
    moveTracksToPlaylist(playlist.id, bulkTarget, [...selectedIds]);
    setSelectedIds(new Set());
    setAnchorId(null);
    setBulkTarget('');
  };

  const saveName = () => {
    const value = nameDraft.trim();
    if (!value || value.length > MAX_PLAYLIST_NAME_LENGTH) return;
    updatePlaylist(playlist.id, value);
    setIsRenaming(false);
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col animate-content-fade-in">
      <header data-tauri-drag-region className="flex-shrink-0 px-1 pb-1">
        <div data-tauri-drag-region className="flex items-end gap-5">
          <div data-tauri-drag-region className="group relative flex-shrink-0">
            <div className="glow-blob absolute inset-0 rounded-2xl bg-[var(--accent-muted)] opacity-60 blur-2xl transition-opacity duration-500 group-hover:opacity-100" />
            <div className={`relative flex h-40 w-40 items-center justify-center overflow-hidden bg-white/[0.04] shadow-[0_20px_60px_-12px_rgba(0,0,0,0.55)] ring-1 ring-white/[0.08] transition-transform duration-500 ease-out group-hover:scale-[1.02] ${coverShape}`}>
              <Artwork
                src={cover}
                fallbackSrc={fallbackCover}
                px={160}
                style={playlistCoverStyle(playlist)}
                fallbackIcon={isFavorites ? 'heart' : 'folder'}
                fallbackIconClassName={
                  isFavorites ? 'text-[var(--accent-primary)]' : 'text-text-tertiary'
                }
                iconSize={40}
                className="h-full w-full object-cover transition-transform duration-700 ease-out group-hover:scale-105"
              />
              <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/30 via-transparent to-transparent opacity-0 transition-opacity duration-300 group-hover:opacity-100" />
            </div>
            {!isFavorites && (
              <button
                type="button"
                onClick={() => setCoverOpen(true)}
                className="absolute bottom-2.5 right-2.5 flex h-8 w-8 items-center justify-center rounded-full bg-black/60 text-white opacity-0 shadow-lg backdrop-blur-md transition-all duration-300 hover:bg-black/80 group-hover:opacity-100 focus-visible:opacity-100"
                aria-label="изменить обложку"
              >
                <Icon name="pencil" size={13} />
              </button>
            )}
          </div>

          <div data-tauri-drag-region className="min-w-0 flex-1 pb-1">
            <div data-tauri-drag-region className="flex min-w-0 items-center gap-2">
              {isRenaming ? (
                <input
                  value={nameDraft}
                  onChange={(event) => setNameDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') saveName();
                    if (event.key === 'Escape') setIsRenaming(false);
                  }}
                  autoFocus
                  maxLength={MAX_PLAYLIST_NAME_LENGTH}
                  className="min-w-0 flex-1 rounded-lg border border-border-visible bg-white/[0.04] px-2 py-1 text-3xl font-bold tracking-tight text-text-primary outline-none animate-content-fade-in"
                />
              ) : (
                <h1
                  data-tauri-drag-region
                  className="min-w-0 truncate text-3xl font-bold tracking-tight text-text-primary"
                >
                  {title}
                </h1>
              )}
              {!isFavorites && (
                <button
                  type="button"
                  onClick={() => {
                    setNameDraft(title);
                    setIsRenaming((value) => !value);
                  }}
                  className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md text-text-tertiary transition-all duration-200 hover:bg-white/[0.06] hover:text-text-primary active:scale-90"
                  aria-label="переименовать плейлист"
                >
                  <Icon name="pencil" size={13} />
                </button>
              )}
            </div>
            <p className="mt-1.5 flex items-center gap-1.5 text-xs text-text-tertiary">
              <span className="font-medium text-text-secondary">
                {isFavorites ? 'избранное' : playlist.user?.username || 'user'}
              </span>
              <span className="opacity-40">·</span>
              <span>{formatTracks(tracks.length)}</span>
              {duration && (
                <>
                  <span className="opacity-40">·</span>
                  <span>{duration}</span>
                </>
              )}
            </p>
          </div>
        </div>

        {!editMode && (
          <div className="mt-4 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => play(false)}
              disabled={!visibleTracks.length}
              className="group/play flex h-9 items-center gap-2 rounded-xl bg-[var(--accent-primary)] px-5 text-xs font-medium text-[var(--bg-primary)] transition-all duration-200 hover:opacity-90 active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Icon
                name="play"
                size={13}
                className="transition-transform duration-200 group-hover/play:scale-110"
              />
              слушать
            </button>
            <button
              type="button"
              onClick={() => play(true)}
              disabled={!visibleTracks.length}
              className="flex h-9 w-9 items-center justify-center rounded-xl text-text-secondary transition-colors duration-200 hover:bg-white/[0.06] hover:text-text-primary active:scale-90 disabled:cursor-not-allowed disabled:opacity-35"
              aria-label="перемешать"
            >
              <Icon name="shuffle" size={15} />
            </button>
            <button
              type="button"
              onClick={enqueue}
              disabled={!visibleTracks.length}
              className="flex h-9 items-center gap-2 rounded-xl px-3 text-xs font-medium text-text-secondary transition-colors duration-200 hover:bg-white/[0.06] hover:text-text-primary active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-35"
            >
              <Icon name="list" size={15} />
              в очередь
            </button>
            <button
              type="button"
              onClick={cache}
              disabled={!tracks.length}
              aria-label={cacheRunning ? 'отменить кэширование' : 'кэшировать плейлист'}
              className={`flex h-9 w-9 items-center justify-center rounded-xl transition-colors duration-200 active:scale-90 disabled:cursor-not-allowed disabled:opacity-35 ${
                cacheRunning
                  ? 'bg-[var(--accent-muted)] text-[var(--accent-primary)]'
                  : 'text-text-secondary hover:bg-white/[0.06] hover:text-text-primary'
              }`}
            >
              <Icon
                name={cacheRunning ? 'loader-circle' : 'download-cloud'}
                size={15}
                className={cacheRunning ? 'animate-spin' : ''}
              />
            </button>
            {cacheRunning && cacheProgress && (
              <span className="animate-content-fade-in text-[10px] tabular-nums text-text-tertiary">
                {cacheProgress.done}/{cacheProgress.total}
                {cacheProgress.failed > 0 ? ` · ${cacheProgress.failed} не вышло` : ''}
              </span>
            )}

            <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
              {!isFavorites && playlist.pinned && (
                <span className="animate-content-fade-in rounded-lg bg-[var(--accent-muted)] px-2 py-1 text-[10px] font-medium text-[var(--accent-primary)]">
                  закреплен
                </span>
              )}
              <button
                type="button"
                onClick={() => navigate('/library')}
                className="flex h-9 w-9 items-center justify-center rounded-xl text-text-tertiary transition-colors duration-200 hover:bg-white/[0.06] hover:text-text-primary active:scale-90"
                aria-label="назад в библиотеку"
              >
                <Icon name="arrow-left" size={16} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditMode(true);
                  setSelectedIds(new Set());
                  setAnchorId(null);
                }}
                aria-label="редактировать плейлист"
                className="flex h-9 w-9 items-center justify-center rounded-xl text-text-secondary transition-colors duration-200 hover:bg-white/[0.06] hover:text-text-primary active:scale-90"
              >
                <Icon name="pencil" size={15} />
              </button>
              <button
                type="button"
                onClick={() => setFiltersOpen((value) => !value)}
                aria-pressed={filtersOpen}
                aria-label="фильтры"
                className={`flex h-9 w-9 items-center justify-center rounded-xl transition-all duration-200 active:scale-90 ${
                  filtersOpen || sort !== 'added'
                    ? 'bg-[var(--accent-muted)] text-[var(--accent-primary)]'
                    : 'text-text-secondary hover:bg-white/[0.06] hover:text-text-primary'
                }`}
              >
                <Icon name="sliders-horizontal" size={15} />
              </button>
              {!isFavorites && (
                <button
                  type="button"
                  onClick={() => setDuplicatesOpen(true)}
                  disabled={tracks.length < 2}
                  aria-label="найти дубликаты"
                  className="flex h-9 w-9 items-center justify-center rounded-xl text-text-secondary transition-colors duration-200 hover:bg-white/[0.06] hover:text-text-primary active:scale-90 disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <Icon name="copy" size={15} />
                </button>
              )}
              <label className="flex h-9 min-w-0 items-center gap-2 rounded-xl bg-white/[0.05] px-3 text-text-tertiary transition-colors duration-200 focus-within:bg-white/[0.08] focus-within:text-text-secondary">
                <Icon name="search" size={14} />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="найти"
                  aria-label="поиск по трекам плейлиста"
                  className="w-24 bg-transparent text-xs text-text-primary outline-none placeholder:text-text-tertiary sm:w-32"
                />
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  aria-label="очистить поиск"
                  className={`rounded p-0.5 text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary ${
                    query ? 'animate-content-fade-in' : 'invisible'
                  }`}
                >
                  <Icon name="x" size={11} />
                </button>
              </label>
              {!isFavorites && (
                <button
                  type="button"
                  onClick={(event) => openPlaylistMenu(event, playlist)}
                  className="flex h-9 w-9 items-center justify-center rounded-xl text-text-tertiary transition-colors duration-200 hover:bg-white/[0.06] hover:text-text-primary active:scale-90"
                  aria-label="меню плейлиста"
                  aria-haspopup="menu"
                >
                  <Icon name="ellipsis-vertical" size={16} />
                </button>
              )}
            </div>
          </div>
        )}

        {editMode && (
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-0.5 rounded-xl bg-white/[0.05] p-1">
              <span className="px-2 text-[11px] font-medium text-text-secondary">
                выберите треки
              </span>
              <button
                type="button"
                onClick={toggleAll}
                className="rounded-lg px-2 py-1.5 text-[11px] text-text-secondary transition-colors hover:bg-white/[0.06] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
              >
                {allSelected ? 'снять все' : 'выбрать все'}
              </button>
              <button
                type="button"
                onClick={() => setFiltersOpen((value) => !value)}
                aria-pressed={filtersOpen}
                aria-label="фильтры"
                className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors active:scale-90 ${
                  filtersOpen || sort !== 'added'
                    ? 'bg-[var(--accent-muted)] text-[var(--accent-primary)]'
                    : 'text-text-tertiary hover:bg-white/[0.06] hover:text-text-primary'
                }`}
              >
                <Icon name="sliders-horizontal" size={13} />
              </button>
              <button
                type="button"
                onClick={enqueueSelected}
                disabled={!selectedIds.size}
                aria-label="в очередь"
                className="flex h-7 w-7 items-center justify-center rounded-lg text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary active:scale-90 disabled:opacity-35"
              >
                <Icon name="list" size={13} />
              </button>
              {!isFavorites && (
                <button
                  type="button"
                  onClick={favoriteSelected}
                  disabled={!selectedIds.size}
                  aria-label="в избранное"
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary active:scale-90 disabled:opacity-35"
                >
                  <Icon name="heart" size={13} />
                </button>
              )}
              <button
                type="button"
                onClick={cacheSelected}
                disabled={!selectedIds.size && !bulkCaching}
                aria-label={bulkCaching ? 'отменить сохранение офлайн' : 'сохранить выбранные треки офлайн'}
                className={`flex h-7 items-center gap-1 rounded-lg px-1.5 text-[11px] tabular-nums transition-colors active:scale-95 disabled:opacity-35 ${
                  bulkCaching
                    ? 'bg-white/[0.08] text-text-primary'
                    : 'text-text-tertiary hover:bg-white/[0.06] hover:text-text-primary'
                }`}
              >
                <Icon
                  name={bulkCaching ? 'loader-circle' : 'download-cloud'}
                  size={13}
                  className={bulkCaching ? 'animate-spin' : ''}
                />
                {bulkCaching && bulkCacheProgress && (
                  <span>
                    {bulkCacheProgress.done}/{bulkCacheProgress.total}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={removeSelected}
                disabled={!selectedIds.size}
                aria-label={isFavorites ? 'убрать из избранного' : 'удалить'}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-red-400 transition-colors hover:bg-red-500/10 active:scale-90 disabled:opacity-35"
              >
                <Icon name="trash-2" size={13} />
              </button>
            </div>

            {otherPlaylists.length > 0 && (
              <div className="flex min-w-0 items-center gap-1.5">
                <select
                  value={bulkTarget}
                  onChange={(event) => setBulkTarget(event.target.value)}
                  aria-label="плейлист для добавления или переноса"
                  className="h-9 max-w-[160px] rounded-xl border border-border-subtle bg-bg-secondary px-2.5 text-[11px] text-text-secondary outline-none transition-colors focus:border-border-visible"
                >
                  <option value="">в плейлист...</option>
                  {otherPlaylists.map((item) => (
                    <option key={item.id} value={String(item.id)}>
                      {item.name || item.title || 'без названия'}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={addSelectedToPlaylist}
                  disabled={!selectedIds.size || !bulkTarget}
                  className="h-9 rounded-xl px-2.5 text-[11px] text-text-secondary transition-colors hover:bg-white/[0.06] hover:text-text-primary active:scale-95 disabled:opacity-35"
                >
                  добавить
                </button>
                {!isFavorites && (
                  <button
                    type="button"
                    onClick={moveSelected}
                    disabled={!selectedIds.size || !bulkTarget}
                    className="h-9 rounded-xl px-2.5 text-[11px] text-text-secondary transition-colors hover:bg-white/[0.06] hover:text-text-primary active:scale-95 disabled:opacity-35"
                  >
                    перенести
                  </button>
                )}
              </div>
            )}

            <div className="ml-auto flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setEditMode(false);
                  setSelectedIds(new Set());
                  setAnchorId(null);
                }}
                aria-label="выйти из редактирования"
                className="flex h-8 w-8 items-center justify-center rounded-full text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary active:scale-90"
              >
                <Icon name="x" size={15} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditMode(false);
                  setSelectedIds(new Set());
                  setAnchorId(null);
                }}
                aria-label="готово"
                className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--accent-primary)] text-[var(--bg-primary)] transition-opacity hover:opacity-90 active:scale-90"
              >
                <Icon name="check" size={15} />
              </button>
            </div>
          </div>
        )}

        <div
          className={`grid transition-all duration-300 ease-out ${
            filtersOpen ? 'mt-2 grid-rows-[1fr] opacity-100' : 'mt-0 grid-rows-[0fr] opacity-0'
          }`}
        >
          <div className="overflow-hidden">
            <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border-subtle bg-white/[0.02] p-1.5">
              <span className="px-1.5 text-[10px] uppercase tracking-wider text-text-tertiary">
                сортировка
              </span>
              {SORTS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setPlaylistSort(String(playlist.id), item.id)}
                  aria-pressed={sort === item.id}
                  className={`rounded-lg px-2.5 py-1.5 text-[11px] transition-all duration-200 active:scale-95 ${
                    sort === item.id
                      ? 'bg-[var(--accent-muted)] font-medium text-[var(--accent-primary)]'
                      : 'text-text-tertiary hover:bg-white/[0.05] hover:text-text-primary'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </header>

      <div
        ref={scrollRef}
        data-scroll-fade
        className="min-h-0 flex-1 overflow-y-auto p-1 scrollbar-hidden overscroll-contain"
      >
        <TrackList
          tracks={visibleTracks}
          virtualize
          scrollRef={scrollRef}
          showQueueButton
          playlistId={playlist.id}
          selectable={editMode}
          selectedIds={selectedIds}
          onToggleSelect={toggleSelect}
        />
      </div>

      {duplicatesOpen && !isFavorites && (
        <PlaylistDuplicatesModal playlist={playlist} onClose={() => setDuplicatesOpen(false)} />
      )}

      {!isFavorites && (
        <PlaylistCoverModal
          isOpen={coverOpen}
          coverKey={String(playlist.id)}
          currentUrl={playlist.customArtworkUrl || playlist.artwork_url}
          currentCrop={playlist.customArtworkUrl ? playlist.coverCrop : undefined}
          onClose={() => setCoverOpen(false)}
          onSave={(url, crop) => setPlaylistCover(playlist.id, url, crop)}
        />
      )}

      {!isFavorites && (
        <ConfirmModal
          isOpen={confirmDelete}
          title="удаление плейлиста"
          message={`удалить «${title}» из библиотеки?`}
          confirmText="удалить"
          onConfirm={() => {
            deletePlaylist(playlist.id);
            setConfirmDelete(false);
            navigate('/library');
          }}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </div>
  );
}
