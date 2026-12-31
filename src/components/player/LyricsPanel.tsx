// временно не используется в ui: панель, стор и rust-лирика сохранены для будущего подключения
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@lib/api';
import { useStore } from '@store/store';
import type { LyricsResult, Track } from '@store/types';

interface Props {
  track: Track | null;
  duration: number;
  onSeek: (pos: number) => void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'не удалось загрузить текст';
}

// текст приходит только из rust; синхронные строки кликабельны и подсвечиваются
// по позиции, обычный текст показывается без автоскролла
export function LyricsPanel({ track, duration, onSeek }: Props) {
  const enabled = useStore((s) => s.player.lyricsEnabled);
  const position = useStore((s) => s.player.position);
  const [result, setResult] = useState<LyricsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [offsetDraft, setOffsetDraft] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const trackId = track?.id ?? 0;
  const source = track?.source ?? 'soundcloud';
  const title = track?.title ?? '';
  const artist = track?.user?.username ?? '';
  const durationMs = Math.round(track?.duration ?? 0);

  useEffect(() => {
    if (!enabled || !trackId) {
      setResult(null);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .lyricsGet({ trackId, source, title, artist, durationMs })
      .then((value) => {
        if (cancelled) return;
        setResult(value);
        setEditing(false);
        setSaveError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setResult(null);
        setError(errorText(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, trackId, source, title, artist, durationMs, reload]);

  const offsetSec = (result?.offsetMs ?? 0) / 1000;
  const synced = !!result?.synced && result.lines.length > 0;
  const activeIndex = useMemo(() => {
    if (!synced || !result) return -1;
    let active = -1;
    for (let i = 0; i < result.lines.length; i += 1) {
      const line = result.lines[i];
      const at = (line.timeMs ?? 0) / 1000 + offsetSec;
      if (at <= position + 0.15) active = i;
      else break;
    }
    return active;
  }, [synced, result, offsetSec, position]);

  useEffect(() => {
    if (!synced || activeIndex < 0) return;
    const container = listRef.current;
    const line = lineRefs.current[activeIndex];
    if (!container || !line) return;
    const target = line.offsetTop - container.clientHeight / 2 + line.clientHeight / 2;
    container.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
  }, [synced, activeIndex]);

  if (!enabled) return null;

  const beginEdit = () => {
    setDraft(result?.rawText ?? (result?.lines.map((line) => line.text).join('\n') ?? ''));
    setOffsetDraft((result?.offsetMs ?? 0) / 1000);
    setSaveError(null);
    setEditing(true);
  };

  const save = async () => {
    if (!trackId) return;
    setSaving(true);
    setSaveError(null);
    try {
      await api.lyricsSaveUser({
        trackId,
        source,
        text: draft,
        offsetMs: Math.round(offsetDraft * 1000),
      });
      setEditing(false);
      setReload((value) => value + 1);
    } catch (err) {
      setSaveError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const clearUser = async () => {
    if (!trackId) return;
    setSaving(true);
    setSaveError(null);
    try {
      await api.lyricsClearUser(trackId, source);
      setEditing(false);
      setReload((value) => value + 1);
    } catch (err) {
      setSaveError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-label="текст трека" className="flex min-h-0 flex-1 flex-col pt-3">
      <div className="flex shrink-0 items-center justify-between gap-2 text-xs text-text-tertiary">
        <span>{result?.source === 'user' ? 'свой текст' : 'текст lrclib'}</span>
        <div className="flex items-center gap-1">
          {!editing && (
            <button
              type="button"
              onClick={beginEdit}
              className="rounded-md px-2 py-1 text-text-secondary transition-colors hover:bg-white/[0.06] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            >
              свой текст
            </button>
          )}
          {editing && (
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="rounded-md px-2 py-1 text-text-secondary transition-colors hover:bg-white/[0.06] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            >
              закрыть
            </button>
          )}
        </div>
      </div>

      {editing ? (
        <div className="mt-2 flex min-h-0 flex-1 flex-col gap-2">
          <label className="flex items-center gap-2 text-xs text-text-tertiary">
            <span>сдвиг, с</span>
            <input
              type="range"
              min={-30}
              max={30}
              step={1}
              value={offsetDraft}
              onChange={(event) => setOffsetDraft(Number(event.target.value))}
              aria-label="сдвиг текста в секундах"
              className="min-w-0 flex-1 accent-[var(--accent-primary)]"
            />
            <span className="w-8 text-right tabular-nums text-text-secondary">{offsetDraft}</span>
          </label>
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            aria-label="свой текст песни"
            placeholder="вставь lrc или обычный текст, до 64 КБ"
            spellCheck={false}
            className="min-h-[96px] flex-1 resize-none rounded-lg border border-border-subtle bg-white/[0.04] p-2 text-sm text-text-primary outline-none focus-visible:border-[color-mix(in_srgb,var(--accent-primary)_45%,transparent)]"
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void save()}
              disabled={saving}
              className="rounded-lg bg-white/[0.08] px-3 py-1.5 text-xs font-medium text-text-primary transition-colors hover:bg-white/[0.12] disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            >
              сохранить
            </button>
            <button
              type="button"
              onClick={() => void clearUser()}
              disabled={saving}
              className="rounded-lg px-3 py-1.5 text-xs text-text-secondary transition-colors hover:bg-white/[0.06] hover:text-text-primary disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            >
              очистить
            </button>
            {saveError && (
              <span role="status" className="min-w-0 truncate text-xs text-text-tertiary">
                {saveError}
              </span>
            )}
          </div>
        </div>
      ) : loading ? (
        <p className="mt-3 text-sm text-text-tertiary">загружаем текст...</p>
      ) : error ? (
        <p role="status" className="mt-3 text-sm text-text-tertiary">
          {error}
        </p>
      ) : !result || result.lines.length === 0 ? (
        <p className="mt-3 text-sm text-text-tertiary">
          {result?.instrumental ? 'инструментал' : 'текст не найден'}
        </p>
      ) : (
        <div
          ref={listRef}
          className="scrollbar-hidden mt-2 min-h-0 flex-1 overflow-y-auto pr-2"
        >
          {result.synced ? (
            <div className="flex flex-col items-start gap-1 pb-4">
              {result.lines.map((line, index) => {
                const at = (line.timeMs ?? 0) / 1000 + offsetSec;
                const active = index === activeIndex;
                return (
                  <button
                    key={index}
                    ref={(el) => {
                      lineRefs.current[index] = el;
                    }}
                    type="button"
                    onClick={() => onSeek(Math.min(duration, Math.max(0, at)))}
                    aria-label={`перемотать к строке: ${line.text || 'пауза'}`}
                    className={`max-w-full rounded-md px-1 py-0.5 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                      active
                        ? 'font-medium text-text-primary'
                        : 'text-text-tertiary hover:text-text-secondary'
                    }`}
                  >
                    {line.text || '...'}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col gap-1 pb-4">
              {result.lines.map((line, index) => (
                <p key={index} className="text-sm text-text-secondary">
                  {line.text}
                </p>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
