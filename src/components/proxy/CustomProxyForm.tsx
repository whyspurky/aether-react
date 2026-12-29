import { useState } from 'react';
import { Icon } from '@components/ui/Icon';
import { SettingsSegmented, settingsInputClass } from '@components/settings/SettingsUi';

interface CustomProxyConfig {
  type: 'socks5' | 'http' | 'https';
  host: string;
  port: number;
  username: string;
  password: string;
}

interface Props {
  config: CustomProxyConfig;
  onChange: (config: Partial<CustomProxyConfig>) => void;
}

export function CustomProxyForm({ config, onChange }: Props) {
  const hasAuth = Boolean(config.username || config.password);
  const [authOpen, setAuthOpen] = useState(hasAuth);

  return (
    <div className="space-y-4 p-4 sm:p-5">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-text-tertiary">протокол и адрес</span>
          <SettingsSegmented
            value={config.type}
            options={[
              { value: 'socks5', label: 'SOCKS5' },
              { value: 'http', label: 'HTTP' },
              { value: 'https', label: 'HTTPS' },
            ]}
            onChange={(type) => onChange({ type })}
            label="тип прокси"
          />
        </div>

        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <input
              type="text"
              value={config.host}
              onChange={(e) => onChange({ host: e.target.value })}
              placeholder="127.0.0.1"
              aria-label="хост прокси"
              className={`${settingsInputClass} font-mono`}
            />
          </div>
          <span className="font-mono text-sm text-text-tertiary">:</span>
          <div className="w-28">
            <input
              type="number"
              value={config.port || ''}
              onChange={(e) => onChange({ port: parseInt(e.target.value, 10) || 0 })}
              placeholder="1080"
              aria-label="порт прокси"
              className={`${settingsInputClass} font-mono tabular-nums`}
            />
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-border-subtle bg-white/[0.015]">
        <button
          type="button"
          onClick={() => setAuthOpen((v) => !v)}
          aria-expanded={authOpen}
          className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
        >
          <span className="flex items-center gap-2">
            <Icon name="shield" size={13} className="text-text-tertiary" />
            <span>авторизация</span>
            {hasAuth && (
              <span className="rounded bg-[var(--accent-muted)] px-1.5 py-0.5 text-[10px] text-[var(--accent-primary)]">
                настроена
              </span>
            )}
          </span>
          <span
            className={`inline-flex text-[var(--text-tertiary)] transition-transform duration-200 ${
              authOpen ? '-rotate-90' : 'rotate-90'
            }`}
          >
            <Icon name="chevron-right" size={14} className="text-[var(--text-tertiary)]" />
          </span>
        </button>

        {authOpen && (
          <div className="grid grid-cols-1 gap-3 border-t border-border-subtle p-3.5 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-[11px] text-text-tertiary">логин</label>
              <input
                type="text"
                value={config.username}
                onChange={(e) => onChange({ username: e.target.value })}
                placeholder="опционально"
                aria-label="логин прокси"
                className={settingsInputClass}
              />
            </div>
            <div>
              <label className="mb-1.5 block text-[11px] text-text-tertiary">пароль</label>
              <input
                type="password"
                value={config.password}
                onChange={(e) => onChange({ password: e.target.value })}
                placeholder="опционально"
                aria-label="пароль прокси"
                className={settingsInputClass}
              />
            </div>
          </div>
        )}
      </div>

      <p className="text-[11px] text-text-tertiary">
        подходит для xray, sing-box, nekobox или v2rayn: запустите клиент заранее и укажите его локальный порт
      </p>
    </div>
  );
}
