import { playerApi } from './player';
import { recommendApi } from './recommend';
import { soundcloudApi } from './soundcloud';
import { ytmusicApi } from './ytmusic';
import { proxyApi } from './proxy';
import { zapretApi } from './zapret';
import { globalBindsApi } from './globalBinds';
import { trackCacheApi } from './trackCache';
import { availabilityApi } from './availability';
import { authApi } from './auth';
import { libraryApi } from './library';
import { appearanceApi } from './appearance';
import { coverCacheApi } from './coverCache';
import { systemApi } from './system';
import { diagnosticsApi } from './diagnostics';
import { lyricsApi } from './lyrics';
import { importApi } from './import';
import { listeningApi } from './listening';

export const api = {
  ...playerApi,
  ...recommendApi,
  ...soundcloudApi,
  ...ytmusicApi,
  ...proxyApi,
  ...zapretApi,
  ...globalBindsApi,
  ...trackCacheApi,
  ...availabilityApi,
  ...authApi,
  ...libraryApi,
  ...appearanceApi,
  ...coverCacheApi,
  ...systemApi,
  ...diagnosticsApi,
  ...lyricsApi,
  ...importApi,
  ...listeningApi,
};

if (import.meta.env.DEV && typeof window !== 'undefined') {
  (window as any).api = api;
}

export type {
  CopyAvailabilityHint,
  CopyAvailabilityInput,
  StreamAvailabilityHint,
  StreamAvailabilityPeek,
} from './availability';