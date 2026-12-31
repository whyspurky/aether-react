// временно не используется в ui: панель комментариев трека убрана со страницы плеера, логика и обёртки сохранены
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@components/ui/Icon';
import { UserAvatar } from '@components/ui/UserAvatar';
import { api } from '@lib/api';
import { formatDate, formatMs } from '@lib/format';
import type { ScComment } from '@store/types';

const PAGE_SIZE = 20;

// комментарии трека: грузим только по открытию панели и только для soundcloud
export function TrackComments({ trackId }: { trackId: number }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<ScComment[]>([]);
  const [nextOffset, setNextOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  // сменился трек: старые комментарии не должны мелькать у нового
  useEffect(() => {
    setOpen(false);
    setItems([]);
    setNextOffset(0);
    setHasMore(false);
    setLoaded(false);
    setLoading(false);
    setError(false);
  }, [trackId]);

  const load = useCallback(
    async (offset: number) => {
      setLoading(true);
      setError(false);
      try {
        const page = await api.getTrackComments(trackId, PAGE_SIZE, offset);
        setItems((prev) => {
          const seen = new Set(prev.map((item) => item.id));
          return [...prev, ...page.items.filter((item) => !seen.has(item.id))];
        });
        setNextOffset(offset + (page.count ?? page.items.length));
        setHasMore(page.hasMore && page.items.length > 0);
        setLoaded(true);
      } catch {
        setError(true);
      } finally {
        setLoading(false);
      }
    },
    [trackId]
  );

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !loaded && !loading) void load(0);
  };

  return (
    <section className="mt-3 shrink-0 rounded-2xl bg-white/[0.045] px-3 py-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          className="flex items-center gap-1.5 rounded-full px-2 py-1 text-xs text-text-tertiary transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
        >
          <Icon name="square-text" size={14} />
          комментарии{loaded ? ` · ${items.length}` : ''}
        </button>
      </div>

      {open && (
        <div className="mt-1 max-h-[220px] overflow-y-auto pr-1">
          {items.length > 0 && (
            <ul className="flex flex-col gap-3 py-1">
              {items.map((comment) => (
                <li key={comment.id} className="flex gap-2.5">
                  <UserAvatar
                    url={comment.user?.avatar_url}
                    size={28}
                    className="flex-shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-xs text-text-tertiary">
                      {comment.user?.id ? (
                        <button
                          type="button"
                          onClick={() => navigate(`/artist/${comment.user!.id}`)}
                          aria-label={`открыть артиста ${comment.user.username}`}
                          className="truncate font-medium text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                        >
                          {comment.user.username}
                        </button>
                      ) : (
                        <span className="truncate">неизвестный</span>
                      )}
                      {comment.created_at && (
                        <span className="flex-shrink-0">{formatDate(comment.created_at)}</span>
                      )}
                      {typeof comment.timestamp === 'number' && comment.timestamp > 0 && (
                        <span className="flex-shrink-0 tabular-nums">
                          {formatMs(comment.timestamp)}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 whitespace-pre-line break-words text-sm leading-snug text-text-secondary">
                      {comment.body}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {loading && (
            <div className="flex justify-center py-3">
              <div
                role="status"
                aria-label="загрузка комментариев"
                className="h-5 w-5 animate-spin rounded-full border-2 border-text-secondary border-t-transparent"
              />
            </div>
          )}

          {!loading && error && (
            <div className="flex items-center gap-2 py-2 text-xs text-text-tertiary">
              <span>не удалось загрузить комментарии</span>
              <button
                type="button"
                onClick={() => void load(nextOffset)}
                className="font-medium text-text-secondary underline underline-offset-2 transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
              >
                повторить
              </button>
            </div>
          )}

          {!loading && !error && loaded && items.length === 0 && (
            <p className="py-2 text-xs text-text-tertiary">комментариев пока нет</p>
          )}

          {!loading && !error && hasMore && (
            <div className="flex justify-center py-2">
              <button
                type="button"
                onClick={() => void load(nextOffset)}
                className="text-xs text-text-tertiary transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
              >
                загрузить ещё
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
