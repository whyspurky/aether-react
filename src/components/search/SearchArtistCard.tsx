import { useNavigate } from 'react-router-dom';
import { Icon } from '@components/ui/Icon';
import { UserAvatar } from '@components/ui/UserAvatar';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';
import type { User } from '@store/types';

interface Props {
  artist: User;
}

export function SearchArtistCard({ artist }: Props) {
  const navigate = useNavigate();
  const transparent = usePanelsTransparent();
  const open = () => navigate(`/artist/${artist.id}`);

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={open}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      }}
      className={`flex items-center gap-3 p-3 rounded-xl border border-border-subtle hover:border-[color-mix(in_srgb,var(--accent-primary)_40%,transparent)] hover:bg-[var(--accent-muted)] transition-all duration-200 cursor-pointer group outline-none focus-visible:border-[color-mix(in_srgb,var(--accent-primary)_40%,transparent)] focus-visible:bg-[var(--accent-muted)] ${
        transparent ? 'bg-bg-card/60 backdrop-blur-sm' : 'bg-bg-card'
      }`}
    >
      <UserAvatar
        url={artist.avatar_url}
        size={40}
        className="ring-0 ring-[color-mix(in_srgb,var(--accent-primary)_35%,transparent)] group-hover:ring-2 transition-all duration-200"
      />

      <div className="flex-1 min-w-0">
        <h4 className="text-sm font-medium text-text-primary truncate transition-colors group-hover:text-[var(--accent-primary)]">
          {artist.username}
        </h4>
        <p className="text-xs text-text-tertiary">
          {artist.followers_count?.toLocaleString() || 0} слушателей
        </p>
      </div>

      <Icon
        name="chevron-right"
        size={16}
        className=" group-hover:text-text-secondary transition-all duration-200 group-hover:translate-x-0.5"
      />
    </div>
  );
}
