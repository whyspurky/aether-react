import { Artwork } from '@components/ui/Artwork';
import { Icon } from '@components/ui/Icon';
import { formatTracks } from '@lib/format';
import type { Mix } from '@lib/api/recommend';
import type { Track } from '@store/types';

const VISIBLE_MIXES = 5;

interface Props {
  mixes: Mix[];
  loading: boolean;
  error: string | null;
  hasSeeds: boolean;
  onOpen: (mix: Mix) => void;
  onPlay: (mix: Mix) => void;
  onRetry: () => void;
}

function coverOf(track: Track | undefined): string | null {
  return track?.artwork_url || track?.user?.avatar_url || null;
}

export function mixDisplayName(mix: Mix): string {
  const artists = mix.subtitle
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
    .slice(0, 2);
  return artists.join(', ') || mix.title || 'Подборка';
}

// средний уровень: пять компактных квадратных обложек; карточка открывает микс, кружок играет сразу
export function MixesRail({ mixes, loading, error, hasSeeds, onOpen, onPlay, onRetry }: Props) {
  const visible = mixes.filter((mix) => mix.tracks.length > 0).slice(0, VISIBLE_MIXES);

  return (
    <section aria-labelledby="home-mixes-title" className="min-w-0">
      <h2 id="home-mixes-title" className="text-lg font-medium text-text-primary">
        Миксы дня
      </h2>

      {error && visible.length > 0 && (
        <div
          role="status"
          className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-tertiary"
        >
          <span>не удалось обновить миксы</span>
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

      {visible.length > 0 ? (
        <div className="mt-4 grid grid-cols-5 gap-3 sm:gap-4 lg:gap-5">
          {visible.map((mix) => {
            const title = mixDisplayName(mix);
            const count = formatTracks(mix.tracks.length);
            return (
              <div key={mix.id} className="group relative min-w-0">
                <button
                  type="button"
                  onClick={() => onOpen(mix)}
                  aria-label={`открыть микс: ${title}, ${count}`}
                  className="block w-full min-w-0 text-left outline-none"
                >
                  <span className="relative block aspect-square overflow-hidden rounded-xl bg-white/[0.04] group-focus-visible:ring-2 group-focus-visible:ring-[var(--accent-primary)] group-focus-visible:ring-offset-2 group-focus-visible:ring-offset-[var(--bg-primary)]">
                    <Artwork
                      src={coverOf(mix.tracks.find((track) => coverOf(track)))}
                      px={260}
                      fallbackSeed={mix.id}
                      className="h-full w-full object-cover transition-opacity group-hover:opacity-85"
                    />
                  </span>
                  <span className="mt-2.5 block truncate text-sm font-medium text-text-primary">
                    {title}
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-text-tertiary">
                    Микс дня · {count}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => onPlay(mix)}
                  aria-label={`играть микс: ${title}`}
                  className="pointer-events-none absolute right-2 top-2 z-10 flex h-9 w-9 items-center justify-center rounded-full bg-black/45 text-white opacity-0 backdrop-blur-sm transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                >
                  <Icon name="play" size={14} filled className="translate-x-px text-white" />
                </button>
              </div>
            );
          })}
        </div>
      ) : loading ? (
        <div aria-hidden className="mt-4 grid grid-cols-5 gap-3 sm:gap-4 lg:gap-5">
          {[...Array(VISIBLE_MIXES)].map((_, card) => (
            <div key={card} className="min-w-0">
              <div className="aspect-square rounded-xl bg-white/[0.04]" />
              <div className="mt-2.5 h-4 w-3/4 rounded bg-white/[0.05]" />
              <div className="mt-2 h-3 w-1/2 rounded bg-white/[0.035]" />
            </div>
          ))}
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-text-secondary">
          <span>
            {!hasSeeds
              ? 'миксы появятся, когда волна узнает ваш вкус'
              : 'не удалось собрать миксы на сегодня'}
          </span>
          {hasSeeds && (
            <button
              type="button"
              onClick={onRetry}
              disabled={loading}
              className="text-xs font-medium text-text-secondary underline underline-offset-2 transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:opacity-40"
            >
              попробовать снова
            </button>
          )}
        </div>
      )}
    </section>
  );
}
