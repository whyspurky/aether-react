import { useQuery } from '@tanstack/react-query';
import { api } from '@lib/api';
import { isRelease } from '@lib/playlist';
import { useStore } from '@store/store';
import { ArtistCardsSkeleton } from '@components/artist/ArtistSkeletons';
import { ArtistPlaylistCard } from '@components/artist/ArtistPlaylistCard';
import type { Playlist } from '@store/types';

const FOLLOWING_LIMIT = 16;
const PER_ARTIST = 10;
const RELEASES_LIMIT = 12;

const releaseTime = (playlist: Playlist): number => {
  const value = playlist.release_date || playlist.created_at;
  const time = value ? Date.parse(value) : 0;
  return Number.isFinite(time) ? time : 0;
};

// релизы подписок собираем из id подписок и их плейлистов, не больше двух запросов сразу
async function fetchFollowingReleases(): Promise<Playlist[]> {
  const raw = await api.myFollowingsIds(FOLLOWING_LIMIT);
  const ids = Array.from(new Set(raw)).slice(0, FOLLOWING_LIMIT);
  const found = new Map<string, Playlist>();
  const queue = [...ids];

  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try {
        const page = await api.getUserPlaylists(id, PER_ARTIST, 0);
        for (const playlist of page.items) {
          if (isRelease(playlist)) found.set(String(playlist.id), playlist);
        }
      } catch {
        // один артист не должен ронять всю полку
      }
    }
  };
  await Promise.all([worker(), worker()]);

  return Array.from(found.values())
    .sort((a, b) => releaseTime(b) - releaseTime(a))
    .slice(0, RELEASES_LIMIT);
}

// полка только для вошедшего аккаунта: без входа запросы закрыты
export function FollowingsReleasesRail() {
  const loggedIn = useStore((s) => s.auth.soundcloud.loggedIn && s.auth.soundcloud.sessionAlive);
  const query = useQuery({
    queryKey: ['followings', 'releases'],
    queryFn: fetchFollowingReleases,
    enabled: loggedIn,
    retry: false,
    staleTime: 10 * 60 * 1000,
  });

  if (!loggedIn) return null;

  const releases = query.data ?? [];
  if (query.isError) {
    return (
      <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-tertiary">
        <span>не удалось загрузить релизы подписок</span>
        <button
          type="button"
          onClick={() => void query.refetch()}
          disabled={query.isFetching}
          className="font-medium text-text-secondary underline underline-offset-2 transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:opacity-40"
        >
          повторить
        </button>
      </div>
    );
  }

  if (!query.isPending && releases.length === 0) return null;

  return (
    <section aria-label="новые релизы подписок" className="min-w-0">
      <h2 className="text-lg font-medium text-text-primary">новые релизы подписок</h2>
      {query.isPending ? (
        <div className="mt-4" aria-hidden>
          <ArtistCardsSkeleton count={5} />
        </div>
      ) : (
        <div className="mt-4 grid grid-cols-5 gap-3 sm:gap-4 lg:gap-5">
          {releases.map((playlist) => (
            <div key={playlist.id} className="min-w-0">
              <ArtistPlaylistCard playlist={playlist} variant="release" showUser />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
