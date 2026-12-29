import type { SliceCreator } from './root';
export interface LikesSlice {
  likes: {
    // id треков, лайкнутых в аккаунте soundcloud, заполняется импортом
    ids: number[];
    loaded: boolean;
  };
  setLikes: (ids: number[]) => void;
}

export const initialLikesState = {
  ids: [] as number[],
  loaded: false,
};

export const createLikesSlice: SliceCreator<LikesSlice> = (set, _get) => ({
  likes: initialLikesState,

  setLikes: (ids: number[]) => set({ likes: { ids, loaded: true } }),
});
