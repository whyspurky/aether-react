import { invoke } from '@tauri-apps/api/core';
import type { TrackSource } from '@store/types';

export interface AuthUser {
  id: number;
  username: string;
  permalink: string;
  avatarUrl: string | null;
}

export interface AuthStatus {
  source: TrackSource;
  loggedIn: boolean;
  user: AuthUser | null;
  // парный client_id из сессии входа, у yt music его нет
  clientId: string | null;
  // токен есть, но сервис его больше не принимает
  sessionAlive: boolean;
}

export const authApi = {
  // пустая строка возвращает встроенный client_id
  authSetClientId: async (clientId: string): Promise<void> => {
    await invoke('auth_set_client_id', { clientId: clientId.trim() || null });
  },

  // живая проверка ключа запросом к api-v2, кидает текст ошибки от бэка
  authCheckClientId: async (clientId: string): Promise<void> => {
    await invoke('auth_check_client_id', { clientId: clientId.trim() });
  },

  authLoginStart: async (source: TrackSource = 'soundcloud'): Promise<void> => {
    await invoke('auth_login_start', { source });
  },

  // вход через отдельный edge/chrome с pac встроенного обхода, только в режиме builtin
  authBrowserLoginStart: async (): Promise<{ browser: string; cdp_port: number }> => {
    return await invoke('browser_login_start');
  },

  authBrowserLoginPoll: async (): Promise<{
    status: 'pending' | 'ok' | 'closed' | 'expired' | 'error' | 'idle';
    username: string | null;
    detail: string;
  }> => {
    return await invoke('browser_login_poll');
  },

  authBrowserLoginCancel: async (): Promise<void> => {
    await invoke('browser_login_cancel');
  },

  // импорт oauth_token из локального firefox/zen/librewolf (cookies.sqlite)
  authBrowserImportFirefox: async (): Promise<{
    status: 'pending' | 'ok' | 'closed' | 'expired' | 'error' | 'idle';
    username: string | null;
    detail: string;
  }> => {
    return await invoke('browser_import_firefox_cookie');
  },

  authStatus: async (source: TrackSource = 'soundcloud'): Promise<AuthStatus> => {
    return await invoke('auth_status', { source });
  },

  // живая проверка сессии, троттлинг 30 секунд на бэке
  authCheckSession: async (source: TrackSource = 'soundcloud'): Promise<AuthStatus> => {
    return await invoke('auth_check_session', { source });
  },

  authLogout: async (source: TrackSource = 'soundcloud'): Promise<void> => {
    await invoke('auth_logout', { source });
  },

  // cookie-путь youtube music: cookies.txt или строка name=value
  authImportCookies: async (data: string, source: TrackSource = 'ytmusic'): Promise<AuthStatus> => {
    return await invoke('auth_import_cookies', { source, data });
  },
};
