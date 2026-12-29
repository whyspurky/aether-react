import { describe, it, expect } from 'vitest';
import { createCacheSlice } from './cache';

// минимальный двойник zustand: set принимает объект или функцию от прошлого состояния
function makeSlice<T>(create: (set: any, get: any) => T) {
  let state = {} as any;
  const set = (partial: any) => {
    const patch = typeof partial === 'function' ? partial(state) : partial;
    state = { ...state, ...patch };
  };
  const get = () => state;
  state = { ...(create(set, get) as any) };
  return {
    get state(): T {
      return state as T;
    },
  };
}

describe('состояние страницы артиста', () => {
  it('держит не больше шести артистов, вытесняет самых старых', () => {
    const store = makeSlice(createCacheSlice);
    for (let i = 0; i < 8; i++) store.state.setArtistCache(`a${i}`, { tab: 'overview' });

    const keys = Object.keys(store.state.artistPage.cache);
    expect(keys).toHaveLength(6);
    expect(keys).not.toContain('a0');
    expect(keys).toContain('a7');
  });

  it('запоминает таб, сортировку и скролл отдельно от данных', () => {
    const store = makeSlice(createCacheSlice);
    store.state.setArtistCache('a1', { tab: 'tracks' });
    store.state.setArtistCache('a1', { tracksSort: 'new' });
    store.state.setArtistCache('a1', { scrollTopByTab: { tracks: 480 } });

    const entry = store.state.artistPage.cache['a1'];
    expect(entry.tab).toBe('tracks');
    expect(entry.tracksSort).toBe('new');
    expect(entry.scrollTopByTab.tracks).toBe(480);
  });
});

describe('состояние поиска', () => {
  it('сбрасывает запрос и фильтр', () => {
    const store = makeSlice(createCacheSlice);
    store.state.setSearchPage({ query: 'abc', filter: 'artists', scrollTop: 120 });
    store.state.resetSearchPage();

    expect(store.state.searchPage).toEqual({
      query: '',
      filter: 'tracks',
      source: 'soundcloud',
      scrollTop: 0,
    });
  });
});
