import type { ReactNode } from 'react';
import { Icon } from '@components/ui/Icon';

// скелет внешнего вида: значения живут только в этих компонентах
// и никуда не сохраняются, это витрина настроек, а не рабочие ручки

export function MockSlider({
  label,
  value,
  min,
  max,
  step = 1,
  unit = '',
  onChange,
  hint,
  disabled = false,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  onChange: (value: number) => void;
  hint?: string;
  disabled?: boolean;
}) {
  return (
    <div className={`space-y-2 ${disabled ? 'opacity-45' : ''}`}>
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-text-tertiary">{label}</p>
        <span className="rounded-md bg-white/[0.06] px-2 py-0.5 font-mono text-[10px] tabular-nums text-text-secondary">
          {value}
          {unit}
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label={label}
        className="settings-slider disabled:cursor-not-allowed"
      />
      {hint && <p className="text-[10px] leading-snug text-text-tertiary">{hint}</p>}
    </div>
  );
}

export function MockChip({
  active,
  onClick,
  children,
  icon,
  disabled = false,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  icon?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[10px] transition-ui duration-200 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40 ${
        active
          ? 'border-[var(--accent-primary)] bg-[var(--accent-muted)] text-[var(--accent-primary)]'
          : 'border-border-subtle bg-white/[0.02] text-text-tertiary hover:border-border-visible hover:text-text-secondary'
      }`}
    >
      {icon && <Icon name={icon} size={11} />}
      {children}
    </button>
  );
}

export function MockSwatch({
  color,
  active,
  onClick,
  label,
}: {
  color: string;
  active: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      className={`h-7 w-7 rounded-full transition-ui duration-200 active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
        active
          ? 'ring-2 ring-white/80 ring-offset-2 ring-offset-bg-primary'
          : 'ring-1 ring-white/10 hover:scale-105'
      }`}
      style={{ backgroundColor: color }}
    />
  );
}

export function MockTile({
  active,
  onClick,
  label,
  hint,
  children,
  className = '',
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  hint?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`group flex flex-col gap-2 rounded-xl border p-2 text-left transition-ui duration-200 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
        active
          ? 'border-[var(--accent-primary)] bg-white/[0.04]'
          : 'border-border-subtle bg-white/[0.02] hover:border-border-visible hover:bg-white/[0.04]'
      } ${className}`}
    >
      <div className="relative w-full overflow-hidden rounded-lg">{children}</div>
      <div className="min-w-0 px-0.5">
        <p
          className={`truncate text-[11px] ${
            active ? 'text-[var(--accent-primary)]' : 'text-text-secondary'
          }`}
        >
          {label}
        </p>
        {hint && <p className="truncate text-[10px] text-text-tertiary">{hint}</p>}
      </div>
    </button>
  );
}

export function MockCover({ hue = 210, className = '' }: { hue?: number; className?: string }) {
  return (
    <div
      className={`rounded-[4px] ${className}`}
      style={{
        background: `linear-gradient(140deg, hsl(${hue} 62% 52%), hsl(${hue + 45} 55% 26%) 70%, hsl(${hue + 90} 45% 16%))`,
      }}
    />
  );
}

export function MockWindow({
  nav = 'left',
  label,
}: {
  nav?: 'left' | 'right' | 'top' | 'bottom';
  label?: string;
}) {
  const strip = {
    left: 'left-1 top-1 bottom-1 w-4',
    right: 'right-1 top-1 bottom-1 w-4',
    top: 'left-1 right-1 top-1 h-3',
    bottom: 'left-1 right-1 bottom-1 h-3',
  }[nav];

  const content = {
    left: 'pl-7 pr-2',
    right: 'pr-7 pl-2',
    top: 'pt-6 pb-2 px-2',
    bottom: 'pb-6 pt-2 px-2',
  }[nav];

  return (
    <div className="relative h-20 w-full overflow-hidden rounded-lg border border-white/[0.06] bg-white/[0.02]">
      <div
        className={`absolute rounded-[3px] bg-[var(--accent-muted)] ring-1 ring-[var(--accent-primary)]/40 ${strip}`}
      />
      <div className={`absolute inset-0 flex flex-col justify-center gap-1.5 ${content}`}>
        <div className="h-1.5 w-2/3 rounded-full bg-white/[0.12]" />
        <div className="h-1.5 w-1/2 rounded-full bg-white/[0.06]" />
        <div className="h-1.5 w-1/3 rounded-full bg-white/[0.06]" />
      </div>
      {label && (
        <span className="absolute bottom-1 right-1.5 text-[9px] text-text-tertiary opacity-70">
          {label}
        </span>
      )}
    </div>
  );
}

export function MockTitleBar({ mode }: { mode: 'hidden' | 'normal' }) {
  const dot = 'h-1 w-1 rounded-full bg-[var(--accent-primary)]';
  return (
    <div className="relative h-20 w-full overflow-hidden rounded-lg border border-white/[0.06] bg-white/[0.02]">
      {mode === 'normal' ? (
        <>
          <div className="absolute inset-x-1 top-1 flex h-4 items-center justify-between rounded-[3px] bg-[var(--accent-muted)] px-1 ring-1 ring-[var(--accent-primary)]/40">
            <span className="flex gap-0.5">
              <i className={dot} />
              <i className={dot} />
            </span>
            <span className="flex gap-0.5">
              <i className={dot} />
              <i className={dot} />
              <i className={dot} />
            </span>
          </div>
          <div className="absolute inset-x-1 bottom-1 top-6 rounded-[3px] bg-white/[0.05]" />
        </>
      ) : (
        <>
          <div className="absolute inset-1 rounded-[3px] bg-white/[0.05]" />
          <div className="absolute right-1 top-1 flex gap-0.5 rounded-[3px] bg-[var(--accent-muted)] px-1 py-0.5 ring-1 ring-[var(--accent-primary)]/40">
            <i className={dot} />
            <i className={dot} />
            <i className={dot} />
          </div>
        </>
      )}
    </div>
  );
}

export function MockNote({ children }: { children: ReactNode }) {
  return <p className="text-[10px] leading-snug text-text-tertiary">{children}</p>;
}

export function MockGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <p className="text-[10px] uppercase tracking-wide text-text-tertiary">{title}</p>
      {children}
    </div>
  );
}
