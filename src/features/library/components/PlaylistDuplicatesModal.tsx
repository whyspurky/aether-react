import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Artwork } from '@components/ui/Artwork';
import { Icon } from '@components/ui/Icon';
import { toast } from '@components/ui/Toast';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';
import { findDuplicateGroups, toDedupCandidate } from '@lib/dedup';
import { formatDuration } from '@lib/format';
import { useStore } from '@store/store';
import type { Playlist } from '@store/types';

interface Props {
  playlist: Playlist;
  onClose: () => void;
}

// удаление дубликатов только из открытого локального плейлиста, каждая группа подтверждается вручную
export function PlaylistDuplicatesModal({ playlist, onClose }: Props) {
  const transparent = usePanelsTransparent();
  const removeTracksFromPlaylist = useStore((s) => s.removeTracksFromPlaylist);
  const tracks = useMemo(() => playlist.tracks ?? [], [playlist.tracks]);
  const groups = useMemo(
    () => findDuplicateGroups(tracks.map(toDedupCandidate)),
    [tracks]
  );
  const [choices, setChoices] = useState<string[]>(() => groups.map((group) => group.keepId));

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const trackById = useMemo(() => {
    const map = new Map<string, (typeof tracks)[number]>();
    for (const track of tracks) map.set(String(track.id), track);
    return map;
  }, [tracks]);

  const removeIds = useMemo(() => {
    const ids: number[] = [];
    groups.forEach((group, index) => {
      const keep = choices[index];
      if (!keep) return;
      for (const id of group.ids) {
        if (id === keep) continue;
        const value = Number(id);
        if (Number.isFinite(value)) ids.push(value);
      }
    });
    return [...new Set(ids)];
  }, [choices, groups]);

  const confirm = () => {
    if (!removeIds.length) return;
    removeTracksFromPlaylist(playlist.id, removeIds);
    toast('дубликаты удалены', `${removeIds.length} трек(ов)`);
    onClose();
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 animate-modal-backdrop"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label="дубликаты в плейлисте"
        className={`flex max-h-[85vh] w-[640px] max-w-[94%] flex-col rounded-xl border border-border-subtle shadow-2xl animate-modal-content ${
          transparent ? 'bg-bg-card/80 backdrop-blur-xl' : 'bg-bg-card'
        }`}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border-subtle p-4">
          <div className="min-w-0">
            <h3 className="text-base font-medium text-text-primary">дубликаты в плейлисте</h3>
            <p className="mt-0.5 truncate text-xs text-text-tertiary">
              {groups.length > 0
                ? `найдено групп: ${groups.length}; в каждой группе оставь один трек или не трогай её`
                : 'похожих записей не найдено'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="закрыть поиск дубликатов"
            className="rounded-md p-1 text-text-tertiary transition-colors hover:bg-white/[0.08] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
          >
            <Icon name="x" size={16} />
          </button>
        </div>

        <div className="scrollbar-hidden min-h-0 flex-1 overflow-y-auto p-4">
          {groups.length === 0 ? (
            <p className="text-xs text-text-tertiary">
              совпадений по названию, артисту и длительности нет
            </p>
          ) : (
            <div className="space-y-3">
              {groups.map((group, groupIndex) => {
                const choice = choices[groupIndex] ?? '';
                return (
                  <div
                    key={group.keepId}
                    className="rounded-lg border border-border-subtle"
                  >
                    <div className="flex items-center justify-between border-b border-white/[0.05] px-3 py-2 text-[10px] uppercase tracking-wider text-text-tertiary">
                      <span>группа {groupIndex + 1}</span>
                      <label className="flex cursor-pointer items-center gap-1.5 normal-case tracking-normal text-text-secondary">
                        <input
                          type="radio"
                          name={`dedup-group-${groupIndex}`}
                          checked={choice === ''}
                          onChange={() =>
                            setChoices((current) =>
                              current.map((value, index) =>
                                index === groupIndex ? '' : value
                              )
                            )
                          }
                          className="accent-[var(--accent-primary)]"
                        />
                        не трогать
                      </label>
                    </div>
                    {group.ids.map((id) => {
                      const track = trackById.get(id);
                      if (!track) return null;
                      return (
                        <label
                          key={id}
                          className="flex cursor-pointer items-center gap-3 border-b border-white/[0.05] px-3 py-2 text-xs last:border-b-0 hover:bg-white/[0.03]"
                        >
                          <input
                            type="radio"
                            name={`dedup-group-${groupIndex}`}
                            checked={choice === id}
                            onChange={() =>
                              setChoices((current) =>
                                current.map((value, index) =>
                                  index === groupIndex ? id : value
                                )
                              )
                            }
                            aria-label={`оставить ${track.title || 'без названия'}`}
                            className="shrink-0 accent-[var(--accent-primary)]"
                          />
                          <Artwork
                            src={track.artwork_url}
                            px={40}
                            fallbackIcon="music"
                            iconSize={14}
                            className="h-9 w-9 shrink-0 rounded-md object-cover"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-text-primary">
                              {track.title || 'без названия'}
                            </span>
                            <span className="block truncate text-text-tertiary">
                              {track.user?.username || 'неизвестный артист'}
                              {track.duration ? ` · ${formatDuration(track.duration)}` : ''}
                            </span>
                          </span>
                          {choice === id && (
                            <span className="shrink-0 text-[10px] text-[var(--accent-primary)]">
                              оставить
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border-subtle p-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-3 py-1.5 text-sm text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
          >
            {groups.length > 0 ? 'отмена' : 'закрыть'}
          </button>
          {groups.length > 0 && (
            <button
              type="button"
              onClick={confirm}
              disabled={removeIds.length === 0}
              className="rounded-lg bg-white/[0.08] px-3 py-1.5 text-sm text-text-primary transition-colors hover:bg-white/[0.14] disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            >
              удалить дубликаты ({removeIds.length})
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
