import { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon } from '@components/ui/Icon';
import { toast } from '@components/ui/Toast';
import { api } from '@lib/api';
import { formatDuration, formatTracks } from '@lib/format';
import type { ListeningEvent, ListeningSettings, ListeningStats } from '@lib/api/listening';

const RANGES = [
  { days: 7, label: '7 дней' },
  { days: 30, label: '30 дней' },
  { days: 365, label: 'год' },
  { days: 0, label: 'всё время' },
];

const RETENTIONS = [
  { days: 30, label: '30 дней' },
  { days: 90, label: '90 дней' },
  { days: 365, label: 'год' },
  { days: 730, label: '2 года' },
  { days: 0, label: 'хранить всё' },
];

function localDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function csvCell(value: string | number): string {
  const text = String(value ?? '');
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function downloadText(name: string, text: string, type: string): void {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

export default function StatsPage() {
  const [days, setDays] = useState(30);
  const [stats, setStats] = useState<ListeningStats | null>(null);
  const [settings, setSettings] = useState<ListeningSettings>({ paused: false, retentionDays: 365 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [nextStats, nextSettings] = await Promise.all([
        api.listeningStats(Date.now(), days, new Date().getTimezoneOffset()),
        api.listeningSettingsGet(),
      ]);
      setStats(nextStats);
      setSettings(nextSettings);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'не удалось загрузить статистику');
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => {
    void load();
  }, [load]);

  const dayMap = useMemo(() => new Map((stats?.days ?? []).map((day) => [day.day, day])), [stats]);

  const calendar = useMemo(() => {
    const cells: { key: string; count: number; playedMs: number; future: boolean }[] = [];
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const start = new Date(today);
    start.setDate(start.getDate() - 370);
    // выравниваем начало на понедельник
    const shift = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - shift);
    for (let index = 0; index < 53 * 7; index += 1) {
      const date = new Date(start);
      date.setDate(start.getDate() + index);
      const key = localDayKey(date);
      const day = dayMap.get(key);
      cells.push({ key, count: day?.count ?? 0, playedMs: day?.playedMs ?? 0, future: date > today });
    }
    const max = cells.reduce((value, cell) => Math.max(value, cell.playedMs), 0);
    return { cells, max };
  }, [dayMap]);

  const updateSettings = async (patch: Partial<ListeningSettings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    try {
      const saved = await api.listeningSettingsSet(next.paused, next.retentionDays);
      setSettings(saved);
      toast('настройки журнала сохранены');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'не удалось сохранить настройки');
    }
  };

  const exportEvents = async (format: 'json' | 'csv') => {
    try {
      const now = Date.now();
      const from = days > 0 ? now - days * 86_400_000 : undefined;
      const events: ListeningEvent[] = await api.listeningEvents(from, now);
      if (format === 'json') {
        downloadText('listening-history.json', JSON.stringify(events, null, 2), 'application/json');
      } else {
        const header = [
          'id',
          'started_at',
          'track_id',
          'title',
          'artist',
          'played_ms',
          'duration_ms',
          'end_reason',
          'context',
          'loop_count',
          'session',
          'origin',
        ];
        const rows = events.map((event) =>
          [
            event.id,
            new Date(event.startedAt).toISOString(),
            event.trackId,
            event.title,
            event.artist,
            event.playedMs,
            event.durationMs,
            event.endReason,
            event.context,
            event.loopCount,
            event.session,
            event.origin,
          ]
            .map(csvCell)
            .join(',')
        );
        downloadText('listening-history.csv', [header.join(','), ...rows].join('\n'), 'text/csv;charset=utf-8');
      }
      toast('журнал выгружен', `${events.length} записей`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'не удалось выгрузить журнал');
    }
  };

  const deleteRange = async () => {
    if (!fromDate || !toDate) return;
    const from = new Date(`${fromDate}T00:00:00`).getTime();
    const to = new Date(`${toDate}T23:59:59.999`).getTime();
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
      setError('неверный период');
      return;
    }
    if (!window.confirm(`удалить записи журнала с ${fromDate} по ${toDate}?`)) return;
    try {
      const removed = await api.listeningDeleteRange(from, to);
      toast('журнал очищен за период', `${removed} записей`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'не удалось удалить записи');
    }
  };

  const maxHour = Math.max(1, ...(stats?.hours ?? [1]));
  const maxDay = calendar.max;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto pb-6 pr-1 scrollbar-hidden">
      <header className="mb-4 flex items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-text-primary">статистика</h1>
          <p className="mt-1 text-xs text-text-tertiary">
            журнал прослушиваний хранится локально в aether.db
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {RANGES.map((range) => (
            <button
              key={range.days}
              type="button"
              onClick={() => setDays(range.days)}
              aria-pressed={days === range.days}
              className={`rounded-lg px-2.5 py-1.5 text-[11px] transition-colors ${
                days === range.days
                  ? 'bg-[var(--accent-muted)] font-medium text-[var(--accent-primary)]'
                  : 'text-text-tertiary hover:bg-white/[0.06] hover:text-text-primary'
              }`}
            >
              {range.label}
            </button>
          ))}
        </div>
      </header>

      {error && (
        <div role="alert" className="mb-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {error}
        </div>
      )}

      <section className="mb-4 flex flex-wrap items-center gap-4 rounded-xl border border-border-subtle bg-white/[0.03] p-3 text-xs">
        <label className="flex cursor-pointer items-center gap-2 text-text-secondary">
          <input
            type="checkbox"
            checked={settings.paused}
            onChange={(event) => void updateSettings({ paused: event.target.checked })}
            className="accent-[var(--accent-primary)]"
          />
          пауза записи журнала
        </label>
        <label className="flex items-center gap-2 text-text-secondary">
          <span>хранить</span>
          <select
            value={settings.retentionDays}
            onChange={(event) => void updateSettings({ retentionDays: Number(event.target.value) })}
            aria-label="срок хранения журнала"
            className="rounded-md border border-border-subtle bg-bg-secondary px-2 py-1 text-[11px] text-text-primary outline-none"
          >
            {RETENTIONS.map((item) => (
              <option key={item.days} value={item.days}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <div className="ml-auto flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void exportEvents('json')}
            className="rounded-lg border border-border-subtle px-2.5 py-1.5 text-text-secondary transition-colors hover:bg-white/[0.06] hover:text-text-primary"
          >
            экспорт json
          </button>
          <button
            type="button"
            onClick={() => void exportEvents('csv')}
            className="rounded-lg border border-border-subtle px-2.5 py-1.5 text-text-secondary transition-colors hover:bg-white/[0.06] hover:text-text-primary"
          >
            экспорт csv
          </button>
        </div>
      </section>

      {loading && !stats ? (
        <div className="py-10 text-center text-xs text-text-tertiary">загружаю...</div>
      ) : stats ? (
        <>
          <section className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              { label: 'прослушано', value: formatDuration(stats.totalMs) || '0 мин' },
              { label: 'запусков', value: formatTracks(stats.totalPlays) },
              { label: 'уникальных треков', value: formatTracks(stats.uniqueTracks) },
              { label: 'уникальных артистов', value: formatTracks(stats.uniqueArtists) },
            ].map((card) => (
              <div key={card.label} className="rounded-xl border border-border-subtle bg-white/[0.03] p-3">
                <div className="text-[10px] uppercase tracking-wider text-text-tertiary">{card.label}</div>
                <div className="mt-1 text-lg font-semibold tabular-nums text-text-primary">{card.value}</div>
              </div>
            ))}
          </section>

          <section className="mb-4 rounded-xl border border-border-subtle bg-white/[0.03] p-3">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-sm font-medium text-text-primary">календарь за 53 недели</h2>
              <span className="text-[11px] text-text-tertiary">
                серия: сейчас {stats.currentStreak} дн., лучшая {stats.longestStreak} дн.
              </span>
            </div>
            <div className="overflow-x-auto scrollbar-hidden">
              <div className="grid w-max grid-flow-col grid-rows-7 gap-1">
                {calendar.cells.map((cell) => {
                  const level = cell.playedMs > 0 && maxDay > 0 ? cell.playedMs / maxDay : 0;
                  return (
                    <div
                      key={cell.key}
                      aria-label={cell.count > 0 ? `${cell.key}: ${cell.count} записей` : cell.key}
                      className={`h-3 w-3 rounded-sm ${cell.future ? 'bg-transparent' : 'bg-white/[0.05]'}`}
                      style={
                        level > 0
                          ? {
                              background: `color-mix(in srgb, var(--accent-primary) ${Math.round(
                                20 + level * 80
                              )}%, transparent)`,
                            }
                          : undefined
                      }
                    />
                  );
                })}
              </div>
            </div>
          </section>

          <div className="mb-4 grid gap-4 lg:grid-cols-2">
            <section className="rounded-xl border border-border-subtle bg-white/[0.03] p-3">
              <h2 className="mb-2 text-sm font-medium text-text-primary">часы</h2>
              <div className="flex h-28 items-end gap-1">
                {stats.hours.map((ms, hour) => (
                  <div key={hour} className="flex min-w-0 flex-1 flex-col items-center gap-1">
                    <div
                      aria-label={`${hour} часов: ${formatDuration(ms) || '0 мин'}`}
                      className="w-full rounded-sm bg-[var(--accent-primary)] opacity-70"
                      style={{ height: `${Math.max(2, (ms / maxHour) * 96)}px` }}
                    />
                    {hour % 3 === 0 && <span className="text-[9px] text-text-tertiary">{hour}</span>}
                  </div>
                ))}
              </div>
            </section>

            <section className="rounded-xl border border-border-subtle bg-white/[0.03] p-3">
              <h2 className="mb-2 text-sm font-medium text-text-primary">топ артистов</h2>
              {stats.topArtists.length === 0 ? (
                <p className="text-xs text-text-tertiary">пока нет данных за период</p>
              ) : (
                <ol className="space-y-1.5 text-xs">
                  {stats.topArtists.map((artist, index) => (
                    <li key={`${artist.artistId ?? artist.artist}-${index}`} className="flex items-center gap-2">
                      <span className="w-4 text-right tabular-nums text-text-tertiary">{index + 1}</span>
                      <span className="min-w-0 flex-1 truncate text-text-primary">{artist.artist || 'неизвестный артист'}</span>
                      <span className="shrink-0 tabular-nums text-text-tertiary">{formatDuration(artist.playedMs)}</span>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </div>

          <div className="mb-4 grid gap-4 lg:grid-cols-2">
            <section className="rounded-xl border border-border-subtle bg-white/[0.03] p-3">
              <h2 className="mb-2 text-sm font-medium text-text-primary">топ треков</h2>
              {stats.topTracks.length === 0 ? (
                <p className="text-xs text-text-tertiary">пока нет данных за период</p>
              ) : (
                <ol className="space-y-1.5 text-xs">
                  {stats.topTracks.map((track, index) => (
                    <li key={`${track.trackId}-${index}`} className="flex items-center gap-2">
                      <span className="w-4 text-right tabular-nums text-text-tertiary">{index + 1}</span>
                      <span className="min-w-0 flex-1 truncate text-text-primary">
                        {track.title || 'без названия'}
                        <span className="text-text-tertiary"> — {track.artist || 'неизвестный артист'}</span>
                      </span>
                      <span className="shrink-0 tabular-nums text-text-tertiary">{formatDuration(track.playedMs)}</span>
                    </li>
                  ))}
                </ol>
              )}
            </section>

            <section className="rounded-xl border border-border-subtle bg-white/[0.03] p-3">
              <h2 className="mb-2 text-sm font-medium text-text-primary">забытые</h2>
              {stats.forgotten.length === 0 ? (
                <p className="text-xs text-text-tertiary">треков, не звучавших больше 30 дней, нет</p>
              ) : (
                <ol className="space-y-1.5 text-xs">
                  {stats.forgotten.map((track, index) => (
                    <li key={`${track.trackId}-${index}`} className="flex items-center gap-2">
                      <span className="w-4 text-right tabular-nums text-text-tertiary">{index + 1}</span>
                      <span className="min-w-0 flex-1 truncate text-text-primary">
                        {track.title || 'без названия'}
                        <span className="text-text-tertiary"> — {track.artist || 'неизвестный артист'}</span>
                      </span>
                      <span className="shrink-0 tabular-nums text-text-tertiary">{formatDuration(track.playedMs)}</span>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </div>

          <section className="rounded-xl border border-border-subtle bg-white/[0.03] p-3">
            <h2 className="mb-2 text-sm font-medium text-text-primary">удалить записи за период</h2>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <label className="flex items-center gap-1.5 text-text-tertiary">
                с
                <input
                  type="date"
                  value={fromDate}
                  onChange={(event) => setFromDate(event.target.value)}
                  aria-label="начало периода"
                  className="rounded-md border border-border-subtle bg-bg-secondary px-2 py-1 text-text-primary outline-none"
                />
              </label>
              <label className="flex items-center gap-1.5 text-text-tertiary">
                по
                <input
                  type="date"
                  value={toDate}
                  onChange={(event) => setToDate(event.target.value)}
                  aria-label="конец периода"
                  className="rounded-md border border-border-subtle bg-bg-secondary px-2 py-1 text-text-primary outline-none"
                />
              </label>
              <button
                type="button"
                onClick={() => void deleteRange()}
                disabled={!fromDate || !toDate}
                className="flex items-center gap-1.5 rounded-lg border border-red-500/30 px-2.5 py-1.5 text-red-300 transition-colors hover:bg-red-500/10 disabled:opacity-35"
              >
                <Icon name="trash-2" size={13} />
                удалить
              </button>
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}
