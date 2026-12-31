import { Artwork } from '@components/ui/Artwork';
import { Icon } from '@components/ui/Icon';
import { formatTracks } from '@lib/format';
import type { SelectionItem, SelectionShelf } from '@store/types';

interface Props {
  shelves: SelectionShelf[];
  loading: boolean;
  error: string | null;
  onOpen: (item: SelectionItem) => void;
  onRetry: () => void;
}

// отдельные полки подборок soundcloud: системные списки и плейлисты рядом,
// волну и миксы этот блок не заменяет
export function SelectionRail({ shelves, loading, error, onOpen, onRetry }: Props) {
  if (!loading && !error && shelves.length === 0) return null;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {error && (
        <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-tertiary">
          <span>не удалось загрузить подборки soundcloud</span>
          <button
            type="button"
            onClick={onRetry}
            disabled={loading}
            className="font-medium text-text-secondary underline underline-offset-2 transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:opacity-40"
          >
            повторить
          </button>
        </div>
      )}

      {loading && shelves.length === 0 ? (
        <section aria-hidden className="min-w-0">
          <div className="h-5 w-40 rounded bg-white/[0.05]" />
          <div className="mt-4 grid grid-cols-5 gap-3 sm:gap-4 lg:gap-5">
            {[...Array(5)].map((_, card) => (
              <div key={card} className="min-w-0">
                <div className="aspect-square rounded-xl bg-white/[0.04]" />
                <div className="mt-2.5 h-4 w-3/4 rounded bg-white/[0.05]" />
                <div className="mt-2 h-3 w-1/2 rounded bg-white/[0.035]" />
              </div>
            ))}
          </div>
        </section>
      ) : (
        shelves.map((shelf) => (
          <section key={shelf.urn} aria-label={shelf.title} className="min-w-0">
            <h2 className="text-lg font-medium text-text-primary">{shelf.title}</h2>
            {shelf.description && (
              <p className="mt-0.5 text-xs text-text-tertiary">{shelf.description}</p>
            )}
            <div className="mt-4 grid grid-cols-5 gap-3 sm:gap-4 lg:gap-5">
              {shelf.items.slice(0, 10).map((item) => {
                const key = item.urn ?? `${item.kind}-${item.id ?? item.title}`;
                const count = item.track_count ? formatTracks(item.track_count) : null;
                const kindLabel = item.kind === 'system-playlist' ? 'системный список' : 'плейлист';
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => onOpen(item)}
                    aria-label={`открыть ${kindLabel}: ${item.title}`}
                    className="group block min-w-0 text-left outline-none"
                  >
                    <span className="relative block aspect-square overflow-hidden rounded-xl bg-white/[0.04] group-focus-visible:ring-2 group-focus-visible:ring-[var(--accent-primary)] group-focus-visible:ring-offset-2 group-focus-visible:ring-offset-[var(--bg-primary)]">
                      <Artwork
                        src={item.artwork_url ?? null}
                        px={260}
                        fallbackSeed={key}
                        className="h-full w-full object-cover transition-opacity group-hover:opacity-85"
                      />
                      <span className="pointer-events-none absolute right-2 top-2 flex h-8 w-8 items-center justify-center rounded-full bg-black/45 text-white opacity-0 backdrop-blur-sm transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100">
                        <Icon name="chevron-right" size={14} />
                      </span>
                    </span>
                    <span className="mt-2.5 block truncate text-sm font-medium text-text-primary">
                      {item.title}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-text-tertiary">
                      {kindLabel}
                      {count ? ` · ${count}` : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        ))
      )}
    </div>
  );
}
