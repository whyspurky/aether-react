import { Icon } from '@components/ui/Icon';
import type { SearchSource } from '@store/slices/cache';

const OPTIONS: { id: SearchSource; label: string; icon: string }[] = [
  { id: 'soundcloud', label: 'soundcloud', icon: 'soundcloud' },
  { id: 'ytmusic', label: 'youtube music', icon: 'youtubemusic' },
];

interface Props {
  source: SearchSource;
  onChange: (source: SearchSource) => void;
}

// переключатель платформы: отдельная группа перед типами результатов
export function SearchSourceFilter({ source, onChange }: Props) {
  return (
    <div
      role="group"
      aria-label="источник поиска"
      className="flex items-center gap-0.5 rounded-full border border-border-subtle bg-white/[0.03] p-0.5"
    >
      {OPTIONS.map((option) => {
        const active = source === option.id;
        return (
          <button
            key={option.id}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.id)}
            className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-colors duration-200 outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--accent-primary)_35%,transparent)] ${
              active
                ? 'bg-[var(--accent-muted)] text-text-primary'
                : 'text-text-tertiary hover:text-text-primary'
            }`}
          >
            <Icon name={option.icon} size={13} className={active ? '' : 'text-white/40'} />
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
