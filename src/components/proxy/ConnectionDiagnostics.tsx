import { useEffect, useRef, useState } from 'react';
import { api } from '@lib/api';
import type { NetDiagReport, NetDiagStatus } from '@lib/api/diagnostics';
import { Icon } from '@components/ui/Icon';
import { toast } from '@components/ui/Toast';
import { SettingsCard } from '@components/settings/SettingsUi';

const STATUS_TEXT: Record<NetDiagStatus, string> = {
  ok: 'ок',
  warn: 'внимание',
  fail: 'ошибка',
  skip: 'пропущено',
};

const STATUS_ICON: Record<NetDiagStatus, string> = {
  ok: 'check',
  warn: 'alert-circle',
  fail: 'x-circle',
  skip: 'minus',
};

const STATUS_COLOR: Record<NetDiagStatus, string> = {
  ok: 'text-green-400',
  warn: 'text-amber-400',
  fail: 'text-red-400',
  skip: 'text-[var(--text-tertiary)]',
};

const VERDICT_COLOR: Record<NetDiagReport['verdict_status'], string> = {
  ok: 'text-green-400',
  warn: 'text-amber-400',
  fail: 'text-red-400',
};

const VERDICT_ICON: Record<NetDiagReport['verdict_status'], string> = {
  ok: 'check',
  warn: 'alert-circle',
  fail: 'x-circle',
};

function formatReport(report: NetDiagReport): string {
  const lines = [
    'диагностика подключения aether',
    `дата: ${new Date(report.at_ms).toLocaleString('ru-RU')}`,
    `маршрут: ${report.route}`,
    `вердикт: ${report.verdict}`,
    '',
  ];
  for (const step of report.steps) {
    lines.push(`[${STATUS_TEXT[step.status]}] ${step.label} (${step.time_ms} мс)`);
    lines.push(`  ${step.detail}`);
  }
  return lines.join('\n');
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {}
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function ConnectionDiagnostics() {
  const [report, setReport] = useState<NetDiagReport | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const copiedTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    };
  }, []);

  const run = async () => {
    if (running) return;
    setRunning(true);
    setError(null);
    setReport(null);
    setCopied(false);
    setExpanded(false);
    try {
      const result = await api.netDiagnostics();
      setReport(result);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'не удалось выполнить диагностику');
    } finally {
      setRunning(false);
    }
  };

  const copy = async () => {
    if (!report) return;
    const ok = await copyText(formatReport(report));
    if (!ok) {
      toast('не удалось скопировать отчёт', undefined, 'error');
      return;
    }
    setCopied(true);
    toast('отчёт скопирован');
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(false), 1600);
  };

  const hasResult = Boolean(report || error);
  const verdictColor = report ? VERDICT_COLOR[report.verdict_status] : '';

  return (
    <SettingsCard
      icon="globe"
      title="диагностика подключения"
      hint="проверяет dns, прокси, api, client_id и поток"
      divider={hasResult || running}
      right={
        <button
          type="button"
          onClick={() => void run()}
          disabled={running}
          className="flex flex-shrink-0 items-center gap-1.5 rounded-xl border border-border-subtle bg-white/[0.04] px-3 py-1.5 text-xs text-text-secondary transition-ui duration-200 hover:border-[var(--accent-primary)] hover:bg-[var(--accent-muted)] hover:text-[var(--accent-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {running && <Icon name="loader-circle" size={12} className="animate-spin" />}
          {running ? 'проверка...' : hasResult ? 'проверить снова' : 'проверить'}
        </button>
      }
    >
      {running && (
        <div className="flex items-center gap-2 px-5 py-4 text-xs text-text-secondary" role="status">
          <Icon name="loader-circle" size={14} className="animate-spin text-[var(--accent-primary)]" />
          проверяю подключение, это может занять до полуминуты...
        </div>
      )}

      {error && (
        <div className="px-5 py-4 text-xs text-red-400" role="alert">
          диагностика не запустилась: {error}
        </div>
      )}

      {report && (
        <div className="animate-content-fade-in">
          <div className="flex flex-wrap items-start gap-3 px-5 py-3.5">
            <span
              aria-hidden
              className={`mt-0.5 flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-lg bg-white/[0.05] ${verdictColor}`}
            >
              <Icon name={VERDICT_ICON[report.verdict_status]} size={16} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-text-primary" aria-live="polite">
                {report.verdict}
              </p>
              <p className="mt-1 break-words text-[11px] text-text-tertiary">
                маршрут: {report.route}
              </p>
            </div>
            <div className="flex flex-shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => void copy()}
                aria-label="копировать отчёт"
                className="flex flex-shrink-0 items-center gap-1.5 rounded-lg border border-border-subtle px-2.5 py-1.5 text-[11px] text-text-secondary transition-colors duration-150 hover:border-border-visible hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
              >
                <Icon name={copied ? 'check' : 'copy'} size={12} className="text-[var(--text-tertiary)]" />
                {copied ? 'скопировано' : 'копировать отчёт'}
              </button>
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                aria-expanded={expanded}
                aria-controls="diagnostics-steps"
                aria-label={expanded ? 'скрыть шаги' : 'показать шаги'}
                className="flex flex-shrink-0 items-center gap-1 rounded-lg border border-border-subtle px-2.5 py-1.5 text-[11px] text-text-secondary transition-colors duration-150 hover:border-border-visible hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
              >
                <span
                  className={`inline-flex text-[var(--text-tertiary)] transition-transform duration-200 ${
                    expanded ? '-rotate-90' : 'rotate-90'
                  }`}
                >
                  <Icon name="chevron-right" size={12} className="text-[var(--text-tertiary)]" />
                </span>
                {expanded ? 'скрыть' : 'шаги'}
              </button>
            </div>
          </div>

          {expanded && (
            <ul id="diagnostics-steps" className="divide-y divide-border-subtle border-t border-border-subtle">
              {report.steps.map((step) => (
              <li key={step.id} className="flex items-start gap-3 px-5 py-3">
                <span
                  aria-hidden
                  className={`mt-0.5 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-md bg-white/[0.05] ${STATUS_COLOR[step.status]}`}
                >
                  <Icon name={STATUS_ICON[step.status]} size={12} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-text-primary">{step.label}</span>
                    <span className={`text-[11px] ${STATUS_COLOR[step.status]}`}>
                      {STATUS_TEXT[step.status]}
                    </span>
                  </div>
                  <p className="mt-0.5 break-words text-[11px] leading-relaxed text-text-secondary">
                    {step.detail}
                  </p>
                </div>
                <span className="flex-shrink-0 text-[11px] tabular-nums text-text-tertiary">
                  {step.time_ms} мс
                </span>
              </li>
            ))}
            </ul>
          )}
        </div>
      )}
    </SettingsCard>
  );
}
