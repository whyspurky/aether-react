import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { Artwork } from '@components/ui/Artwork';
import { HorizontalScroll } from '@components/ui/HorizontalScroll';
import { decayed } from '@store/slices/profile';
import type { ProfileArtist } from '@store/slices/profile';

const MAX_ARTISTS = 14;

// рельс артистов из профиля: у нас нет альбомов, поэтому крупные круглые аватары
export function TopArtistsRail({ artists }: { artists: ProfileArtist[] }) {
  const navigate = useNavigate();

  const top = useMemo(
    () =>
      [...artists]
        .sort((a, b) => decayed(b.w, b.updatedAt) - decayed(a.w, a.updatedAt))
        .slice(0, MAX_ARTISTS),
    [artists]
  );

  if (!top.length) return null;

  return (
    <section>
      <h2 className="mb-2.5 text-sm font-medium text-text-primary">топ артистов</h2>
      <HorizontalScroll gap={16}>
        {top.map((artist) => (
          <button
            key={artist.id}
            type="button"
            onClick={() => navigate(`/artist/${artist.id}`)}
            className="group flex w-20 shrink-0 flex-col items-center gap-2 outline-none"
          >
            <Artwork
              src={artist.avatar_url}
              px={76}
              fallbackSeed={artist.id}
              className="h-[76px] w-[76px] rounded-full object-cover transition-opacity group-hover:opacity-85"
            />
            <span className="w-full truncate text-center text-[11px] text-text-secondary transition-colors group-hover:text-text-primary">
              {artist.username}
            </span>
          </button>
        ))}
      </HorizontalScroll>
    </section>
  );
}
