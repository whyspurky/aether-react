import type { ReactNode } from 'react';
import { Icon } from '@components/ui/Icon';
import { SettingsPill } from '@components/settings/SettingsUi';
import { useStore } from '@store/store';
import type { BypassStatus } from '@lib/api/proxy';
import type { ProxyMode } from '@store/types';

interface ModeOption {
  id: ProxyMode;
  icon: string;
  title: string;
  description: string;
}

const MODES: ModeOption[] = [
  {
    id: 'builtin',
    icon: 'waves-horizontal',
    title: 'встроенный',
    description: 'локальный мост сам подбирает dpi-обход, без vpn и прав администратора',
  },
  {
    id: 'custom',
    icon: 'sliders-horizontal',
    title: 'свой прокси',
    description: 'socks5, http или https прокси, который вы запустили заранее',
  },
  {
    id: 'zapret',
    icon: 'shield',
    title: 'zapret',
    description: 'системный обход блокировок через zapret, работает для всех приложений',
  },
  {
    id: 'off',
    icon: 'globe',
    title: 'напрямую',
    description: 'без прокси, обхода и системного прокси windows',
  },
];

interface Props {
  mode: ProxyMode;
  status: BypassStatus;
  zapretRunning: boolean;
  customReady: boolean;
  onChange: (mode: ProxyMode) => void;
  children?: ReactNode;
}

function badgeFor(
  mode: ProxyMode,
  active: boolean,
  status: BypassStatus,
  zapretRunning: boolean,
  customReady: boolean,
): ReactNode {
  if (mode === 'builtin') {
    if (active) {
      return status.running ? (
        <SettingsPill tone="success">работает</SettingsPill>
      ) : (
        <SettingsPill tone="warning">запуск...</SettingsPill>
      );
    }
    return <SettingsPill tone="muted">авто</SettingsPill>;
  }
  if (mode === 'custom') {
    if (active) {
      return customReady ? (
        <SettingsPill tone="accent">активен</SettingsPill>
      ) : (
        <SettingsPill tone="warning">не настроен</SettingsPill>
      );
    }
    return customReady ? <SettingsPill tone="muted">настроен</SettingsPill> : null;
  }
  if (mode === 'zapret') {
    if (zapretRunning) return <SettingsPill tone="success">запущен</SettingsPill>;
    if (active) return <SettingsPill tone="warning">не запущен</SettingsPill>;
    return null;
  }
  return active ? <SettingsPill tone="accent">активен</SettingsPill> : null;
}

export function ProxyModeSelector({
  mode,
  status,
  zapretRunning,
  customReady,
  onChange,
  children,
}: Props) {
  const cleanBg = useStore((s) => s.appearance.background.mode === 'none');

  return (
    <div role="radiogroup" aria-label="способ обхода" className="space-y-2">
      {MODES.map((m) => {
        const active = mode === m.id;
        const expandable = m.id !== 'off';
        const panelId = `proxy-method-${m.id}`;
        const badge = badgeFor(m.id, active, status, zapretRunning, customReady);

        return (
          <section
            key={m.id}
            data-settings-item
            data-settings-title={m.title}
            className={`overflow-hidden rounded-2xl border transition-colors duration-200 ${
              active ? 'border-[var(--accent-primary)]' : 'border-border-subtle hover:border-border-visible'
            } ${cleanBg ? 'bg-bg-card' : 'bg-bg-primary/40'}`}
          >
            <button
              type="button"
              role="radio"
              aria-checked={active}
              aria-expanded={expandable ? active : undefined}
              aria-controls={expandable ? panelId : undefined}
              onClick={() => onChange(m.id)}
              className="flex w-full items-center gap-3 px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-primary)]"
            >
              <span
                className={`flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl border border-white/[0.04] transition-colors duration-200 ${
                  active ? 'bg-[var(--accent-muted)]' : 'bg-white/[0.04]'
                }`}
              >
                <Icon
                  name={m.icon}
                  size={16}
                  className={active ? 'text-[var(--accent-primary)]' : 'text-[var(--text-tertiary)]'}
                />
              </span>

              <span className="min-w-0 flex-1">
                <span
                  className={`block text-sm ${active ? 'font-medium text-text-primary' : 'text-text-secondary'}`}
                >
                  {m.title}
                </span>
                <span className="mt-0.5 block text-xs text-text-tertiary">{m.description}</span>
              </span>

              {badge && <span className="flex flex-shrink-0 items-center">{badge}</span>}

              {expandable && (
                <span
                  className={`inline-flex flex-shrink-0 text-[var(--text-tertiary)] transition-transform duration-200 ${
                    active ? '-rotate-90' : 'rotate-90'
                  }`}
                >
                  <Icon name="chevron-right" size={14} className="text-[var(--text-tertiary)]" />
                </span>
              )}
            </button>

            {active && expandable && children != null && (
              <div id={panelId} className="animate-content-fade-in border-t border-border-subtle">
                {children}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
