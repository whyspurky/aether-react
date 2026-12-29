import { invokeCmd, invokeCmdStrict } from './client';

export interface ScrobbleTrackMeta {
  id: number;
  title: string;
  artist: string;
  durationMs: number;
}

export interface LastfmAccount {
  enabled: boolean;
  key: string;
  secret: string;
  session: string;
  name: string;
}

export interface LibrefmAccount {
  enabled: boolean;
  session: string;
  name: string;
}

export interface MalojaAccount {
  enabled: boolean;
  server: string;
  key: string;
  name: string;
}

export const scrobbleApi = {
  configure: async (config: unknown): Promise<void> => {
    await invokeCmd('scrobble_configure', { config });
  },

  setTrack: async (track: ScrobbleTrackMeta | null): Promise<void> => {
    await invokeCmd('scrobble_set_track', { track });
  },

  validateToken: async (token: string): Promise<string> => {
    return await invokeCmdStrict<string>('scrobble_validate_token', { token });
  },

  lastfmConnect: async (key: string, secret: string): Promise<LastfmAccount> => {
    return await invokeCmdStrict<LastfmAccount>('scrobble_lastfm_connect', { key, secret });
  },

  librefmConnect: async (): Promise<LibrefmAccount> => {
    return await invokeCmdStrict<LibrefmAccount>('scrobble_librefm_connect');
  },

  malojaConnect: async (server: string, key: string): Promise<MalojaAccount> => {
    return await invokeCmdStrict<MalojaAccount>('scrobble_maloja_connect', { server, key });
  },

  status: async (): Promise<string | null> => {
    return await invokeCmd<string>('scrobble_status');
  },
};
