import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@components/ui/Icon';
import { api } from '@lib/api';
import { useStore } from '@store/store';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';
import type { ImportedTrack, ImportMatchResult } from '@lib/api/import';
import type { Track } from '@store/types';

interface Props {
  isOpen: boolean;
  onClose: () => void;
}

interface ImportRow {
  entry: ImportedTrack;
  match: ImportMatchResult | null;
  choice: 'accept' | 'review' | 'reject';
  error?: string;
  candidates?: ImportMatchResult[];
  candidatesOpen?: boolean;
  candidatesLoading?: boolean;
  candidatesError?: string;
}

const MAX_VISIBLE_ROWS = 200;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'ошибка импорта';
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

// импорт чужого списка: парсинг и сопоставление в rust, запись только в локальную библиотеку;
// ручная проверка строк с уверенностью 75..84 и отказ для остальных
export function ImportPlaylistModal({ isOpen, onClose }: Props) {
  const transparent = usePanelsTransparent();
  const importPlaylist = useStore((s) => s.importPlaylist);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const runIdRef = useRef(0);
  const [filename, setFilename] = useState('');
  const [name, setName] = useState('');
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [matching, setMatching] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) return;
    runIdRef.current += 1;
    setFilename('');
    setName('');
    setRows([]);
    setBusy(false);
    setMatching(false);
    setProgress(0);
    setError(null);
  }, [isOpen]);

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  const close = () => {
    runIdRef.current += 1;
    onClose();
  };

  const counts = useMemo(() => {
    let accepted = 0;
    let review = 0;
    let rejected = 0;
    for (const row of rows) {
      if (row.choice === 'accept' && row.match) accepted += 1;
      else if (row.choice === 'review') review += 1;
      else rejected += 1;
    }
    return { accepted, review, rejected };
  }, [rows]);

  const runMatching = async (entries: ImportedTrack[], runId: number) => {
    setMatching(true);
    setProgress(0);
    const results: ImportRow[] = entries.map((entry) => ({
      entry,
      match: null,
      choice: 'review',
    }));
    let next = 0;
    let done = 0;
    const worker = async () => {
      while (true) {
        if (runIdRef.current !== runId) return;
        const index = next;
        next += 1;
        if (index >= entries.length) return;
        const entry = entries[index];
        try {
          const match = await api.importMatchOne(entry);
          if (runIdRef.current !== runId) return;
          results[index] = match
            ? {
                entry,
                match,
                choice: match.decision === 'accept' ? 'accept' : 'review',
              }
            : { entry, match: null, choice: 'reject' };
        } catch (err) {
          if (runIdRef.current !== runId) return;
          results[index] = {
            entry,
            match: null,
            choice: 'reject',
            error: errorText(err),
          };
        }
        done += 1;
        if (done % 5 === 0 || done === entries.length) {
          setRows([...results]);
          setProgress(done);
        }
      }
    };
    // два параллельных поиска: не устраиваем бурст из десятков запросов сразу
    await Promise.all([worker(), worker()]);
    if (runIdRef.current !== runId) return;
    setRows([...results]);
    setProgress(entries.length);
    setMatching(false);
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    const runId = ++runIdRef.current;
    setBusy(true);
    setMatching(false);
    setError(null);
    setRows([]);
    setFilename(file.name);
    setProgress(0);
    try {
      const parsed = await api.importParse(file.name, await file.text());
      if (runIdRef.current !== runId) return;
      if (parsed.tracks.length === 0) {
        setError('в файле не найдено треков');
        setMatching(false);
        return;
      }
      setName(file.name.replace(/\.[^.]+$/, '') || 'импорт');
      setRows(
        parsed.tracks.map((entry) => ({ entry, match: null, choice: 'review' }))
      );
      setMatching(true);
      void runMatching(parsed.tracks, runId);
    } catch (err) {
      if (runIdRef.current === runId) setError(errorText(err));
    } finally {
      if (runIdRef.current === runId) setBusy(false);
    }
  };

  const setChoice = (index: number, choice: ImportRow['choice']) => {
    setRows((current) =>
      current.map((row, rowIndex) => (rowIndex === index ? { ...row, choice } : row))
    );
  };

  const toggleCandidates = async (index: number) => {
    const row = rows[index];
    if (!row) return;
    if (row.candidatesOpen) {
      setRows((current) =>
        current.map((item, itemIndex) =>
          itemIndex === index ? { ...item, candidatesOpen: false } : item
        )
      );
      return;
    }
    if (row.candidates || row.candidatesLoading) {
      setRows((current) =>
        current.map((item, itemIndex) =>
          itemIndex === index
            ? { ...item, candidatesOpen: true, candidatesError: undefined }
            : item
        )
      );
      return;
    }
    setRows((current) =>
      current.map((item, itemIndex) =>
        itemIndex === index
          ? { ...item, candidatesOpen: true, candidatesLoading: true, candidatesError: undefined }
          : item
      )
    );
    try {
      const candidates = await api.importMatchCandidates(row.entry);
      setRows((current) =>
        current.map((item, itemIndex) =>
          itemIndex === index
            ? { ...item, candidates, candidatesOpen: true, candidatesLoading: false }
            : item
        )
      );
    } catch (err) {
      setRows((current) =>
        current.map((item, itemIndex) =>
          itemIndex === index
            ? {
                ...item,
                candidatesOpen: true,
                candidatesLoading: false,
                candidatesError: errorText(err),
              }
            : item
        )
      );
    }
  };

  const chooseCandidate = (index: number, candidate: ImportMatchResult) => {
    setRows((current) =>
      current.map((item, itemIndex) =>
        itemIndex === index
          ? { ...item, match: candidate, choice: 'accept', candidatesOpen: false, error: undefined }
          : item
      )
    );
  };

  const finish = () => {
    const seen = new Set<number>();
    const tracks: Track[] = [];
    for (const row of rows) {
      if (row.choice !== 'accept' || !row.match) continue;
      if (seen.has(row.match.track.id)) continue;
      seen.add(row.match.track.id);
      tracks.push(row.match.track);
    }
    if (tracks.length === 0) return;
    const header = [
      'line',
      'imported_title',
      'imported_artist',
      'confidence',
      'decision',
      'track_id',
      'track_title',
      'track_artist',
      'note',
    ];
    const lines = rows.map((row) => {
      const decision =
        row.choice === 'review' ? 'review' : row.choice === 'accept' ? 'accept' : 'reject';
      return [
        row.entry.line,
        row.entry.title,
        row.entry.artist ?? '',
        row.match?.confidence ?? '',
        decision,
        row.match?.track.id ?? '',
        row.match?.track.title ?? '',
        row.match?.track.user?.username ?? '',
        row.error ?? '',
      ]
        .map(csvCell)
        .join(',');
    });
    const safeName = (name.trim() || 'импорт').replace(/[\\/:*?"<>|]/g, '_');
    downloadText(
      `${safeName}-report.csv`,
      [header.join(','), ...lines].join('\n'),
      'text/csv;charset=utf-8'
    );
    importPlaylist(name.trim() || 'импорт', tracks);
    close();
  };

  if (!isOpen) return null;

  const visibleRows = rows.slice(0, MAX_VISIBLE_ROWS);

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 animate-modal-backdrop"
      onClick={close}
    >
      <div
        role="dialog"
        aria-label="импорт плейлиста из файла"
        className={`flex max-h-[85vh] w-[720px] max-w-[94%] flex-col rounded-xl border border-border-subtle shadow-2xl animate-modal-content ${
          transparent ? 'bg-bg-card/80 backdrop-blur-xl' : 'bg-bg-card'
        }`}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border-subtle p-4">
          <div className="min-w-0">
            <h3 className="text-base font-medium text-text-primary">импорт плейлиста из файла</h3>
            <p className="mt-0.5 truncate text-xs text-text-tertiary">
              csv, json, m3u/m3u8, xspf, txt; до 10 МБ и 20 000 строк; в soundcloud ничего не пишется
            </p>
          </div>
          <button
            type="button"
            onClick={close}
            aria-label="закрыть импорт"
            className="rounded-md p-1 text-text-tertiary transition-colors hover:bg-white/[0.08] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
          >
            <Icon name="x" size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-hidden p-4">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={inputRef}
              type="file"
              accept=".csv,.json,.m3u,.m3u8,.xspf,.xml,.txt"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                void onFile(file);
              }}
            />
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={busy}
              className="flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.06] px-3 py-1.5 text-xs text-text-primary transition-colors hover:bg-white/[0.1] disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            >
              <Icon name="folder" size={14} />
              выбрать файл
            </button>
            <label className="flex min-w-[180px] flex-1 items-center gap-2 text-xs text-text-tertiary">
              <span>название</span>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                aria-label="название нового плейлиста"
                className="min-w-0 flex-1 rounded-lg border border-border-subtle bg-white/[0.04] px-2 py-1.5 text-xs text-text-primary outline-none focus-visible:border-[color-mix(in_srgb,var(--accent-primary)_45%,transparent)]"
              />
            </label>
          </div>

          <div role="status" className="mt-2 min-h-[18px] text-xs text-text-tertiary">
            {error
              ? error
              : rows.length > 0
                ? `${filename}: ${matching ? `сопоставляю ${progress}/${rows.length}` : `готово, проверено ${rows.length}`}; принято ${counts.accepted}, на проверке ${counts.review}, отклонено ${counts.rejected}`
                : 'выбери файл со списком треков'}
          </div>

          {rows.length > 0 && (
            <div className="scrollbar-hidden mt-2 max-h-[48vh] overflow-y-auto rounded-lg border border-border-subtle">
              {visibleRows.map((row, index) => {
                const match = row.match;
                const decisionLabel =
                  row.choice === 'accept'
                    ? `принято, ${match?.confidence ?? 0}%`
                    : row.choice === 'review'
                      ? `на проверке, ${match?.confidence ?? 0}%`
                      : match
                        ? `отклонено, ${match.confidence}%`
                        : 'совпадение не найдено';
                return (
                  <div
                    key={`${row.entry.line}-${index}`}
                    className="border-b border-white/[0.05] last:border-b-0"
                  >
                    <div className="flex items-center gap-3 px-3 py-2 text-xs">
                      <div className="w-8 shrink-0 text-right tabular-nums text-text-tertiary">
                        {row.entry.line}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-text-primary">
                          {row.entry.title}
                          {row.entry.artist ? ` — ${row.entry.artist}` : ''}
                        </div>
                        <div className="truncate text-text-tertiary">
                          {match
                            ? `найдено: ${match.track.title}${match.track.user?.username ? ` — ${match.track.user.username}` : ''} · ${decisionLabel}`
                            : row.error ?? decisionLabel}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {row.choice === 'review' && match && (
                          <>
                            <button
                              type="button"
                              onClick={() => setChoice(index, 'accept')}
                              className="rounded-md bg-white/[0.08] px-2 py-1 text-text-primary transition-colors hover:bg-white/[0.14] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                            >
                              принять
                            </button>
                            <button
                              type="button"
                              onClick={() => setChoice(index, 'reject')}
                              className="rounded-md px-2 py-1 text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                            >
                              отклонить
                            </button>
                          </>
                        )}
                        {row.choice === 'accept' && (
                          <button
                            type="button"
                            onClick={() => setChoice(index, 'reject')}
                            className="rounded-md px-2 py-1 text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                          >
                            исключить
                          </button>
                        )}
                        {row.choice === 'reject' && match && (
                          <button
                            type="button"
                            onClick={() => setChoice(index, 'accept')}
                            className="rounded-md px-2 py-1 text-text-secondary transition-colors hover:bg-white/[0.06] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                          >
                            принять
                          </button>
                        )}
                        {!row.error && (
                          <button
                            type="button"
                            onClick={() => void toggleCandidates(index)}
                            disabled={matching}
                            aria-expanded={row.candidatesOpen === true}
                            className="rounded-md px-2 py-1 text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                          >
                            {row.match ? 'другой вариант' : 'варианты'}
                          </button>
                        )}
                      </div>
                    </div>
                    {row.candidatesOpen && (
                      <div className="ml-11 mr-3 mb-2 rounded-md border border-border-subtle bg-white/[0.03] p-1">
                        {row.candidatesLoading ? (
                          <div className="px-2 py-1.5 text-[11px] text-text-tertiary">
                            ищу варианты...
                          </div>
                        ) : row.candidatesError ? (
                          <div className="px-2 py-1.5 text-[11px] text-text-tertiary">
                            {row.candidatesError}
                          </div>
                        ) : row.candidates && row.candidates.length > 0 ? (
                          row.candidates.map((candidate) => {
                            const selected = row.match?.track.id === candidate.track.id;
                            return (
                              <button
                                key={candidate.track.id}
                                type="button"
                                onClick={() => chooseCandidate(index, candidate)}
                                className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] transition-colors hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                                  selected ? 'text-text-primary' : 'text-text-secondary'
                                }`}
                              >
                                <span className="min-w-0 flex-1 truncate">
                                  {candidate.track.title || 'без названия'}
                                  {candidate.track.user?.username
                                    ? ` — ${candidate.track.user.username}`
                                    : ''}
                                </span>
                                <span className="shrink-0 tabular-nums text-text-tertiary">
                                  {candidate.confidence}%
                                </span>
                              </button>
                            );
                          })
                        ) : (
                          <div className="px-2 py-1.5 text-[11px] text-text-tertiary">
                            вариантов не найдено
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
              {rows.length > MAX_VISIBLE_ROWS && (
                <div className="px-3 py-2 text-xs text-text-tertiary">
                  показаны первые {MAX_VISIBLE_ROWS} из {rows.length}; в отчёт попадут все строки
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border-subtle p-4">
          <button
            type="button"
            onClick={close}
            className="rounded-lg px-3 py-1.5 text-sm text-text-tertiary transition-colors hover:bg-white/[0.06] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
          >
            отмена
          </button>
          <button
            type="button"
            onClick={finish}
            disabled={matching || busy || counts.accepted === 0}
            className="rounded-lg bg-white/[0.08] px-3 py-1.5 text-sm text-text-primary transition-colors hover:bg-white/[0.14] disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
          >
            создать плейлист ({counts.accepted})
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
