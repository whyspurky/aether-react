import type { SliceCreator } from './root';
import type { TrackSource } from '../types';

export interface AuthUser {
  id: number;
  username: string;
  permalink: string;
  avatarUrl: string | null;
}

export interface PlatformAuth {
  loggedIn: boolean;
  user: AuthUser | null;
  // токен есть, но сервис его больше не принимает
  sessionAlive: boolean;
  // свой client_id, пустая строка значит встроенный (только soundcloud)
  clientId: string;
}

export interface AuthSlice {
  auth: Record<TrackSource, PlatformAuth>;
  setAuthClientId: (clientId: string) => void;
  setAuthStatus: (
    source: TrackSource,
    status: {
      loggedIn: boolean;
      user: AuthUser | null;
      clientId?: string | null;
      sessionAlive?: boolean;
    }
  ) => void;
}

export const initialAuthState: Record<TrackSource, PlatformAuth> = {
  soundcloud: { loggedIn: false, user: null, sessionAlive: true, clientId: '' },
  ytmusic: { loggedIn: false, user: null, sessionAlive: true, clientId: '' },
};

export const createAuthSlice: SliceCreator<AuthSlice> = (set, _get) => ({
  auth: initialAuthState,

  setAuthClientId: (clientId: string) =>
    set((s) => ({
      auth: { ...s.auth, soundcloud: { ...s.auth.soundcloud, clientId } },
    })),

  setAuthStatus: (source, status) =>
    set((s) => ({
      auth: {
        ...s.auth,
        [source]: {
          ...s.auth[source],
          loggedIn: status.loggedIn,
          user: status.user,
          sessionAlive: status.sessionAlive ?? true,
          // парный id из аккаунта сразу показываем в поле
          clientId: status.clientId ?? s.auth[source].clientId,
        },
      },
    })),
});
