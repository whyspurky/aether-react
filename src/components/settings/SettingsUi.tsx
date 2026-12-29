import type { ReactNode } from 'react';
import { Icon } from '@components/ui/Icon';
import { useStore } from '@store/store';

// общий язык страницы настроек: карточка, строка, тумблер, сегменты, плитки
// все интерактивные элементы держат focus-visible, accent только через переменные

export const settingsInputClass =
  'w-full rounded-lg border border-border-subtle bg-white/[0.04] px-3 py-2 text-sm text-text-primary outline-none transition-ui duration-200 placeholder:text-text-tertiary hover:border-border-visible focus:border-[var(--accent-primary)] focus:bg-white/[0.06] focus:ring-2 focus:ring-[var(--accent-muted)]';

export function SettingsCard({
  icon,
  title,
  hint,
  right,
  accent = false,
  children,
  className = '',
  bodyClassName = '',
  divider = true,
}: {
  icon?: string;
  title?: string;
  hint?: string;
  right?: ReactNode;
  accent?: boolean;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  divider?: boolean;
}) {
  const hasHeader = Boolean(title || icon || right);
  // чистый фон без картинки: карточки сплошные, иначе панель просвечивает
  const cleanBg = useStore((s) => s.appearance.background.mode === 'none');

  return (
    <section
      data-settings-item
      data-settings-title={title ?? ''}
      className={`relative overflow-hidden rounded-2xl border ${
        cleanBg ? 'bg-bg-card' : 'bg-bg-primary/40'
      } ${
        accent ? 'border-[var(--accent-primary)]' : 'border-border-subtle'
      } ${className}`}
    >
      {hasHeader && (
        <div
          className={`relative flex items-center gap-3 px-5 py-4 ${
            divider ? 'border-b border-border-subtle' : ''
          }`}
        >
          {icon && (
            <div
              className={`flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl border border-white/[0.04] transition-colors duration-200 ${
                accent ? 'bg-[var(--accent-muted)]' : 'bg-white/[0.06]'
              }`}
            >
              <Icon
                name={icon}
                size={16}
                className={accent ? '' : 'text-[var(--text-tertiary)]'}
              />
            </div>
          )}

          <div className="min-w-0 flex-1">
            {title && <p className="text-sm text-text-primary">{title}</p>}
            {hint && <p className="mt-0.5 text-xs text-text-tertiary">{hint}</p>}
          </div>

          {right && <div className="flex flex-shrink-0 items-center gap-2">{right}</div>}
        </div>
      )}

      <div className={`relative ${bodyClassName}`}>{children}</div>
    </section>
  );
}

export function SettingsRow({
  icon,
  title,
  hint,
  right,
  onClick,
  danger = false,
  disabled = false,
  className = '',
}: {
  icon?: string;
  title: string;
  hint?: string;
  right?: ReactNode;
  onClick?: () => void;
  danger?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const content = (
    <>
      <span className="flex min-w-0 items-center gap-3">
        {icon && (
          <span
            className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg transition-colors duration-200 ${
              danger
                ? 'bg-red-500/10 group-hover:bg-red-500/20'
                : 'bg-white/[0.04] group-hover:bg-[var(--accent-muted)]'
            }`}
          >
            <Icon
              name={icon}
              size={14}
              className={
                danger
                  ? 'text-red-400'
                  : 'text-[var(--text-tertiary)] transition-colors duration-200 group-hover:text-[var(--accent-primary)]'
              }
            />
          </span>
        )}
        <span className="min-w-0">
          <span className="block truncate text-sm text-text-primary">{title}</span>
          {hint && (
            <span className="mt-0.5 block truncate text-xs text-text-tertiary">{hint}</span>
          )}
        </span>
      </span>

      {right && <span className="flex flex-shrink-0 items-center gap-2">{right}</span>}
    </>
  );

  const base = `group flex w-full items-center justify-between gap-4 px-5 py-3.5 text-left transition-colors duration-200 ${
    onClick ? 'cursor-pointer' : ''
  } ${
    danger
      ? 'hover:bg-red-500/[0.04]'
      : onClick
        ? 'hover:bg-white/[0.03]'
        : ''
  } ${disabled ? 'cursor-not-allowed opacity-45' : ''} ${className}`;

  if (onClick) {
    return (
      <button
        type="button"
        data-settings-item
        data-settings-title={title}
        onClick={onClick}
        disabled={disabled}
        className={`${base} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-primary)]`}
      >
        {content}
      </button>
    );
  }

  return (
    <div data-settings-item data-settings-title={title} className={base}>
      {content}
    </div>
  );
}

export function SettingsToggle({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-6 w-11 flex-shrink-0 overflow-hidden rounded-full transition-ui duration-300 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-bg-primary focus-visible:ring-[var(--accent-primary)] ${
        checked ? '' : 'bg-white/[0.12] hover:bg-white/[0.16]'
      } ${disabled ? 'cursor-not-allowed opacity-40' : 'cursor-pointer'}`}
      style={
        checked
          ? {
              background: 'color-mix(in srgb, var(--accent-primary) 35%, transparent)',
              boxShadow:
                'inset 0 0 0 1px color-mix(in srgb, var(--accent-primary) 40%, transparent)',
            }
          : undefined
      }
    >
      <span
        className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow-sm transition-ui duration-300 ${
          checked ? 'left-[22px]' : 'left-0.5 bg-text-tertiary'
        }`}
      />
    </button>
  );
}

export function SettingsSegmented<T extends string | number>({
  value,
  options,
  onChange,
  label,
  className = '',
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  label?: string;
  className?: string;
}) {
  const index = Math.max(
    0,
    options.findIndex((option) => option.value === value)
  );

  return (
    <div
      role="group"
      aria-label={label}
      className={`relative flex flex-shrink-0 items-center rounded-xl border border-border-subtle bg-white/[0.03] p-1 ${className}`}
    >
      <span
        aria-hidden
        className="pointer-events-none absolute bottom-1 left-1 top-1 rounded-lg bg-[var(--accent-muted)] transition-transform duration-300 ease-out"
        style={{
          width: `calc((100% - 0.5rem) / ${options.length})`,
          transform: `translateX(${index * 100}%)`,
        }}
      />

      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={String(option.value)}
            type="button"
            onClick={() => onChange(option.value)}
            aria-pressed={active}
            className={`relative z-10 flex-1 basis-0 whitespace-nowrap rounded-lg px-2.5 py-1 text-center text-[11px] transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
              active
                ? 'text-[var(--accent-primary)]'
                : 'text-text-tertiary hover:text-text-secondary'
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function SettingsPill({
  children,
  icon,
  tone = 'muted',
  className = '',
}: {
  children: ReactNode;
  icon?: string;
  tone?: 'muted' | 'accent' | 'success' | 'warning' | 'danger';
  className?: string;
}) {
  const tones: Record<string, string> = {
    muted: 'bg-white/[0.06] text-text-tertiary',
    accent: 'bg-[var(--accent-muted)] text-[var(--accent-primary)]',
    success: 'bg-emerald-500/10 text-emerald-400',
    warning: 'bg-amber-500/10 text-amber-400',
    danger: 'bg-red-500/10 text-red-400',
  };

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[10px] leading-4 ${tones[tone]} ${className}`}
    >
      {icon && (
        <Icon
          name={icon}
          size={11}
          className={tone === 'muted' ? 'text-[var(--text-tertiary)]' : ''}
        />
      )}
      {children}
    </span>
  );
}

export function SettingsStat({
  label,
  value,
  hint,
  icon,
  accent = false,
  className = '',
}: {
  label: string;
  value: ReactNode;
  hint?: string;
  icon?: string;
  accent?: boolean;
  className?: string;
}) {
  return (
    <div
      className={`relative overflow-hidden rounded-xl border px-3 py-2.5 transition-colors duration-200 ${
        accent
          ? 'border-[var(--accent-primary)] bg-[var(--accent-muted)]'
          : 'border-border-subtle bg-white/[0.02]'
      } ${className}`}
    >
      <div className="flex items-center gap-1.5">
        {icon && (
          <Icon
            name={icon}
            size={12}
            className={accent ? 'opacity-90' : 'text-[var(--text-tertiary)]'}
          />
        )}
        <span className="truncate text-[10px] text-text-tertiary">{label}</span>
      </div>
      <p className="mt-1 text-lg font-medium tabular-nums leading-none text-text-primary">
        {value}
      </p>
      {hint && <p className="mt-1 truncate text-[10px] text-text-tertiary">{hint}</p>}
    </div>
  );
}

export function SettingsExpand({
  open,
  children,
}: {
  open: boolean;
  children: ReactNode;
}) {
  if (!open) return null;
  return <div className="animate-settings-fade">{children}</div>;
}
