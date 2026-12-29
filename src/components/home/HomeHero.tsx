import { useNavigate } from 'react-router-dom';
import { Artwork } from '@components/ui/Artwork';
import { Icon } from '@components/ui/Icon';
import type { Track } from '@store/types';

interface WaveTab {
  id: string;
  label: string;
}

interface Props {
  tabs: WaveTab[];
  activeTabId: string;
  onSelectTab: (id: string) => void;
  tracks: Track[];
  loading: boolean;
  error: string | null;
  hasSeeds: boolean;
  onPlay: () => void;
  onRefresh: () => void;
  onDrop: (trackId: number) => void;
}

function artistOf(track: Track): string {
  return track.user?.username || 'неизвестный артист';
}

// верх страницы: обложка стартового трека, заголовок, табы полок и вход в прослушивание
export function HomeHero({
  tabs,
  activeTabId,
  onSelectTab,
  tracks,
  loading,
  error,
  hasSeeds,
  onPlay,
  onRefresh,
  onDrop,
}: Props) {
  const navigate = useNavigate();
  const featured = tracks[0];
  const pending = loading || (hasSeeds && !error && !tracks.length);
  const title = featured?.title || 'без названия';

  return (
    <section
      aria-labelledby="home-wave-title"
      className="flex min-w-0 items-start gap-5 sm:items-center sm:gap-6"
    >
      {featured ? (
        <div className="h-40 w-40 shrink-0 overflow-hidden rounded-xl bg-white/[0.04] shadow-[0_20px_50px_-24px_rgba(0,0,0,0.6)]">
          <Artwork
            src={featured.artwork_url || featured.user?.avatar_url}
            px={160}
            priority
            fallbackSeed={featured.id}
            className="h-full w-full object-cover"
          />
        </div>
      ) : (
        pending && <div className="h-40 w-40 shrink-0 rounded-xl bg-white/[0.05]" />
      )}

      <div className="min-w-0 flex-1">
        <p className="text-xs text-text-tertiary">персональный поток</p>
        <h1
          id="home-wave-title"
          className="mt-1.5 text-[38px] font-semibold leading-[1.05] tracking-[-0.03em] text-text-primary sm:text-[40px]"
        >
          Моя волна
        </h1>

        {featured ? (
          <>
            <p className="mt-1.5 min-w-0 truncate text-[13px] text-text-secondary">
              {title}
              <span className="text-text-tertiary"> · {artistOf(featured)}</span>
            </p>

            {tabs.length > 0 && (
              <div
                role="group"
                aria-label="полки волны"
                className="mt-3 flex flex-wrap items-center gap-1"
              >
                {tabs.map((tab) => {
                  const active = tab.id === activeTabId;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onSelectTab(tab.id)}
                      className={`h-8 rounded-lg px-3 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                        active
                          ? 'bg-white/[0.1] font-medium text-text-primary'
                          : 'text-text-tertiary hover:bg-white/[0.05] hover:text-text-secondary'
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="mt-4 flex items-center gap-2">
              <button
                type="button"
                onClick={onPlay}
                aria-label={`слушать: ${title}, ${artistOf(featured)}`}
                className="flex h-11 items-center gap-2 rounded-lg bg-[var(--accent-primary)] px-5 text-sm font-medium text-[var(--bg-primary)] transition-colors hover:bg-[var(--accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-primary)]"
              >
                <Icon name="play" size={15} filled className="text-[var(--bg-primary)]" />
                Слушать
              </button>
              <button
                type="button"
                onClick={() => onDrop(featured.id)}
                disabled={loading}
                aria-label={`не моё: убрать ${title} из волны`}
                data-tooltip="не моё"
                data-tooltip-side="top"
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-white/[0.06] text-text-secondary transition-colors hover:bg-white/[0.1] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:opacity-40"
              >
                <Icon name="skip-forward" size={18} className="text-[var(--text-secondary)]" />
              </button>
            </div>

            {error && (
              <div
                role="status"
                className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-tertiary"
              >
                <span>не удалось обновить волну, показана прежняя подборка</span>
                <button
                  type="button"
                  onClick={onRefresh}
                  disabled={loading}
                  className="font-medium text-text-secondary underline underline-offset-2 transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:opacity-40"
                >
                  повторить
                </button>
              </div>
            )}
          </>
        ) : pending ? (
          <>
            <p role="status" className="mt-3 text-sm text-text-tertiary">
              собираю волну
            </p>
            <div aria-hidden className="mt-3 flex flex-col gap-2">
              <div className="h-8 w-64 max-w-full rounded-lg bg-white/[0.05]" />
              <div className="h-11 w-36 rounded-lg bg-white/[0.04]" />
            </div>
          </>
        ) : !hasSeeds ? (
          <>
            <p className="mt-2 max-w-[440px] text-sm leading-relaxed text-text-secondary">
              волна собирается из вашей истории и лайков. начните с поиска или включите любой трек.
            </p>
            <button
              type="button"
              onClick={() => navigate('/search')}
              className="mt-4 flex h-11 items-center gap-2 rounded-lg bg-[var(--accent-primary)] px-5 text-sm font-medium text-[var(--bg-primary)] transition-colors hover:bg-[var(--accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-primary)]"
            >
              <Icon name="search" size={16} className="text-[var(--bg-primary)]" />
              найти музыку
            </button>
          </>
        ) : (
          <>
            <p className="mt-2 max-w-[440px] text-sm leading-relaxed text-text-secondary">
              {error
                ? 'не удалось собрать волну. проверьте соединение и попробуйте ещё раз.'
                : 'в волне пока нет треков. попробуйте собрать её заново.'}
            </p>
            <button
              type="button"
              onClick={onRefresh}
              className="mt-4 flex h-11 items-center gap-2 rounded-lg bg-[var(--accent-primary)] px-5 text-sm font-medium text-[var(--bg-primary)] transition-colors hover:bg-[var(--accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-primary)]"
            >
              <Icon name="rotate-ccw" size={15} className="text-[var(--bg-primary)]" />
              попробовать снова
            </button>
          </>
        )}
      </div>
    </section>
  );
}
