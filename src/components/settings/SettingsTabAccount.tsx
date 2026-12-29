import { useEffect, useState } from 'react';
import { Icon } from '@components/ui/Icon';
import { UserAvatar } from '@components/ui/UserAvatar';
import { useStore } from '@store/store';
import { api } from '@lib/api';
import { importLikes, importPlaylists } from '@lib/import/account';
import { SettingsCard, SettingsPill, settingsInputClass } from './SettingsUi';

// компактная вторичная кнопка, общая для строк аккаунта и импорта
const SECONDARY_BUTTON =
  'rounded-lg border border-border-subtle bg-white/[0.06] px-3 py-1.5 text-xs font-medium text-text-secondary transition-ui duration-200 hover:bg-white/[0.1] hover:text-text-primary active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40';

// квадратная кнопка иконки рядом с полем ввода
const ICON_BUTTON =
  'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-ui duration-200 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] focus-visible:ring-offset-2 focus-visible:ring-offset-bg-primary disabled:cursor-not-allowed disabled:opacity-40';

// ключи звук облака это буквы и цифры, длина у живых 32, диапазон берем с запасом
const CLIENT_ID_PATTERN = /^[A-Za-z0-9]{16,64}$/;

export function SettingsTabAccount() {
  const storedClientId = useStore((s) => s.auth.soundcloud.clientId);
  const setAuthClientId = useStore((s) => s.setAuthClientId);
  const loggedIn = useStore((s) => s.auth.soundcloud.loggedIn);
  const user = useStore((s) => s.auth.soundcloud.user);
  const sessionAlive = useStore((s) => s.auth.soundcloud.sessionAlive);
  const setAuthStatus = useStore((s) => s.setAuthStatus);

  const ytLoggedIn = useStore((s) => s.auth.ytmusic.loggedIn);
  const ytUser = useStore((s) => s.auth.ytmusic.user);
  const ytAlive = useStore((s) => s.auth.ytmusic.sessionAlive);
  const [ytBusy, setYtBusy] = useState(false);
  const [ytError, setYtError] = useState<string | null>(null);
  const [ytNotice, setYtNotice] = useState<string | null>(null);
  const [ytCookies, setYtCookies] = useState('');
  const [ytDlp, setYtDlp] = useState<{
    installed: boolean;
    path?: string;
    version?: string | null;
  } | null>(null);

  const [draft, setDraft] = useState(storedClientId);
  const [error, setError] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [checking, setChecking] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [browserNotice, setBrowserNotice] = useState<string | null>(null);
  const [sessionChecking, setSessionChecking] = useState(false);
  const [sessionText, setSessionText] = useState<string | null>(null);
  const [importing, setImporting] = useState<'likes' | 'playlists' | null>(null);
  const [importText, setImportText] = useState('');

  const value = draft.trim();

  // стор гидрируется асинхронно, поэтому подтягиваем сохраненный ключ когда он появился
  useEffect(() => {
    setDraft(storedClientId);
  }, [storedClientId]);

  useEffect(() => {
    void api
      .ytDlpStatus()
      .then(setYtDlp)
      .catch(() => {});
  }, []);

  const handleCheck = async () => {
    setAccepted(false);
    setError(null);

    if (!value) {
      setAuthClientId('');
      setDraft('');
      return;
    }
    if (!CLIENT_ID_PATTERN.test(value)) {
      setError('неверный формат client id: нужны латиница и цифры, 16-64 символа');
      return;
    }

    setChecking(true);
    try {
      await api.authCheckClientId(value);
      // применяем сразу, не дожидаясь debounce из useAuthSync
      await api.authSetClientId(value);
      setAuthClientId(value);
      setDraft(value);
      setAccepted(true);
    } catch (e) {
      setError(typeof e === 'string' ? e : 'не удалось проверить client id');
    } finally {
      setChecking(false);
    }
  };

  const handleReset = async () => {
    setDraft('');
    setError(null);
    setAccepted(false);
    setAuthClientId('');
  };

  const handleLogin = async () => {
    setLoginError(null);
    setLoginBusy(true);
    try {
      await api.authLoginStart('soundcloud');
    } catch (e) {
      setLoginError(typeof e === 'string' ? e : 'окно входа не открылось');
    } finally {
      setLoginBusy(false);
    }
  };

  // вход через отдельный edge/chrome с pac встроенного обхода
  const handleBrowserLogin = async () => {
    if (loginBusy) return;
    setLoginError(null);
    setBrowserNotice(null);
    setLoginBusy(true);
    try {
      await api.authBrowserLoginStart();
      setBrowserNotice('браузер открыт: войди в soundcloud, сессия подхватится сама');
      for (let i = 0; i < 300; i += 1) {
        await new Promise((r) => setTimeout(r, 1000));
        const poll = await api.authBrowserLoginPoll();
        if (poll.status === 'ok') {
          setBrowserNotice('вход выполнен');
          setAuthStatus('soundcloud', await api.authStatus('soundcloud'));
          break;
        }
        if (poll.status !== 'pending') {
          setBrowserNotice(poll.detail || 'вход не завершён');
          break;
        }
      }
    } catch (e) {
      setLoginError(typeof e === 'string' ? e : 'не удалось открыть браузер для входа');
    } finally {
      setLoginBusy(false);
    }
  };

  const handleFirefoxImport = async () => {
    if (loginBusy) return;
    setLoginError(null);
    setBrowserNotice(null);
    setLoginBusy(true);
    try {
      const res = await api.authBrowserImportFirefox();
      setBrowserNotice(res.detail || (res.status === 'ok' ? 'вход выполнен' : 'войти не удалось'));
      if (res.status === 'ok') {
        setAuthStatus('soundcloud', await api.authStatus('soundcloud'));
      }
    } catch (e) {
      setLoginError(typeof e === 'string' ? e : 'не удалось импортировать cookie из firefox');
    } finally {
      setLoginBusy(false);
    }
  };

  const handleLogout = async () => {
    try {
      await api.authLogout('soundcloud');
    } catch {}
  };

  // живая проверка сессии, бэк сам решает, когда идти в sc
  const handleCheckSession = async () => {
    if (sessionChecking) return;
    setSessionChecking(true);
    setSessionText(null);
    try {
      const status = await api.authCheckSession('soundcloud');
      setAuthStatus('soundcloud', status);
      setSessionText(
        status.sessionAlive ? 'сессия в порядке' : 'soundcloud не принял сессию',
      );
    } catch (e) {
      setSessionText(typeof e === 'string' ? e : 'не удалось проверить сессию');
    } finally {
      setSessionChecking(false);
    }
  };

  const handleYtLogin = async () => {
    setYtError(null);
    setYtNotice(null);
    setYtBusy(true);
    try {
      await api.authLoginStart('ytmusic');
    } catch (e) {
      setYtError(typeof e === 'string' ? e : 'окно входа не открылось');
    } finally {
      setYtBusy(false);
    }
  };

  const handleYtLogout = async () => {
    try {
      await api.authLogout('ytmusic');
      setYtNotice(null);
    } catch {}
  };

  const handleYtImport = async () => {
    if (!ytCookies.trim() || ytBusy) return;
    setYtBusy(true);
    setYtError(null);
    setYtNotice(null);
    try {
      const status = await api.authImportCookies(ytCookies.trim(), 'ytmusic');
      setAuthStatus('ytmusic', status);
      setYtCookies('');
      setYtNotice('cookies приняты');
    } catch (e) {
      setYtError(typeof e === 'string' ? e : 'cookies не подошли');
    } finally {
      setYtBusy(false);
    }
  };

  const handleYtCheck = async () => {
    if (ytBusy) return;
    setYtBusy(true);
    setYtError(null);
    try {
      const status = await api.authCheckSession('ytmusic');
      setAuthStatus('ytmusic', status);
      setYtNotice(status.sessionAlive ? 'сессия в порядке' : 'youtube не принял сессию');
    } catch (e) {
      setYtError(typeof e === 'string' ? e : 'не удалось проверить сессию');
    } finally {
      setYtBusy(false);
    }
  };

  const handleYtDlpInstall = async () => {
    if (ytBusy) return;
    setYtBusy(true);
    setYtError(null);
    setYtNotice(null);
    try {
      await api.ytDlpInstall();
      setYtDlp(await api.ytDlpStatus());
      setYtNotice('yt-dlp установлен');
    } catch (e) {
      setYtError(typeof e === 'string' ? e : 'yt-dlp не скачался');
    } finally {
      setYtBusy(false);
    }
  };

  const handleYtDlpUpdate = async () => {
    if (ytBusy) return;
    setYtBusy(true);
    setYtError(null);
    setYtNotice(null);
    try {
      await api.ytDlpUpdate();
      setYtDlp(await api.ytDlpStatus());
      setYtNotice('yt-dlp обновлен');
    } catch (e) {
      setYtError(typeof e === 'string' ? e : 'yt-dlp не обновился');
    } finally {
      setYtBusy(false);
    }
  };

  const runImport = async (phase: 'likes' | 'playlists') => {
    if (importing) return;
    setImporting(phase);
    setImportText(phase === 'likes' ? 'импортирую лайки' : 'импортирую плейлисты');
    try {
      if (phase === 'likes') {
        const count = await importLikes((progress) => {
          setImportText(`лайки: ${progress.done}`);
        });
        setImportText(`импортировано лайков: ${count}`);
      } else {
        const count = await importPlaylists((progress) => {
          setImportText(`плейлисты: ${progress.done} из ${progress.total}`);
        });
        setImportText(`импортировано плейлистов: ${count}`);
      }
    } catch (e) {
      setImportText(typeof e === 'string' ? e : 'импорт не удался');
    } finally {
      setImporting(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* профиль */}
      <SettingsCard
        bodyClassName="px-5 py-4"
      >
        {loggedIn && user ? (
          <div className="flex items-center gap-3">
            <UserAvatar
              url={user.avatarUrl}
              size={44}
              className="shrink-0 ring-2 ring-[var(--accent-primary)]"
            />

            <div className="min-w-0 flex-1">
              <p className="truncate text-sm text-text-primary">{user.username}</p>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <span className="text-xs text-text-tertiary">soundcloud</span>
                {sessionText && (
                  <SettingsPill tone={sessionText === 'сессия в порядке' ? 'success' : 'danger'}>
                    {sessionText}
                  </SettingsPill>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={handleCheckSession}
                disabled={sessionChecking}
                className={`${SECONDARY_BUTTON} shrink-0`}
              >
                проверить
              </button>
              <button
                type="button"
                onClick={handleLogout}
                className={`${SECONDARY_BUTTON} shrink-0`}
              >
                выйти
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3 px-4 py-6 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-white/[0.06] bg-white/[0.05]">
              <Icon name="circle-user-round" size={20} />
            </div>
            <p className="text-sm text-text-primary">войти через soundcloud</p>
            <p className="max-w-[280px] text-xs leading-relaxed text-text-tertiary">
              подключите аккаунт, чтобы видеть свои лайки, плейлисты и подписки
            </p>
            <button
              type="button"
              onClick={handleLogin}
              disabled={loginBusy}
              className="mt-1 rounded-lg bg-[var(--accent-primary)] px-4 py-2 text-xs font-medium text-bg-primary transition-ui duration-200 hover:opacity-90 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] focus-visible:ring-offset-2 focus-visible:ring-offset-bg-primary disabled:cursor-not-allowed disabled:opacity-40"
            >
              войти
            </button>
            <button
              type="button"
              onClick={handleBrowserLogin}
              disabled={loginBusy}
              className="rounded-lg border border-border-subtle bg-white/[0.04] px-4 py-2 text-xs text-text-secondary transition-ui duration-200 hover:border-border-visible hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              войти через браузер (встроенный обход)
            </button>
            <button
              type="button"
              onClick={handleFirefoxImport}
              disabled={loginBusy}
              className="rounded-lg border border-border-subtle bg-white/[0.04] px-4 py-2 text-xs text-text-secondary transition-ui duration-200 hover:border-border-visible hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              импорт cookie из firefox
            </button>
            {browserNotice && (
              <p className="max-w-[300px] text-xs text-text-tertiary">{browserNotice}</p>
            )}
            {loginError && (
              <div className="mt-1 flex items-center gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5">
                <Icon name="alert-circle" size={14} className="shrink-0 text-red-400" />
                <p className="text-xs text-red-400">{loginError}</p>
              </div>
            )}
          </div>
        )}
      </SettingsCard>

      {/* youtube music */}
      <SettingsCard
        icon="youtubemusic"
        title="youtube music"
        bodyClassName="space-y-3 px-5 py-4"
      >
        {ytLoggedIn && ytUser ? (
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-white/[0.08] bg-white/[0.05]">
              <Icon name="youtubemusic" size={20} />
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm text-text-primary">{ytUser.username}</p>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <span className="text-xs text-text-tertiary">youtube music</span>
                {!ytAlive && <SettingsPill tone="danger">сессия не принята</SettingsPill>}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={handleYtCheck}
                disabled={ytBusy}
                className={`${SECONDARY_BUTTON} shrink-0`}
              >
                проверить
              </button>
              <button type="button" onClick={handleYtLogout} className={`${SECONDARY_BUTTON} shrink-0`}>
                выйти
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-2.5">
            <p className="text-xs leading-relaxed text-text-tertiary">
              google может не пустить вход в окне приложения: тогда вставь cookies из браузера
              или cookies.txt
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={handleYtLogin}
                disabled={ytBusy}
                className={SECONDARY_BUTTON}
              >
                открыть окно входа
              </button>
            </div>
            <textarea
              aria-label="cookies youtube music"
              value={ytCookies}
              onChange={(e) => {
                setYtCookies(e.target.value);
                setYtError(null);
                setYtNotice(null);
              }}
              placeholder="SAPISID=...; __Secure-3PAPISID=..."
              spellCheck={false}
              className={`${settingsInputClass} h-20 resize-none font-mono`}
            />
            <button
              type="button"
              onClick={handleYtImport}
              disabled={ytBusy || !ytCookies.trim()}
              className={SECONDARY_BUTTON}
            >
              сохранить cookies
            </button>
            {ytError && (
              <div className="flex items-center gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5">
                <Icon name="alert-circle" size={14} className="shrink-0 text-red-400" />
                <p className="text-xs text-red-400">{ytError}</p>
              </div>
            )}
            {ytNotice && (
              <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5">
                <Icon name="check-circle" size={14} className="shrink-0 text-emerald-400" />
                <p className="text-xs text-emerald-400">{ytNotice}</p>
              </div>
            )}
          </div>
        )}
        <div className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-white/[0.03] px-3 py-2">
          <span className="text-xs text-text-tertiary">
            yt-dlp: {ytDlp?.installed ? 'установлен' : 'не установлен'}
            {ytDlp?.installed && ytDlp.version ? ` ${ytDlp.version}` : ''}
          </span>
          {!ytDlp?.installed ? (
            <button
              type="button"
              onClick={handleYtDlpInstall}
              disabled={ytBusy}
              className={SECONDARY_BUTTON}
            >
              скачать
            </button>
          ) : (
            <button
              type="button"
              onClick={handleYtDlpUpdate}
              disabled={ytBusy}
              className={SECONDARY_BUTTON}
            >
              обновить
            </button>
          )}
        </div>
      </SettingsCard>

      {/* сессия протухла */}
      {loggedIn && !sessionAlive && (
        <section className="rounded-2xl border border-amber-500/30 bg-amber-500/[0.06] px-4 py-4">
          <div className="flex gap-3">
            <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl bg-amber-500/15">
              <Icon name="alert-circle" size={16} className="text-amber-400" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-xs leading-relaxed text-amber-300">
                soundcloud больше не принимает сессию: музыка играет без аккаунта, лайки и плейлисты не грузятся
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={handleCheckSession}
                  disabled={sessionChecking}
                  className={SECONDARY_BUTTON}
                >
                  проверить
                </button>
                <button
                  type="button"
                  onClick={handleLogin}
                  disabled={loginBusy}
                  className={SECONDARY_BUTTON}
                >
                  войти заново
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* импорт */}
      {loggedIn && (
        <SettingsCard
          icon="cloud-download"
          title="импорт"
          hint="переносит в приложение"
          bodyClassName="space-y-2.5 px-5 py-4"
        >
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => runImport('likes')}
              disabled={importing !== null}
              className={`${SECONDARY_BUTTON} flex-1`}
            >
              лайки
            </button>
            <button
              type="button"
              onClick={() => runImport('playlists')}
              disabled={importing !== null}
              className={`${SECONDARY_BUTTON} flex-1`}
            >
              плейлисты
            </button>
          </div>
          {importText && (
            <div>
              <SettingsPill tone="muted">{importText}</SettingsPill>
            </div>
          )}
        </SettingsCard>
      )}

      {/* client id */}
      <SettingsCard
        icon="scan-eye"
        title="client id"
        hint="ключ для запросов к саундклауду"
        bodyClassName="space-y-3 px-5 py-4"
      >
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <input
              aria-label="client id"
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                setError(null);
                setAccepted(false);
              }}
              placeholder="встроенный"
              spellCheck={false}
              autoComplete="off"
              className={`${settingsInputClass} pr-9`}
            />
            <span
              role="img"
              aria-label="ключ хранится локально и подставляется в запросы к api-v2"
              className="absolute right-3 top-1/2 -translate-y-1/2 opacity-70"
            >
              <Icon name="info" size={14} />
            </span>
          </div>

          <button
            type="button"
            onClick={handleReset}
            disabled={checking}
            aria-label="сбросить client id"
            className={`${ICON_BUTTON} border border-border-subtle bg-white/[0.04] text-text-secondary hover:bg-white/[0.08] hover:text-text-primary`}
          >
            <Icon name="x" size={14} className="opacity-80" />
          </button>

          <button
            type="button"
            onClick={handleCheck}
            disabled={checking}
            aria-label="проверить и сохранить client id"
            className={`${ICON_BUTTON} bg-[var(--accent-primary)] text-bg-primary hover:opacity-90`}
          >
            <Icon name="check" size={16} className="text-bg-primary" />
          </button>
        </div>

        {error && (
          <div className="flex items-center gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5">
            <Icon name="alert-circle" size={14} className="shrink-0 text-red-400" />
            <p className="text-xs text-red-400">{error}</p>
          </div>
        )}

        {accepted && (
          <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5">
            <Icon name="check-circle" size={14} className="shrink-0 text-emerald-400" />
            <p className="text-xs text-emerald-400">client id принят</p>
          </div>
        )}
      </SettingsCard>
    </div>
  );
}
