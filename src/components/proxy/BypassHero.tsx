import { Icon } from '@components/ui/Icon';
import type { ProxyMode } from '@store/types';
import type { BypassStatus } from '@lib/api/proxy';

interface Props {
  mode: ProxyMode;
  status: BypassStatus;
  error: string | null;
  busy: boolean;
  onRefresh: () => void;
  onToggleBuiltin: () => void;
}

function titleFor(mode: ProxyMode, running: boolean): string {
  if (mode === 'builtin') return running ? 'обход включён' : 'обход запускается';
  if (mode === 'custom') return 'свой прокси';
  if (mode === 'zapret') return 'zapret';
  return 'обход выключен';
}

function hintFor(mode: ProxyMode, status: BypassStatus): string {
  if (mode === 'builtin') {
    const where = status.port ? `127.0.0.1:${status.port}` : 'локальный мост';
    return `${where} · без vpn, драйверов и прав администратора`;
  }
  if (mode === 'custom') return 'запросы идут через прокси, указанный ниже';
  if (mode === 'zapret') return 'системный обход блокировок через zapret';
  return 'aether обращается к soundcloud напрямую';
}

export function BypassHero({ mode, status, error, busy, onRefresh, onToggleBuiltin }: Props) {
  const builtin = mode === 'builtin';
  const running = builtin && status.running;

  return (
    <section
      data-settings-item
      data-settings-title="режим прокси"
      aria-label="состояние обхода"
      className={`rounded-2xl border bg-bg-card/80 px-4 py-3 ${
        running ? 'border-[var(--accent-primary)]' : 'border-border-subtle'
      }`}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <span className="relative flex h-2 w-2 flex-shrink-0" aria-hidden>
            {running && (
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-green-400 opacity-60" />
            )}
            <span
              className={`relative inline-flex h-2 w-2 rounded-full ${
                running ? 'bg-green-400' : builtin ? 'bg-amber-400' : 'bg-text-tertiary'
              }`}
            />
          </span>

          <div className="min-w-0">
            <h2 className="text-sm font-medium text-text-primary">{titleFor(mode, status.running)}</h2>
            <p className="mt-0.5 text-xs text-text-secondary">{hintFor(mode, status)}</p>
          </div>
        </div>

        <div className="flex flex-shrink-0 items-center gap-2">
          {builtin && (
            <button
              type="button"
              onClick={onRefresh}
              disabled={busy}
              aria-label="перепроверить маршруты"
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-border-subtle bg-white/[0.03] text-text-secondary transition-[color,border-color,background-color] duration-200 hover:border-border-visible hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:opacity-50"
            >
              <Icon name="rotate-ccw" size={14} className={busy ? 'animate-spin' : ''} />
            </button>
          )}

          {builtin ? (
            <button
              type="button"
              onClick={onToggleBuiltin}
              aria-label="выключить встроенный обход"
              className="flex items-center gap-1.5 rounded-lg border border-border-subtle bg-white/[0.03] px-3 py-1.5 text-xs text-text-secondary transition-[color,border-color,background-color] duration-200 hover:border-border-visible hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] active:scale-[0.98]"
            >
              выключить
            </button>
          ) : mode === 'off' ? (
            <button
              type="button"
              onClick={onToggleBuiltin}
              aria-label="включить встроенный обход"
              className="flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs text-bg-primary transition-opacity duration-200 hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] active:scale-[0.98]"
            >
              <Icon name="waves-horizontal" size={13} className="text-bg-primary" />
              включить обход
            </button>
          ) : null}
        </div>
      </div>

      {builtin && error && (
        <p className="mt-3 border-t border-border-subtle pt-2.5 text-[11px] text-red-400" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
