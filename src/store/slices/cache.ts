import type { SliceCreator } from './root';
import type { ArtistTab, ArtistTracksSort } from '../types';

// данные страниц живут в react query: здесь только ui состояние,
// которое должно переживать переход между страницами

export interface ArtistUiEntry {
  tab: ArtistTab;
  tracksSort: ArtistTracksSort;
  scrollTopByTab: Partial<Record<ArtistTab, number>>;
}

export const createEmptyArtistEntry = (): ArtistUiEntry => ({
  tab: 'overview',
  tracksSort: 'popular',
  scrollTopByTab: {},
});

export type SearchFilter = 'tracks' | 'artists' | 'playlists' | 'albums';
export type SearchSource = 'soundcloud' | 'ytmusic';

export interface CacheSlice {
  artistPage: {
    cache: Record<string, ArtistUiEntry>;
  };
  searchPage: {
    query: string;
    filter: SearchFilter;
    source: SearchSource;
    scrollTop: number;
  };
  setArtistCache: (id: string, data: Partial<ArtistUiEntry>) => void;
  setSearchPage: (patch: Partial<CacheSlice['searchPage']>) => void;
  resetSearchPage: () => void;
}

const ARTIST_UI_LIMIT = 6;

const initialSearchPage: CacheSlice['searchPage'] = {
  query: '',
  filter: 'tracks',
  source: 'soundcloud',
  scrollTop: 0,
};

// старые записи вытесняем: иначе состояние артистов растет без предела
function trimOldest<T>(cache: Record<string, T>, limit: number): Record<string, T> {
  const keys = Object.keys(cache);
  if (keys.length <= limit) return cache;
  const next: Record<string, T> = {};
  for (const key of keys.slice(keys.length - limit)) next[key] = cache[key];
  return next;
}

export const createCacheSlice: SliceCreator<CacheSlice> = (set, _get) => ({
  artistPage: {
    cache: {},
  },

  searchPage: { ...initialSearchPage },

  setArtistCache: (id: string, data: Partial<ArtistUiEntry>) =>
    set((s) => ({
      artistPage: {
        cache: trimOldest(
          {
            ...s.artistPage.cache,
            [id]: { ...(s.artistPage.cache[id] ?? createEmptyArtistEntry()), ...data },
          },
          ARTIST_UI_LIMIT
        ),
      },
    })),

  setSearchPage: (patch: Partial<CacheSlice['searchPage']>) =>
    set((s) => ({ searchPage: { ...s.searchPage, ...patch } })),

  resetSearchPage: () => set({ searchPage: { ...initialSearchPage } }),
});
