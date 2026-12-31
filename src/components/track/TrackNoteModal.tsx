import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@components/ui/Icon';
import { toast } from '@components/ui/Toast';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';
import { api } from '@lib/api';
import type { Track } from '@store/types';

const NOTE_MAX = 2000;

// заметка к треку: открывается из меню трека, хранится локально в aether.db
export function TrackNoteModal() {
  const transparent = usePanelsTransparent();
  const [track, setTrack] = useState<Track | null>(null);
  const [note, setNote] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<Track>).detail;
      if (!detail?.id) return;
      setTrack(detail);
      setNote('');
      setError(null);
      setLoading(true);
      void api
        .trackNoteGet(detail.id)
        .then((result) => setNote(result?.note ?? ''))
        .catch((err) => setError(err instanceof Error ? err.message : 'не удалось загрузить заметку'))
        .finally(() => setLoading(false));
    };
    window.addEventListener('aether:track-note', onOpen);
    return () => window.removeEventListener('aether:track-note', onOpen);
  }, []);

  useEffect(() => {
    if (!track) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setTrack(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [track]);

  if (!track) return null;

  const save = async () => {
    if (note.length > NOTE_MAX) {
      setError(`не больше ${NOTE_MAX} символов`);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.trackNoteSet(track.id, note.trim() ? note : '');
      toast(note.trim() ? 'заметка сохранена' : 'заметка удалена', track.title);
      setTrack(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'не удалось сохранить заметку');
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 animate-modal-backdrop"
      onClick={() => setTrack(null)}
    >
      <div
        role="dialog"
        aria-label="заметка к треку"
        className={`flex w-[520px] max-w-[94%] flex-col rounded-xl border border-border-subtle shadow-2xl animate-modal-content ${
          transparent ? 'bg-bg-card/80 backdrop-blur-xl' : 'bg-bg-card'
        }`}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border-subtle p-4">
          <div className="min-w-0">
            <h3 className="text-base font-medium text-text-primary">заметка к треку</h3>
            <p className="mt-0.5 truncate text-xs text-text-tertiary">
              {track.title || 'без названия'}
              {track.user?.username ? ` — ${track.user.username}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setTrack(null)}
            aria-label="закрыть заметку"
            className="rounded-md p-1 text-text-tertiary transition-colors hover:bg-white/[0.08] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
          >
            <Icon name="x" size={16} />
          </button>
        </div>
        <div className="p-4">
          {loading ? (
            <div className="py-6 text-center text-xs text-text-tertiary">загружаю...</div>
          ) : (
            <textarea
              value={note}
              onChange={(event) => setNote(event.target.value)}
              maxLength={NOTE_MAX}
              rows={6}
              aria-label="текст заметки"
              placeholder="что запомнить об этом треке"
              className="w-full resize-none rounded-lg border border-border-subtle bg-white/[0.04] p-3 text-xs text-text-primary outline-none focus-visible:border-[color-mix(in_srgb,var(--accent-primary)_45%,transparent)]"
            />
          )}
          <div className="mt-1 flex items-center justify-between text-[11px] text-text-tertiary">
            <span>{note.length} / {NOTE_MAX}</span>
            {note && (
              <button
                type="button"
                onClick={() => setNote('')}
                className="text-text-tertiary transition-colors hover:text-text-primary"
              >
                очистить
              </button>
            )}
          </div>
          {error && <div role="alert" className="mt-2 text-[11px] text-red-300">{error}</div>}
        </div>
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border-subtle p-4">
          <button
            type="button"
            onClick={() => setTrack(null)}
            className="rounded-lg px-3 py-1.5 text-sm text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary"
          >
            отмена
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving || loading}
            className="rounded-lg bg-white/[0.08] px-3 py-1.5 text-sm text-text-primary transition-colors hover:bg-white/[0.14] disabled:opacity-40"
          >
            сохранить
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
