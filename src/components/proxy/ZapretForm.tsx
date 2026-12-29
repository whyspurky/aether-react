import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from '@components/ui/Icon';
import { api } from '@lib/api';
import { useStore } from '@store/store';
import { open } from '@tauri-apps/plugin-dialog';
import { listen } from '@tauri-apps/api/event';
import { SettingsPill, settingsInputClass } from '@components/settings/SettingsUi';

type ZapretStatus = 'unknown' | 'running' | 'stopped' | 'not_installed';

const WARMING_POLL_INTERVAL_MS = 500;
const WARMING_TIMEOUT_MS = 10000;

interface ListCheck {
  file: string;
  exists: boolean;
  has_sndcdn: boolean;
  has_soundcloud: boolean;
  sndcdn_lines: string[];
}

interface Props {
  batPath: string;
  folder: string;
  status: ZapretStatus;
  onChangeBatPath: (path: string) => void;
  onStatusChange: (status: ZapretStatus) => void;
}

function ZapretSection({
  icon,
  title,
  hint,
  right,
  children,
}: {
  icon: string;
  title: string;
  hint: string;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div data-settings-item data-settings-title={title} className="border-t border-border-subtle first:border-t-0">
      <div className="flex items-center gap-3 px-4 pb-3 pt-4">
        <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg bg-white/[0.04]">
          <Icon name={icon} size={14} className="text-[var(--text-tertiary)]" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-text-primary">{title}</p>
          <p className="mt-0.5 text-[11px] text-text-tertiary">{hint}</p>
        </div>
        {right && <div className="flex flex-shrink-0 items-center gap-2">{right}</div>}
      </div>
      <div className="space-y-3 px-4 pb-4">{children}</div>
    </div>
  );
}

export function ZapretForm({ batPath, status, folder, onChangeBatPath, onStatusChange }: Props) {
  const setZapretFolder = useStore((s) => s.setZapretFolder);

  const [loading, setLoading] = useState(false);
  const [warming, setWarming] = useState(false);
  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current);
  }, []);

  const [strategies, setStrategies] = useState<{ filename: string; path: string }[]>([]);
  const [selectedStrategy, setSelectedStrategy] = useState<string>('');
  const [scanLoading, setScanLoading] = useState(false);

  const [listChecks, setListChecks] = useState<ListCheck[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [downloading, setDownloading] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<{ downloaded: number; total: number } | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  useEffect(() => {
    const fetch = async () => {
      try {
        const s = await api.zapretStatus();
        onStatusChange(s);
      } catch {
        onStatusChange('not_installed');
      }
    };
    fetch();
  }, [onStatusChange]);

  useEffect(() => {
    if (!folder.trim()) {
      setStrategies([]);
      return;
    }
    const scan = async () => {
      setScanLoading(true);
      try {
        const list = await api.zapretScanStrategies(folder);
        setStrategies(list);

        if (list.length) {
          const saved = batPath && list.find((s) => s.path === batPath);
          setSelectedStrategy(saved ? saved.path : list[0].path);
        }
      } catch {
        setStrategies([]);
      } finally {
        setScanLoading(false);
      }
    };
    scan();
  }, [folder, batPath]);

  useEffect(() => {
    if (!folder.trim()) {
      setListChecks([]);
      return;
    }
    const check = async () => {
      setListLoading(true);
      setListError(null);
      try {
        const result = await api.zapretCheckLists(folder);
        setListChecks(result);
      } catch (e) {
        setListError(String(e));
        setListChecks([]);
      } finally {
        setListLoading(false);
      }
    };
    check();
  }, [folder]);

  useEffect(() => {
    const unlisten = listen<{ downloaded: number; total: number }>(
      'zapret:download-progress',
      (e) => {
        setDownloadProgress({
          downloaded: e.payload.downloaded,
          total: e.payload.total,
        });
      }
    );
    return () => {
      unlisten.then((f) => f());
    };
  }, []);

  const handlePickFolder = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: 'выберите папку zapret',
      });
      if (selected && typeof selected === 'string') {
        setZapretFolder(selected);
      }
    } catch (e) {
    }
  };

  const handleDownload = async () => {
    setDownloading(true);
    setDownloadProgress({ downloaded: 0, total: 0 });
    setDownloadError(null);

    try {
      const path = await api.zapretDownload();
      setZapretFolder(path);
    } catch (e) {
      setDownloadError(String(e));
    } finally {
      setDownloading(false);
      setDownloadProgress(null);
    }
  };

  const handleAddDomains = async () => {
    if (!folder.trim()) return;
    setListLoading(true);
    setListError(null);
    try {
      await api.zapretAddSoundcloudDomains(folder);
      const result = await api.zapretCheckLists(folder);
      setListChecks(result);
    } catch (e) {
      setListError(String(e));
    } finally {
      setListLoading(false);
    }
  };

  const handleOpenFile = async (filename: string) => {
    const path = `${folder}\\lists\\${filename}`;
    try {
      await api.zapretOpenFile(path);
    } catch (e) {
    }
  };

  const handleStartSelected = async () => {
    if (!selectedStrategy) return;

    setLoading(true);
    onStatusChange('running');
    setWarming(true);

    try {
      await api.zapretRunBat(selectedStrategy);
      onChangeBatPath(selectedStrategy);

      const startTime = Date.now();
      const poll = async (): Promise<void> => {
        try {
          const s = await api.zapretStatus();
          if (s === 'running') {
            pollTimerRef.current = null;
            onStatusChange(s);
            setWarming(false);
            return;
          }
        } catch {}

        if (Date.now() - startTime >= WARMING_TIMEOUT_MS) {
          pollTimerRef.current = null;
          setWarming(false);
          return;
        }

        pollTimerRef.current = window.setTimeout(poll, WARMING_POLL_INTERVAL_MS);
      };
      poll();
    } catch (e) {
      onStatusChange('stopped');
      setWarming(false);
    } finally {
      setLoading(false);
    }
  };

  const handleStop = async () => {
    setLoading(true);
    onStatusChange('stopped');
    setWarming(false);

    try {
      await api.zapretStop();
      const s = await api.zapretStatus();
      onStatusChange(s);
    } catch (e) {
      onStatusChange('running');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div>
      <ZapretSection icon="folder" title="папка zapret" hint="путь к установленному zapret">
        <div className="flex gap-2">
          <input
            type="text"
            value={folder}
            onChange={(e) => setZapretFolder(e.target.value)}
            placeholder="C:\zapret"
            aria-label="папка zapret"
            className={`${settingsInputClass} font-mono`}
          />
          <button
            type="button"
            onClick={handlePickFolder}
            aria-label="выбрать папку"
            className="flex h-[38px] w-10 flex-shrink-0 items-center justify-center rounded-xl border border-border-subtle bg-white/[0.04] transition-ui duration-200 hover:border-[var(--accent-primary)] hover:bg-[var(--accent-muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] active:scale-[0.98]"
          >
            <Icon name="folder" size={16} className="opacity-80" />
          </button>
        </div>

        {!folder.trim() && (
          <button
            type="button"
            onClick={handleDownload}
            disabled={downloading}
            className="flex w-full items-center justify-center gap-2 rounded-xl border border-border-subtle bg-white/[0.04] px-3 py-2 text-xs text-text-secondary transition-ui duration-200 hover:border-[var(--accent-primary)] hover:bg-[var(--accent-muted)] hover:text-[var(--accent-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Icon name="download" size={13} />
            {downloading ? 'скачивание...' : 'скачать zapret'}
          </button>
        )}

        {downloadProgress && downloadProgress.total > 0 && (
          <div className="space-y-1">
            <div className="h-1 overflow-hidden rounded-full bg-[var(--accent-muted)]">
              <div
                className="h-full bg-[var(--accent-primary)] transition-ui duration-200"
                style={{
                  width: `${(downloadProgress.downloaded / downloadProgress.total) * 100}%`,
                }}
              />
            </div>
            <p className="text-center font-mono text-xs text-text-tertiary">
              {(downloadProgress.downloaded / 1024 / 1024).toFixed(1)} /{' '}
              {(downloadProgress.total / 1024 / 1024).toFixed(1)} МБ
            </p>
          </div>
        )}

        {downloadError && (
          <span className="block min-w-0" aria-label={downloadError}>
            <SettingsPill tone="danger" icon="alert-circle" className="max-w-full font-mono">
              <span className="truncate">{downloadError}</span>
            </SettingsPill>
          </span>
        )}
      </ZapretSection>

      {folder.trim() && (
        <ZapretSection
          icon="settings"
          title="стратегии"
          hint="выберите general*.bat для запуска"
          right={scanLoading ? <SettingsPill tone="muted">сканирование...</SettingsPill> : undefined}
        >
          {strategies.length === 0 && !scanLoading && (
            <p className="text-xs text-text-tertiary">
              в папке нет general*.bat файлов. проверь путь.
            </p>
          )}

          {strategies.length > 0 && (
            <>
              <div className="max-h-60 space-y-1 overflow-y-auto custom-scrollbar">
                {strategies.map((s) => {
                  const active = selectedStrategy === s.path;
                  const locked = status === 'running' || warming;
                  const rowState = locked
                    ? 'cursor-not-allowed opacity-50'
                    : active
                      ? ''
                      : 'hover:bg-white/[0.04] hover:text-text-secondary';
                  return (
                    <button
                      key={s.path}
                      type="button"
                      disabled={locked}
                      onClick={() => !locked && setSelectedStrategy(s.path)}
                      className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-xs transition-ui duration-200 ${
                        active
                          ? 'bg-[var(--accent-muted)] text-[var(--accent-primary)]'
                          : 'text-text-tertiary'
                      } ${rowState} ${
                        locked
                          ? ''
                          : 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] active:scale-[0.99]'
                      }`}
                    >
                      <Icon
                        name={active ? 'check' : 'folder'}
                        size={14}
                        className={active ? '' : 'opacity-70'}
                      />
                      <span className="flex-1 truncate font-mono">{s.filename}</span>
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center justify-end gap-2 border-t border-border-subtle pt-3">
                {status === 'running' || warming ? (
                  <button
                    type="button"
                    onClick={handleStop}
                    disabled={loading}
                    className="flex items-center gap-1.5 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs text-red-400 transition-ui duration-200 hover:bg-red-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400/60 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-30"
                  >
                    <Icon name="square" size={12} className="text-red-400" />
                    {loading ? '...' : 'остановить'}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleStartSelected}
                    disabled={loading || !selectedStrategy}
                    className="flex items-center gap-1.5 rounded-xl bg-[var(--accent-primary)] px-3 py-1.5 text-xs text-bg-primary transition-ui duration-200 hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-30"
                  >
                    <Icon name="play" size={12} className="text-bg-primary" />
                    {loading ? '...' : 'запустить'}
                  </button>
                )}
              </div>
            </>
          )}
        </ZapretSection>
      )}

      {folder.trim() && (
        <ZapretSection
          icon="shield"
          title="списки доменов"
          hint="домены soundcloud в списках zapret"
          right={
            <>
              {listLoading && <SettingsPill tone="muted">проверка...</SettingsPill>}
              <button
                type="button"
                onClick={handleAddDomains}
                disabled={listLoading}
                className="flex items-center gap-1.5 rounded-xl border border-border-subtle bg-white/[0.04] px-2.5 py-1 text-[11px] text-text-secondary transition-ui duration-200 hover:border-[var(--accent-primary)] hover:bg-[var(--accent-muted)] hover:text-[var(--accent-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-30"
              >
                <Icon name="plus" size={11} />
                добавить домены
              </button>
            </>
          }
        >
          {listError && (
            <span className="block min-w-0" aria-label={listError}>
              <SettingsPill tone="danger" icon="alert-circle" className="max-w-full font-mono">
                <span className="truncate">{listError}</span>
              </SettingsPill>
            </span>
          )}

          {listChecks.length > 0 && (
            <div className="space-y-1">
              {listChecks.map((lc) => (
                <div
                  key={lc.file}
                  className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-xs transition-colors duration-200 hover:bg-white/[0.03]"
                >
                  <Icon
                    name={lc.exists ? 'check' : 'minus'}
                    size={12}
                    className={lc.exists ? 'text-green-500' : 'opacity-70'}
                  />

                  <span className="flex-1 truncate font-mono text-text-secondary">
                    {lc.file}
                  </span>

                  {lc.exists && (
                    <div className="flex items-center gap-2">
                      <span
                        aria-label={
                          lc.has_sndcdn
                            ? `${lc.sndcdn_lines.length} строк`
                            : 'sndcdn не найден'
                        }
                      >
                        <Icon
                          name={lc.has_sndcdn ? 'check' : 'alert-circle'}
                          size={12}
                          className={lc.has_sndcdn ? 'text-green-500' : 'text-red-400'}
                        />
                      </span>
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => handleOpenFile(lc.file)}
                    aria-label="открыть"
                    className="flex h-6 w-6 items-center justify-center rounded-lg text-text-tertiary transition-ui duration-200 hover:bg-white/[0.06] hover:text-[var(--accent-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] active:scale-[0.95]"
                  >
                    <Icon name="external-link" size={12} className="opacity-70" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </ZapretSection>
      )}
    </div>
  );
}
