import type { BypassStatus } from '@lib/api/proxy';
import { Icon } from '@components/ui/Icon';
import { SettingsPill } from '@components/settings/SettingsUi';
import { chunkLabel, groupLabel, hostLabel, strategyLabel } from './bypassLabels';
import { formatBytes } from './useBypassStatus';

interface Props {
  status: BypassStatus;
}

function Metric({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <p className="text-[11px] text-text-tertiary">{label}</p>
      <p
        className={`mt-1 truncate text-sm text-text-primary ${
          mono ? 'font-mono tabular-nums text-[13px]' : 'font-medium tabular-nums'
        }`}
      >
        {value}
      </p>
    </div>
  );
}

export function BuiltinBypassForm({ status }: Props) {
  const hasData = status.routes.length > 0 || status.plans.length > 0;
  const primary =
    status.routes.find((r) => r.group === 'media-cdn') ??
    status.routes.find((r) => r.group === 'api') ??
    status.routes[0];
  const activePlan = status.plans.find((p) => p.host.includes('playback')) ?? status.plans[0];

  return (
    <div>
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 px-4 py-4 sm:grid-cols-4">
        <Metric
          label="мост"
          value={status.port ? `127.0.0.1:${status.port}` : status.running ? 'запуск...' : 'не запущен'}
          mono
        />
        <Metric label="соединения" value={String(status.clients)} />
        <Metric label="загружено" value={formatBytes(status.downloaded)} />
        <Metric
          label="маршрут"
          value={
            primary
              ? `${strategyLabel(primary.strategy)}${
                  primary.latency_ms > 0 ? ` · ${primary.latency_ms} мс` : ''
                }`
              : 'подбирается'
          }
        />
      </div>

      {activePlan && (
        <p className="border-t border-border-subtle px-4 py-2.5 text-[11px] text-text-tertiary">
          поток: {activePlan.chunk_bytes ? `чанк ${formatBytes(activePlan.chunk_bytes)}` : 'полные ответы'}
          {' · '}
          {status.plans.length} {status.plans.length === 1 ? 'правило' : 'правил'}
        </p>
      )}

      <div className="border-t border-border-subtle">
        {!hasData ? (
          <div className="flex items-center gap-3 px-4 py-4 text-xs text-text-tertiary">
            <Icon name="waves-horizontal" size={16} className="flex-shrink-0 opacity-60" />
            <p className="leading-relaxed">
              таблица заполнится после первого запроса: включите любой трек или откройте поиск, чтобы мост
              замерил задержки
            </p>
          </div>
        ) : (
          <div>
            {status.routes.length > 0 && (
              <div>
                <div className="flex items-center justify-between px-4 pb-1.5 pt-3">
                  <p className="text-[11px] text-text-tertiary">маршруты</p>
                  <SettingsPill tone="accent">
                    {status.routes.length} {status.routes.length === 1 ? 'узел' : 'узла'}
                  </SettingsPill>
                </div>
                <div className="divide-y divide-border-subtle/60">
                  {status.routes.map((route) => (
                    <div
                      key={route.group}
                      className="flex items-center justify-between gap-4 px-4 py-2.5 transition-colors hover:bg-white/[0.015]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span
                            aria-hidden
                            className={`h-1.5 w-1.5 flex-shrink-0 rounded-full ${
                              route.latency_ms > 0 ? 'bg-emerald-400' : 'bg-text-tertiary'
                            }`}
                          />
                          <span className="truncate text-xs font-medium text-text-primary">
                            {groupLabel(route.group)}
                          </span>
                          <SettingsPill tone="muted">{strategyLabel(route.strategy)}</SettingsPill>
                        </div>
                        <p className="mt-0.5 pl-3.5 font-mono text-[11px] text-text-tertiary">
                          {route.ip} · кэш {route.age_secs}с
                        </p>
                      </div>

                      <span className="flex-shrink-0 font-mono text-xs tabular-nums text-text-secondary">
                        {route.latency_ms > 0 ? `${route.latency_ms} мс` : '—'}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {status.plans.length > 0 && (
              <div className="border-t border-border-subtle bg-white/[0.01] px-4 py-3.5">
                <p className="mb-2.5 text-[11px] text-text-tertiary">адаптивный медиа-поток</p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {status.plans.map((plan) => (
                    <div
                      key={plan.host}
                      className="flex items-center justify-between gap-3 rounded-xl border border-border-subtle bg-white/[0.02] px-3 py-2"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-xs text-text-primary">{hostLabel(plan.host)}</p>
                        <p className="truncate font-mono text-[10px] text-text-tertiary">{plan.host}</p>
                      </div>
                      <SettingsPill
                        tone={plan.chunk_bytes ? 'muted' : 'accent'}
                        className="flex-shrink-0"
                      >
                        {chunkLabel(plan.chunk_bytes)}
                      </SettingsPill>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
