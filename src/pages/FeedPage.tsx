import { FeedSection } from '@components/home/FeedSection';
import { useFeed } from '@hooks/app/useFeed';
import { useStore } from '@store/store';

export default function FeedPage() {
  const loggedIn = useStore((s) => s.auth.soundcloud.loggedIn);
  const feed = useFeed();

  return (
    <div className="min-h-0 flex-1 overflow-y-auto pb-6 pr-1 scrollbar-hidden">
      <header className="mb-4">
        <h1 className="text-2xl font-bold tracking-tight text-text-primary">лента</h1>
        <p className="mt-1 text-xs text-text-tertiary">
          треки и плейлисты тех, на кого ты подписан в soundcloud
        </p>
      </header>
      {!loggedIn ? (
        <div className="rounded-xl border border-border-subtle bg-white/[0.03] p-4 text-xs text-text-tertiary">
          войди в soundcloud в настройках, чтобы видеть ленту подписок
        </div>
      ) : (
        <FeedSection feed={feed} />
      )}
    </div>
  );
}
