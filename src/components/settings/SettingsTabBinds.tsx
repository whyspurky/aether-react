import { useEffect, useState } from 'react';
import { Icon } from '@components/ui/Icon';
import { useStore } from '@store/store';
import type { GlobalBindAction } from '@store/slices/globalBinds';
import { SettingsCard, SettingsPill, SettingsRow, SettingsToggle } from './SettingsUi';

const GLOBAL_ACTIONS: GlobalBindAction[] = ['playpause', 'next', 'prev', 'volumeUp', 'volumeDown'];

const ACTION_META: Record<GlobalBindAction, { label: string; desc: string; icon: string }> = {
  playpause: {
    label: 'плей / пауза',
    desc: 'запускает и останавливает воспроизведение',
    icon: 'play',
  },
  next: {
    label: 'следующий трек',
    desc: 'переключает на следующий в очереди',
    icon: 'skip-forward',
  },
  prev: {
    label: 'предыдущий трек',
    desc: 'возвращает к началу или прошлому треку',
    icon: 'skip-back',
  },
  volumeUp: {
    label: 'громкость +',
    desc: 'увеличивает громкость на 5%',
    icon: 'volume-3',
  },
  volumeDown: {
    label: 'громкость −',
    desc: 'уменьшает громкость на 5%',
    icon: 'volume-off',
  },
};

const MODIFIER_CODES = new Set([
  'ControlLeft', 'ControlRight',
  'ShiftLeft', 'ShiftRight',
  'AltLeft', 'AltRight',
  'MetaLeft', 'MetaRight',
]);

function formatBind(bind: string): string {
  if (!bind) return '—';
  return bind
    .replace(/Key([A-Z])/, '$1')
    .replace(/Digit(\d)/, '$1')
    .replace('Arrow', '')
    .replace('Media', '')
    .replace('+', ' + ');
}

function codeToDisplay(code: string): string {
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return 'Num' + code.slice(6);
  if (code.startsWith('Arrow')) return code.slice(5);
  if (code.startsWith('Media')) return code.slice(5);
  return code;
}

const KEY_CAPTURE_TIMEOUT_MS = 3000;

export function SettingsTabBinds() {
  const globalBindsEnabled = useStore((s) => s.globalBindsEnabled);
  const globalBinds = useStore((s) => s.globalBinds);
  const setGlobalBindsEnabled = useStore((s) => s.setGlobalBindsEnabled);
  const setGlobalBind = useStore((s) => s.setGlobalBind);
  const resetGlobalBinds = useStore((s) => s.resetGlobalBinds);

  const hideWarning = useStore((s) => s.hideBindsWarning);
  const setHideWarning = useStore((s) => s.setHideBindsWarning);

  const [capturing, setCapturing] = useState<GlobalBindAction | null>(null);
  const [capturedKeys, setCapturedKeys] = useState<string[]>([]);
  const [warningDismissed, setWarningDismissed] = useState(false);

  // таймаут захвата
  useEffect(() => {
    if (!capturing) return;
    const timer = setTimeout(() => {
      setCapturing(null);
    }, KEY_CAPTURE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [capturing]);

  // запись комбинации
  useEffect(() => {
    if (!capturing) {
      setCapturedKeys([]);
      return;
    }

    const pressedMods = new Set<string>();

    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.code === 'Escape') {
        setCapturing(null);
        return;
      }

      if (MODIFIER_CODES.has(e.code)) {
        pressedMods.add(e.code);
        setCapturedKeys(Array.from(pressedMods));
        return;
      }

      const parts: string[] = [];
      if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
      if (e.shiftKey) parts.push('Shift');
      if (e.altKey) parts.push('Alt');
      parts.push(e.code);

      setGlobalBind(capturing, parts.join('+'));
      setCapturing(null);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (MODIFIER_CODES.has(e.code)) {
        pressedMods.delete(e.code);
        setCapturedKeys(Array.from(pressedMods));
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, [capturing, setGlobalBind]);

  const activeCount = GLOBAL_ACTIONS.filter((a) => globalBinds[a]).length;

  return (
    <div className="flex flex-col gap-4">
      {/* предупреждение */}
      {!hideWarning && !warningDismissed && (
        <section className="relative overflow-hidden rounded-2xl border border-amber-500/30 bg-amber-500/[0.06]">
          <div className="flex gap-3 px-4 py-4">
            <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl bg-amber-500/15">
              <Icon name="alert-circle" size={18} className="text-amber-400" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="mb-1.5 text-sm text-text-primary">важно знать</p>
              <ul className="space-y-1.5 text-xs leading-relaxed text-text-tertiary">
                <li className="flex gap-2">
                  <span aria-hidden className="mt-2 h-1 w-1 flex-shrink-0 rounded-full bg-amber-400/70" />
                  <span>избегай простых комбинаций, они часто заняты другими приложениями</span>
                </li>
                <li className="flex gap-2">
                  <span aria-hidden className="mt-2 h-1 w-1 flex-shrink-0 rounded-full bg-amber-400/70" />
                  <span>системные горячие клавиши (например <span className="font-mono text-text-secondary">Alt+Tab</span>) не работают</span>
                </li>
                <li className="flex gap-2">
                  <span aria-hidden className="mt-2 h-1 w-1 flex-shrink-0 rounded-full bg-amber-400/70" />
                  <span>если бинд уже занят, приложение не сможет его перехватить</span>
                </li>
              </ul>
              <label className="group mt-3 flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={hideWarning}
                  onChange={(e) => setHideWarning(e.target.checked)}
                  className="peer sr-only"
                />
                <span
                  className={`flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border transition-ui duration-200 peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--accent-primary)] ${
                    hideWarning
                      ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]'
                      : 'border-border-visible group-hover:border-[var(--accent-primary)]'
                  }`}
                >
                  {hideWarning && (
                    <Icon name="check" size={10} className="text-bg-primary" />
                  )}
                </span>
                <span className="text-[11px] text-text-tertiary transition-colors group-hover:text-text-secondary">
                  больше не показывать
                </span>
              </label>
            </div>
            <button
              type="button"
              onClick={() => setWarningDismissed(true)}
              aria-label="скрыть"
              className="flex-shrink-0 rounded-lg p-1.5 text-text-tertiary transition-ui duration-200 hover:bg-white/[0.06] hover:text-text-primary active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            >
              <Icon name="x" size={14} className="opacity-80" />
            </button>
          </div>
        </section>
      )}

      {/* карточка биндов */}
      <SettingsCard
        icon="command"
        title="глобальные бинды"
        hint={globalBindsEnabled ? 'работают даже при свёрнутом окне' : 'выключены'}
        right={
          <>
            {globalBindsEnabled && activeCount > 0 && (
              <SettingsPill tone="accent">{activeCount}</SettingsPill>
            )}
            <SettingsToggle
              checked={globalBindsEnabled}
              onChange={() => setGlobalBindsEnabled(!globalBindsEnabled)}
              label="переключить глобальные бинды"
            />
          </>
        }
      >
        {globalBindsEnabled && (
          <>
            <div className="animate-content-fade-in divide-y divide-border-subtle">
              {GLOBAL_ACTIONS.map((action) => {
                const meta = ACTION_META[action];
                const current = globalBinds[action];
                const isCapturing = capturing === action;

                const display = isCapturing
                  ? capturedKeys.length > 0
                    ? capturedKeys.map(codeToDisplay).join(' + ') + ' + ...'
                    : 'нажмите...'
                  : formatBind(current);

                return (
                  <SettingsRow
                    key={action}
                    icon={meta.icon}
                    title={meta.label}
                    hint={meta.desc}
                    right={
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            if (isCapturing) {
                              setCapturing(null);
                            } else {
                              setCapturing(action);
                            }
                          }}
                          className={`min-w-[88px] rounded-lg border px-3 py-1.5 font-mono text-[11px] transition-ui duration-200 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                            isCapturing
                              ? 'border-[var(--accent-primary)] bg-[var(--accent-muted)] text-[var(--accent-primary)]'
                              : current
                                ? 'border-border-subtle bg-white/[0.04] text-text-secondary hover:border-border-visible hover:bg-white/[0.08] hover:text-text-primary'
                                : 'border-border-subtle bg-white/[0.02] text-text-tertiary hover:bg-white/[0.06] hover:text-text-secondary'
                          }`}
                        >
                          <span>{display}</span>
                        </button>

                        {current && !isCapturing && (
                          <button
                            type="button"
                            onClick={() => setGlobalBind(action, '')}
                            aria-label="очистить"
                            className="animate-menu-enter flex h-7 w-7 items-center justify-center rounded-lg text-text-tertiary transition-ui duration-200 hover:bg-red-500/10 hover:text-red-400 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                          >
                            <Icon name="x" size={14} className="opacity-80" />
                          </button>
                        )}
                      </>
                    }
                  />
                );
              })}
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-border-subtle px-5 py-3">
              <p className="text-[11px] text-text-tertiary">
                нажми на поле чтобы записать новую комбинацию
              </p>
              {activeCount > 0 && (
                <button
                  type="button"
                  onClick={resetGlobalBinds}
                  className="shrink-0 rounded-lg px-2 py-1 text-[11px] text-text-tertiary transition-ui duration-200 hover:bg-red-500/10 hover:text-red-400 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                >
                  очистить все
                </button>
              )}
            </div>
          </>
        )}
      </SettingsCard>
    </div>
  );
}
