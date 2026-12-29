import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@components/ui/Icon';
import { PrecisionSlider } from '@components/ui/PrecisionSlider';
import { useStore } from '@store/store';
import {
  searchSettings,
  type SettingsControl,
  type SettingsEntry,
} from '@lib/settingsSearch';
import { SETTINGS_ENTRIES } from '@lib/settingsEntries';
import { SettingsSegmented, SettingsToggle } from './SettingsUi';

// капсула поиска живёт в сайдбаре над списком разделов, результаты
// занимают рабочую область, сам сайдбар остается на месте

export function SettingsSearchBar({
  value,
  onChange,
  onOpenFirst,
}: {
  value: string;
  onChange: (value: string) => void;
  onOpenFirst: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <div className="relative rounded-full border border-border-subtle bg-white/[0.04] transition-colors duration-200 hover:border-border-visible focus-within:border-[var(--accent-primary)] focus-within:bg-white/[0.06] focus-within:ring-2 focus-within:ring-[var(--accent-muted)]">
      <span className="pointer-events-none absolute left-2.5 top-1/2 flex -translate-y-1/2">
        <Icon name="search" size={13} className="text-text-tertiary" />
      </span>

      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            if (value) onChange('');
            else inputRef.current?.blur();
            return;
          }
          if (event.key === 'Enter' && value.trim()) {
            event.preventDefault();
            onOpenFirst();
          }
        }}
        placeholder="поиск"
        aria-label="поиск по настройкам"
        autoComplete="off"
        spellCheck={false}
        className="h-8 w-full bg-transparent pl-7 pr-7 text-xs text-text-primary outline-none placeholder:text-text-tertiary"
      />

      {value && (
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            onChange('');
            inputRef.current?.focus();
          }}
          aria-label="очистить поиск"
          className="absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-text-tertiary transition-colors duration-200 hover:bg-white/[0.08] hover:text-text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
        >
          <Icon name="x" size={12} />
        </button>
      )}
    </div>
  );
}

function formatValue(value: number, step: number, unit?: string): string {
  const decimals = (String(step).split('.')[1] ?? '').length;
  const text = value.toFixed(decimals);
  return unit ? `${text} ${unit}` : text;
}

// контролы разнесены по компонентам: хук стора должен вызываться всегда
type ToggleSpec = Extract<SettingsControl, { kind: 'toggle' }>;
type SegmentedSpec = Extract<SettingsControl, { kind: 'segmented' }>;
type SliderSpec = Extract<SettingsControl, { kind: 'slider' }>;
type TextSpec = Extract<SettingsControl, { kind: 'text' }>;

function ToggleControl({ spec, label }: { spec: ToggleSpec; label: string }) {
  const checked = useStore(spec.get);
  return <SettingsToggle checked={checked} onChange={spec.set} label={label} />;
}

function SegmentedControl({ spec, label }: { spec: SegmentedSpec; label: string }) {
  const value = useStore(spec.get);

  // ширина по самой длинной подписи: у сегментов flex-basis 0,
  // без общей ширины они выходят разными и ползунок уезжает от пункта
  const longest = Math.max(...spec.options.map((option) => option.label.length));
  const width = (longest * 6.6 + 24) * spec.options.length + 8;

  return (
    <div className="flex-shrink-0" style={{ width }}>
      <SettingsSegmented
        value={value}
        options={spec.options}
        onChange={spec.set}
        label={label}
        className="w-full"
      />
    </div>
  );
}

function SliderControl({ spec, label }: { spec: SliderSpec; label: string }) {
  const value = useStore(spec.get);
  return (
    <div className="flex w-[200px] items-center gap-2">
      <PrecisionSlider
        value={value}
        min={spec.min}
        max={spec.max}
        step={spec.step}
        ariaLabel={label}
        onChange={spec.set}
      />
      <span className="w-12 flex-shrink-0 text-right text-[10px] tabular-nums text-text-secondary">
        {formatValue(value, spec.step, spec.unit)}
      </span>
    </div>
  );
}

// текстовое поле хранит черновик и пишет в стор на blur или enter
function TextControl({ spec, label }: { spec: TextSpec; label: string }) {
  const value = useStore(spec.get);
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setDraft(value);
  }, [focused, value]);

  const commit = () => {
    if (draft !== value) spec.set(draft);
  };

  return (
    <input
      type={spec.secret ? 'password' : 'text'}
      inputMode={spec.numeric ? 'numeric' : undefined}
      value={draft}
      placeholder={spec.placeholder}
      aria-label={label}
      spellCheck={false}
      autoComplete="off"
      onFocus={() => setFocused(true)}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        setFocused(false);
        commit();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape') {
          setDraft(value);
          event.currentTarget.blur();
        }
      }}
      className="w-[170px] rounded-lg border border-border-subtle bg-white/[0.04] px-2.5 py-1.5 text-xs text-text-primary outline-none transition-colors duration-200 placeholder:text-text-tertiary hover:border-border-visible focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-muted)]"
    />
  );
}

function EntryControl({ entry }: { entry: SettingsEntry }) {
  const control = entry.control;
  if (!control || control.kind === 'action') {
    return <Icon name="chevron-right" size={14} className="text-text-tertiary" />;
  }
  if (control.kind === 'toggle') return <ToggleControl spec={control} label={entry.title} />;
  if (control.kind === 'segmented') return <SegmentedControl spec={control} label={entry.title} />;
  if (control.kind === 'text') return <TextControl spec={control} label={entry.title} />;
  return <SliderControl spec={control} label={entry.title} />;
}

function ResultCard({
  entry,
  onOpen,
}: {
  entry: SettingsEntry;
  onOpen: (entry: SettingsEntry) => void;
}) {
  return (
    <div className="flex items-center gap-3 rounded-2xl border border-border-subtle bg-white/[0.02] px-4 py-3 transition-colors duration-200 hover:border-border-visible hover:bg-white/[0.04]">
      <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.05]">
        <Icon name={entry.icon || 'settings-2'} size={15} className="text-text-tertiary" />
      </span>

      <button
        type="button"
        onClick={() => onOpen(entry)}
        className="group min-w-0 flex-1 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
      >
        <span className="block truncate text-sm text-text-primary transition-colors duration-200 group-hover:text-[var(--accent-primary)]">
          {entry.title}
        </span>
        {entry.hint && (
          <span className="mt-0.5 block truncate text-[11px] text-text-tertiary">{entry.hint}</span>
        )}
      </button>

      <div className="flex flex-shrink-0 items-center justify-end gap-2">
        <EntryControl entry={entry} />
      </div>
    </div>
  );
}

export function SettingsSearchResults({
  query,
  onOpen,
}: {
  query: string;
  onOpen: (entry: SettingsEntry) => void;
}) {
  const { hits, total } = useMemo(() => searchSettings(query, SETTINGS_ENTRIES), [query]);

  if (hits.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <Icon name="search" size={22} className="text-text-tertiary" />
        <p className="text-sm text-text-secondary">ничего не найдено</p>
        <p className="max-w-xs text-[11px] leading-snug text-text-tertiary">
          попробуйте другие слова: громкость, тема, кэш, прокси, бинды
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex flex-shrink-0 items-baseline justify-between px-6 pb-1 pt-4">
        <p className="text-[11px] text-text-tertiary">найдено {total}</p>
      </div>

      <div data-scroll-fade className="flex-1 overflow-auto p-6 pt-2 scrollbar-hidden overscroll-contain">
        <div className="mx-auto flex max-w-3xl flex-col gap-2">
          {hits.map((hit) => (
            <ResultCard key={hit.entry.id} entry={hit.entry} onOpen={onOpen} />
          ))}
        </div>
      </div>
    </div>
  );
}
