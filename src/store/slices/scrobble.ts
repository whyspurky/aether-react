import type { SliceCreator } from './root';

// listenbrainz и libre.fm живут на сессии, last.fm и maloja на своих ключах
export interface ListenbrainzSettings {
  enabled: boolean;
  token: string;
  userName: string;
}

export interface LastfmSettings {
  enabled: boolean;
  key: string;
  secret: string;
  session: string;
  name: string;
}

export interface LibrefmSettings {
  enabled: boolean;
  session: string;
  name: string;
}

export interface MalojaSettings {
  enabled: boolean;
  server: string;
  key: string;
  name: string;
}

export interface ScrobbleSettings {
  listenbrainz: ListenbrainzSettings;
  lastfm: LastfmSettings;
  librefm: LibrefmSettings;
  maloja: MalojaSettings;
}

export const SCROBBLE_DEFAULTS: ScrobbleSettings = {
  listenbrainz: { enabled: false, token: '', userName: '' },
  lastfm: { enabled: false, key: '', secret: '', session: '', name: '' },
  librefm: { enabled: false, session: '', name: '' },
  maloja: { enabled: false, server: '', key: '', name: '' },
};

export const normalizeScrobble = (value: unknown): ScrobbleSettings => {
  const raw = (value ?? {}) as Record<string, any>;
  // старый плоский вид: enabled/token/userName на верхнем уровне
  const lbRaw =
    raw.listenbrainz ??
    (raw.token !== undefined || raw.userName !== undefined
      ? { enabled: raw.enabled, token: raw.token, userName: raw.userName }
      : {});
  const fmRaw = raw.lastfm ?? {};
  const lfRaw = raw.librefm ?? {};
  const mjRaw = raw.maloja ?? {};

  return {
    listenbrainz: {
      enabled: Boolean(lbRaw.enabled),
      token: typeof lbRaw.token === 'string' ? lbRaw.token : '',
      userName: typeof lbRaw.userName === 'string' ? lbRaw.userName : '',
    },
    lastfm: {
      enabled: Boolean(fmRaw.enabled),
      key: typeof fmRaw.key === 'string' ? fmRaw.key : '',
      secret: typeof fmRaw.secret === 'string' ? fmRaw.secret : '',
      session: typeof fmRaw.session === 'string' ? fmRaw.session : '',
      name: typeof fmRaw.name === 'string' ? fmRaw.name : '',
    },
    librefm: {
      enabled: Boolean(lfRaw.enabled),
      session: typeof lfRaw.session === 'string' ? lfRaw.session : '',
      name: typeof lfRaw.name === 'string' ? lfRaw.name : '',
    },
    maloja: {
      enabled: Boolean(mjRaw.enabled),
      server: typeof mjRaw.server === 'string' ? mjRaw.server : '',
      key: typeof mjRaw.key === 'string' ? mjRaw.key : '',
      name: typeof mjRaw.name === 'string' ? mjRaw.name : '',
    },
  };
};

export interface ScrobbleSlice {
  scrobble: ScrobbleSettings;
  setListenbrainz: (patch: Partial<ListenbrainzSettings>) => void;
  setLastfm: (patch: Partial<LastfmSettings>) => void;
  setLibrefm: (patch: Partial<LibrefmSettings>) => void;
  setMaloja: (patch: Partial<MalojaSettings>) => void;
}

export const createScrobbleSlice: SliceCreator<ScrobbleSlice> = (set) => ({
  scrobble: {
    listenbrainz: { ...SCROBBLE_DEFAULTS.listenbrainz },
    lastfm: { ...SCROBBLE_DEFAULTS.lastfm },
    librefm: { ...SCROBBLE_DEFAULTS.librefm },
    maloja: { ...SCROBBLE_DEFAULTS.maloja },
  },
  setListenbrainz: (patch) =>
    set((s) => ({
      scrobble: {
        ...s.scrobble,
        listenbrainz: { ...s.scrobble.listenbrainz, ...patch },
      },
    })),
  setLastfm: (patch) =>
    set((s) => ({
      scrobble: { ...s.scrobble, lastfm: { ...s.scrobble.lastfm, ...patch } },
    })),
  setLibrefm: (patch) =>
    set((s) => ({
      scrobble: { ...s.scrobble, librefm: { ...s.scrobble.librefm, ...patch } },
    })),
  setMaloja: (patch) =>
    set((s) => ({
      scrobble: { ...s.scrobble, maloja: { ...s.scrobble.maloja, ...patch } },
    })),
});
