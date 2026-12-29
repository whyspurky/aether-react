import { useEffect, useRef, useState } from 'react';
import { Icon } from '@components/ui/Icon';

interface Props {
  value: string;
  onChange: (value: string) => void;
  onFocusChange?: (focused: boolean) => void;
}

export function SearchInput({ value, onChange, onFocusChange }: Props) {
  const [isFocused, setIsFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    onFocusChange?.(isFocused);
  }, [isFocused, onFocusChange]);

  const clear = () => {
    onChange('');
    inputRef.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (value) {
        onChange('');
        return;
      }
      inputRef.current?.blur();
      return;
    }
    if (e.key === 'Enter') {
      inputRef.current?.blur();
    }
  };

  return (
    <div className="relative group">
      {/* обёртка позиционируется сама: Icon рисует span.icon-motion, а классы уходят на svg */}
      <span className="absolute left-4 top-1/2 -translate-y-1/2 z-20 pointer-events-none flex">
        <Icon
          name="search"
          size={20}
          className={`transition-colors duration-200 ${
            isFocused ? 'text-[var(--accent-primary)]' : 'text-text-tertiary'
          }`}
        />
      </span>

      <div
        className={`relative rounded-2xl border bg-glass-bg transition-all duration-200 ${
          isFocused
            ? 'border-[color-mix(in_srgb,var(--accent-primary)_40%,transparent)] shadow-[0_0_0_4px_color-mix(in_srgb,var(--accent-primary)_10%,transparent)]'
            : 'border-white/[0.06] hover:border-white/[0.12]'
        }`}
      >
        <input
          ref={inputRef}
          type="text"
          data-search-input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onFocus={() => setIsFocused(true)}
          onBlur={() => setIsFocused(false)}
          onKeyDown={handleKeyDown}
          placeholder="поиск треков, артистов, плейлистов"
          aria-label="поиск"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          className="w-full h-[52px] pl-12 pr-14 bg-transparent text-lg text-text-primary placeholder:text-text-tertiary outline-none"
        />

        <div className="absolute right-3 top-1/2 -translate-y-1/2 z-20 flex items-center gap-1.5">
          {value && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={clear}
              aria-label="очистить запрос"
              className="p-1.5 rounded-lg text-text-tertiary hover:text-[var(--accent-primary)] hover:bg-[var(--accent-muted)] transition-all duration-200"
            >
              <Icon name="x" size={16} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
