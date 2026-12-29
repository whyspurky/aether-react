import { useEffect, useState } from 'react';
import { openUrl } from '@tauri-apps/plugin-opener';
import { useStore } from '@store/store';
import { discordApi } from '@lib/api/discord';
import { scrobbleApi } from '@lib/api/scrobble';
import { api } from '@lib/api';
import { toast } from '@components/ui/Toast';
import {
  settingsInputClass,
  SettingsCard,
  SettingsPill,
  SettingsRow,
  SettingsToggle,
} from './SettingsUi';

type DiscordStatus = 'idle' | 'connected' | 'unavailable';

const STATUS: Record<DiscordStatus, { label: string; tone: 'muted' | 'success' | 'warning' }> = {
  idle: { label: 'ожидает трек', tone: 'muted' },
  connected: { label: 'подключено', tone: 'success' },
  unavailable: { label: 'discord не запущен', tone: 'warning' },
};

const LINK_CLASS =
  'flex-shrink-0 rounded-lg border border-border-subtle px-3 py-2 text-xs text-text-secondary transition-colors duration-200 hover:border-border-visible hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-45';

const FIELD_CLASS = `${settingsInputClass} font-mono text-xs`;

export function SettingsTabIntegrations() {
  const cleanBg = useStore((s) => s.appearance.background.mode === 'none');
  const enabled = useStore((s) => s.discord.enabled);
  const showPaused = useStore((s) => s.discord.showPaused);
  const showButton = useStore((s) => s.discord.showButton);
  const setDiscord = useStore((s) => s.setDiscord);
  const listenbrainz = useStore((s) => s.scrobble.listenbrainz);
  const lastfm = useStore((s) => s.scrobble.lastfm);
  const librefm = useStore((s) => s.scrobble.librefm);
  const maloja = useStore((s) => s.scrobble.maloja);
  const setListenbrainz = useStore((s) => s.setListenbrainz);
  const setLastfm = useStore((s) => s.setLastfm);
  const setLibrefm = useStore((s) => s.setLibrefm);
  const setMaloja = useStore((s) => s.setMaloja);
  const [status, setStatus] = useState<DiscordStatus>('idle');
  const [checking, setChecking] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [librefmConnecting, setLibrefmConnecting] = useState(false);
  const [malojaConnecting, setMalojaConnecting] = useState(false);
  const [tokenError, setTokenError] = useState('');
  const [connectError, setConnectError] = useState('');
  const [librefmError, setLibrefmError] = useState('');
  const [malojaError, setMalojaError] = useState('');
  const [scrobbleError, setScrobbleError] = useState('');
  const [autostart, setAutostart] = useState<boolean | null>(null);
  const [autostartBusy, setAutostartBusy] = useState(false);

  // автозапуск живёт в реестре windows, поэтому спрашиваем rust, а не стор
  useEffect(() => {
    let alive = true;
    api
      .autostartGet()
      .then((value) => {
        if (alive) setAutostart(value);
      })
      .catch(() => {
        if (alive) setAutostart(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const toggleAutostart = async (next: boolean) => {
    setAutostartBusy(true);
    try {
      await api.autostartSet(next);
      setAutostart(next);
      toast(next ? 'автозапуск включён' : 'автозапуск выключен');
    } catch {
      toast('не удалось изменить автозапуск', undefined, 'error');
    } finally {
      setAutostartBusy(false);
    }
  };

  // статус discord живёт в rust, опрашиваем редко: вкладка открыта, не горячий путь
  useEffect(() => {
    if (!enabled) {
      setStatus('idle');
      return;
    }
    let alive = true;
    const poll = async () => {
      const value = await discordApi.status();
      if (alive && (value === 'idle' || value === 'connected' || value === 'unavailable')) {
        setStatus(value);
      }
    };
    void poll();
    const timer = window.setInterval(poll, 3000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [enabled]);

  // ошибки отправки живут в rust: показываем причину отказа, а не только лог
  useEffect(() => {
    const active =
      (listenbrainz.enabled && listenbrainz.token.trim() !== '') ||
      (lastfm.enabled && lastfm.session !== '') ||
      (librefm.enabled && librefm.session !== '') ||
      (maloja.enabled && maloja.key.trim() !== '');
    if (!active) {
      setScrobbleError('');
      return;
    }
    let alive = true;
    const poll = async () => {
      const value = await scrobbleApi.status();
      if (alive) setScrobbleError(value ?? '');
    };
    void poll();
    const timer = window.setInterval(poll, 5000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [
    listenbrainz.enabled,
    listenbrainz.token,
    lastfm.enabled,
    lastfm.session,
    librefm.enabled,
    librefm.session,
    maloja.enabled,
    maloja.key,
  ]);

  const checkToken = async () => {
    const token = listenbrainz.token.trim();
    if (!token) return;
    setChecking(true);
    setTokenError('');
    try {
      const name = await scrobbleApi.validateToken(token);
      setListenbrainz({ userName: name });
    } catch (error) {
      setListenbrainz({ userName: '' });
      setTokenError(error instanceof Error ? error.message : 'не удалось проверить токен');
    } finally {
      setChecking(false);
    }
  };

  const connectLastfm = async () => {
    const key = lastfm.key.trim();
    const secret = lastfm.secret.trim();
    if (!key || !secret) {
      setConnectError('нужны api key и secret');
      return;
    }
    setConnecting(true);
    setConnectError('');
    try {
      const account = await scrobbleApi.lastfmConnect(key, secret);
      setLastfm({
        enabled: true,
        key: account.key,
        secret: account.secret,
        session: account.session,
        name: account.name,
      });
    } catch (error) {
      setConnectError(error instanceof Error ? error.message : 'не удалось подключить last.fm');
    } finally {
      setConnecting(false);
    }
  };

  const disconnectLastfm = () => {
    setLastfm({ enabled: false, session: '', name: '' });
  };

  const connectLibrefm = async () => {
    setLibrefmConnecting(true);
    setLibrefmError('');
    try {
      const account = await scrobbleApi.librefmConnect();
      setLibrefm({ enabled: true, session: account.session, name: account.name });
    } catch (error) {
      setLibrefmError(error instanceof Error ? error.message : 'не удалось подключить libre.fm');
    } finally {
      setLibrefmConnecting(false);
    }
  };

  const disconnectLibrefm = () => {
    setLibrefm({ enabled: false, session: '', name: '' });
  };

  const connectMaloja = async () => {
    const server = maloja.server.trim();
    const key = maloja.key.trim();
    if (!server || !key) {
      setMalojaError('нужны адрес сервера и api key');
      return;
    }
    setMalojaConnecting(true);
    setMalojaError('');
    try {
      const account = await scrobbleApi.malojaConnect(server, key);
      setMaloja({
        enabled: true,
        server: account.server,
        key: account.key,
        name: account.name,
      });
    } catch (error) {
      setMalojaError(error instanceof Error ? error.message : 'не удалось подключить maloja');
    } finally {
      setMalojaConnecting(false);
    }
  };

  const disconnectMaloja = () => {
    setMaloja({ enabled: false, key: '', name: '' });
  };

  const badge = enabled ? STATUS[status] : { label: 'выключено', tone: 'muted' as const };
  const lbBadge = !listenbrainz.enabled
    ? { label: 'выключено', tone: 'muted' as const }
    : listenbrainz.userName
      ? { label: `как ${listenbrainz.userName}`, tone: 'success' as const }
      : { label: 'токен не проверен', tone: 'warning' as const };
  const fmBadge = !lastfm.session
    ? { label: 'не подключен', tone: 'muted' as const }
    : lastfm.enabled
      ? { label: `как ${lastfm.name || 'last.fm'}`, tone: 'success' as const }
      : { label: 'выключено', tone: 'muted' as const };
  const lfBadge = !librefm.session
    ? { label: 'не подключен', tone: 'muted' as const }
    : librefm.enabled
      ? { label: `как ${librefm.name || 'libre.fm'}`, tone: 'success' as const }
      : { label: 'выключено', tone: 'muted' as const };
  const mjBadge = !maloja.key
    ? { label: 'не подключен', tone: 'muted' as const }
    : maloja.enabled
      ? { label: `как ${maloja.name || maloja.server}`, tone: 'success' as const }
      : { label: 'выключено', tone: 'muted' as const };

  return (
    <div className="flex flex-col gap-4">
      <SettingsCard
        icon="discord"
        title="discord rich presence"
        hint="показывает текущий трек в профиле discord"
        right={<SettingsPill tone={badge.tone}>{badge.label}</SettingsPill>}
        bodyClassName="divide-y divide-border-subtle"
      >
        <SettingsRow
          title="включить"
          hint="нужен запущенный discord на этой машине"
          right={
            <SettingsToggle
              checked={enabled}
              label="переключить статус discord"
              onChange={(next) => setDiscord({ enabled: next })}
            />
          }
        />

        <SettingsRow
          title="показывать на паузе"
          hint="статус остаётся, когда трек поставлен на паузу"
          disabled={!enabled}
          right={
            <SettingsToggle
              checked={showPaused}
              label="переключить показ на паузе"
              disabled={!enabled}
              onChange={(next) => setDiscord({ showPaused: next })}
            />
          }
        />

        <SettingsRow
          title="кнопка трека"
          hint="ссылка «слушать в soundcloud», видна другим пользователям"
          disabled={!enabled}
          right={
            <SettingsToggle
              checked={showButton}
              label="переключить кнопку трека"
              disabled={!enabled}
              onChange={(next) => setDiscord({ showButton: next })}
            />
          }
        />
      </SettingsCard>

      <SettingsCard
        icon="listenbrainz"
        title="скробблинг listenbrainz"
        hint="отправляет прослушивания в listenbrainz"
        right={<SettingsPill tone={lbBadge.tone}>{lbBadge.label}</SettingsPill>}
        bodyClassName="divide-y divide-border-subtle"
      >
        <SettingsRow
          title="включить"
          hint="трек засчитывается после половины или 4 минут"
          right={
            <SettingsToggle
              checked={listenbrainz.enabled}
              label="переключить скробблинг listenbrainz"
              onChange={(next) => setListenbrainz({ enabled: next })}
            />
          }
        />

        <div className="px-5 py-3.5">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-text-primary">токен</span>
            <button
              type="button"
              className={LINK_CLASS}
              onClick={() => openUrl('https://listenbrainz.org/settings/')}
            >
              получить токен
            </button>
          </div>

          <div className="mt-2 flex gap-2">
            <input
              type="text"
              value={listenbrainz.token}
              spellCheck={false}
              placeholder="токен из настроек listenbrainz"
              className={FIELD_CLASS}
              onChange={(event) => setListenbrainz({ token: event.target.value, userName: '' })}
            />
            <button
              type="button"
              className={LINK_CLASS}
              disabled={!listenbrainz.token.trim() || checking}
              onClick={checkToken}
            >
              {checking ? 'проверяю' : 'проверить'}
            </button>
          </div>

          {tokenError && <p className="mt-2 text-xs text-red-400">{tokenError}</p>}
          {listenbrainz.userName && (
            <p className="mt-2 text-xs text-emerald-400">
              подключено как {listenbrainz.userName}
            </p>
          )}
        </div>
      </SettingsCard>

      <SettingsCard
        icon="lastdotfm"
        title="скробблинг last.fm"
        hint="нужны api key и secret приложения last.fm"
        right={<SettingsPill tone={fmBadge.tone}>{fmBadge.label}</SettingsPill>}
        bodyClassName="divide-y divide-border-subtle"
      >
        <SettingsRow
          title="включить"
          hint="трек засчитывается после половины или 4 минут"
          disabled={!lastfm.session}
          right={
            <SettingsToggle
              checked={lastfm.enabled}
              label="переключить скробблинг last.fm"
              disabled={!lastfm.session}
              onChange={(next) => setLastfm({ enabled: next })}
            />
          }
        />

        {lastfm.session ? (
          <SettingsRow
            title="аккаунт"
            hint="сессия сохранена, повторное подтверждение не нужно"
            right={
              <button type="button" className={LINK_CLASS} onClick={disconnectLastfm}>
                отключить
              </button>
            }
          />
        ) : (
          <div className="px-5 py-3.5">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm text-text-primary">приложение last.fm</span>
              <button
                type="button"
                className={LINK_CLASS}
                onClick={() => openUrl('https://www.last.fm/api/account/create')}
              >
                создать api key
              </button>
            </div>

            <div className="mt-2 flex flex-col gap-2">
              <input
                type="text"
                value={lastfm.key}
                spellCheck={false}
                placeholder="api key"
                className={FIELD_CLASS}
                onChange={(event) => setLastfm({ key: event.target.value })}
              />
              <input
                type="text"
                value={lastfm.secret}
                spellCheck={false}
                placeholder="shared secret"
                className={FIELD_CLASS}
                onChange={(event) => setLastfm({ secret: event.target.value })}
              />
            </div>

            <button
              type="button"
              className={`${LINK_CLASS} mt-2 w-full`}
              disabled={connecting || !lastfm.key.trim() || !lastfm.secret.trim()}
              onClick={connectLastfm}
            >
              {connecting ? 'ждём подтверждения в браузере' : 'подключить'}
            </button>
            {connectError && <p className="mt-2 text-xs text-red-400">{connectError}</p>}
          </div>
        )}
      </SettingsCard>

      <SettingsCard
        icon="libre-fm"
        title="скробблинг libre.fm"
        hint="бесплатный аналог last.fm, api key не нужен"
        right={<SettingsPill tone={lfBadge.tone}>{lfBadge.label}</SettingsPill>}
        bodyClassName="divide-y divide-border-subtle"
      >
        <SettingsRow
          title="включить"
          hint="трек засчитывается после половины или 4 минут"
          disabled={!librefm.session}
          right={
            <SettingsToggle
              checked={librefm.enabled}
              label="переключить скробблинг libre.fm"
              disabled={!librefm.session}
              onChange={(next) => setLibrefm({ enabled: next })}
            />
          }
        />

        {librefm.session ? (
          <SettingsRow
            title="аккаунт"
            hint="сессия сохранена, повторное подтверждение не нужно"
            right={
              <button type="button" className={LINK_CLASS} onClick={disconnectLibrefm}>
                отключить
              </button>
            }
          />
        ) : (
          <div className="px-5 py-3.5">
            <button
              type="button"
              className={`${LINK_CLASS} w-full`}
              disabled={librefmConnecting}
              onClick={connectLibrefm}
            >
              {librefmConnecting ? 'ждём подтверждения в браузере' : 'подключить'}
            </button>
            {librefmError && <p className="mt-2 text-xs text-red-400">{librefmError}</p>}
          </div>
        )}
      </SettingsCard>

      <SettingsCard
        icon="maloja"
        title="скробблинг maloja"
        hint="свой сервер maloja и его api key"
        right={<SettingsPill tone={mjBadge.tone}>{mjBadge.label}</SettingsPill>}
        bodyClassName="divide-y divide-border-subtle"
      >
        <SettingsRow
          title="включить"
          hint="трек засчитывается после половины или 4 минут"
          disabled={!maloja.key}
          right={
            <SettingsToggle
              checked={maloja.enabled}
              label="переключить скробблинг maloja"
              disabled={!maloja.key}
              onChange={(next) => setMaloja({ enabled: next })}
            />
          }
        />

        {maloja.key ? (
          <SettingsRow
            title="сервер"
            hint={maloja.name || maloja.server}
            right={
              <button type="button" className={LINK_CLASS} onClick={disconnectMaloja}>
                отключить
              </button>
            }
          />
        ) : (
          <div className="px-5 py-3.5">
            <div className="flex flex-col gap-2">
              <input
                type="text"
                value={maloja.server}
                spellCheck={false}
                placeholder="адрес сервера, например https://maloja.example.com"
                className={FIELD_CLASS}
                onChange={(event) => setMaloja({ server: event.target.value })}
              />
              <input
                type="text"
                value={maloja.key}
                spellCheck={false}
                placeholder="api key сервера"
                className={FIELD_CLASS}
                onChange={(event) => setMaloja({ key: event.target.value })}
              />
            </div>

            <button
              type="button"
              className={`${LINK_CLASS} mt-2 w-full`}
              disabled={malojaConnecting || !maloja.server.trim() || !maloja.key.trim()}
              onClick={connectMaloja}
            >
              {malojaConnecting ? 'проверяю ключ' : 'подключить'}
            </button>
            {malojaError && <p className="mt-2 text-xs text-red-400">{malojaError}</p>}
          </div>
        )}
      </SettingsCard>

      <SettingsCard
        icon="app-window"
        title="система"
        hint="поведение приложения вместе с windows"
        bodyClassName="divide-y divide-border-subtle"
      >
        <SettingsRow
          title="автозапуск"
          hint="открывать aether при входе в систему"
          right={
            <SettingsToggle
              checked={autostart === true}
              label="переключить автозапуск"
              disabled={autostart === null || autostartBusy}
              onChange={(next) => void toggleAutostart(next)}
            />
          }
        />
        <SettingsRow
          title="не давать системе засыпать"
          hint="система не уходит в сон, пока играет музыка"
          right={<SettingsPill tone="muted">автоматически</SettingsPill>}
        />
      </SettingsCard>

      {scrobbleError && (
        <p
          className={`break-words rounded-xl border border-border-subtle px-4 py-3 text-xs text-red-400 ${
            cleanBg ? 'bg-bg-card' : 'bg-bg-primary/40'
          }`}
        >
          {scrobbleError}
        </p>
      )}
    </div>
  );
}
