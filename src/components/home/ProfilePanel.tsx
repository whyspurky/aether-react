import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '@components/ui/Icon';
import { UserAvatar } from '@components/ui/UserAvatar';
import { api } from '@lib/api';
import { useStore } from '@store/store';

const GENRE_ROWS = 4;
const ARTIST_ROWS = 5;
const MIX_TRACKS = 20;

// приглушённые неоновые тона: цвет есть, перегруза нет
const GENRE_COLORS = ['#A78BFA', '#A3E635', '#FB923C', '#22D3EE', '#F472B6'];

function formatListened(ms: number): string {
  const minutes = Math.floor(ms / 60000);
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours} ч ${minutes % 60} м` : `${minutes} м`;
}

// правая колонка это виджеты: кто я, что слушаю и кого слушаю чаще всех
export function ProfilePanel() {
  const navigate = useNavigate();
  const totalTracks = useStore((s) => s.tracksCompletedCount);
  const totalListenedMs = useStore((s) => s.totalListenedMs);
  const artistScores = useStore((s) => s.artistScores);
  const genres = useStore((s) => s.profile.genres);
  const offlineCount = useStore((s) => Object.keys(s.offline.entries).length);
  const [pendingArtist, setPendingArtist] = useState<number | null>(null);

  const artists = useMemo(
    () => Object.values(artistScores).sort((a, b) => b.score - a.score).slice(0, ARTIST_ROWS),
    [artistScores]
  );

  const genreRows = useMemo(() => {
    const list = Object.entries(genres)
      .filter(([, value]) => value.w > 0)
      .sort((a, b) => b[1].w - a[1].w)
      .slice(0, GENRE_ROWS);
    const max = list[0]?.[1].w ?? 1;
    return list.map(([name, value], index) => ({
      name,
      pct: Math.max(4, Math.round((value.w / max) * 100)),
      color: GENRE_COLORS[index % GENRE_COLORS.length],
    }));
  }, [genres]);

  const playArtistMix = async (artist: { id: number; username: string }) => {
    if (pendingArtist !== null) return;
    setPendingArtist(artist.id);
    try {
      const popular = await api.getUserPopularTracks(artist.id, MIX_TRACKS);
      let tracks = popular.items;
      if (!tracks.length) {
        const all = await api.getUserTracks(artist.id, MIX_TRACKS, 0, 'popular');
        tracks = all.items;
      }
      if (tracks.length) {
        await useStore.getState().playTrack(tracks[0], tracks, 0, `микс · ${artist.username}`);
      }
    } catch {
      // сеть может не ответить: микс просто не стартует, страница артиста остаётся доступной
    } finally {
      setPendingArtist(null);
    }
  };

  if (totalTracks === 0 && artists.length === 0) return null;

  return (
    <aside className="flex w-full shrink-0 flex-col gap-3 lg:w-[312px]">
      <div className="rounded-2xl border border-border-subtle bg-white/[0.03] p-4">
        <p className="text-[11px] text-text-tertiary">профиль</p>
        <div className="mt-2.5 flex flex-col gap-2">
          <div className="flex justify-between text-xs tabular-nums">
            <span className="text-text-secondary">треков</span>
            <span className="text-text-primary">{totalTracks}</span>
          </div>
          <div className="flex justify-between text-xs tabular-nums">
            <span className="text-text-secondary">всего</span>
            <span className="text-text-primary">{formatListened(totalListenedMs)}</span>
          </div>
          <div className="flex justify-between text-xs tabular-nums">
            <span className="text-text-secondary">артистов</span>
            <span className="text-text-primary">{Object.keys(artistScores).length}</span>
          </div>
          <div className="flex justify-between text-xs tabular-nums">
            <span className="text-text-secondary">в офлайне</span>
            <span className="text-text-primary">{offlineCount}</span>
          </div>
        </div>
      </div>

      {genreRows.length > 0 && (
        <div className="rounded-2xl border border-border-subtle bg-white/[0.03] p-4">
          <p className="text-[11px] text-text-tertiary">жанры</p>
          <div className="mt-3 flex flex-col gap-3">
            {genreRows.map((genre) => (
              <div key={genre.name}>
                <p className="truncate text-xs text-text-secondary">{genre.name}</p>
                <div className="mt-1.5 h-1 rounded-full bg-white/[0.06]">
                  <div
                    className="h-full rounded-full opacity-80"
                    style={{ width: `${genre.pct}%`, background: genre.color }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {artists.length > 0 && (
        <div className="rounded-2xl border border-border-subtle bg-white/[0.03] p-4">
          <p className="text-[11px] text-text-tertiary">топ артистов</p>
          <div className="mt-1.5 flex flex-col">
            {artists.map((artist) => {
              const pending = pendingArtist === artist.id;
              return (
                <div key={artist.id} className="group flex items-center gap-2.5 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-white/[0.05]">
                  <button
                    type="button"
                    onClick={() => void playArtistMix(artist)}
                    disabled={pendingArtist !== null}
                    aria-label={`включить микс ${artist.username}`}
                    className="relative h-8 w-8 shrink-0 overflow-hidden rounded-full outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                  >
                    <UserAvatar
                      url={artist.avatar_url}
                      size={32}
                      className="h-full w-full"
                    />
                    <span className="absolute inset-0 flex items-center justify-center bg-black/50 opacity-0 transition-opacity group-hover:opacity-100">
                      <Icon
                        name={pending ? 'loader-circle' : 'play'}
                        size={12}
                        filled={!pending}
                        className={`text-white ${pending ? 'animate-spin' : ''}`}
                      />
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => navigate(`/artist/${artist.id}`)}
                    className="min-w-0 flex-1 truncate text-left text-xs text-text-primary transition-colors hover:text-[var(--accent-primary)]"
                  >
                    {artist.username}
                  </button>

                  <span className="text-[11px] tabular-nums text-text-tertiary">{artist.plays}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </aside>
  );
}
