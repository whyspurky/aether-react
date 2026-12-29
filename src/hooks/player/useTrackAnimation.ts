import { useMemo } from 'react';
import type { Track } from '@store/types';
import { useDisplayTrack } from './useDisplayTrack';

interface Result {
  displayTrack: Track | null;
  displayCover: string | null;
  isTrackChanging: boolean;
}

// обложка как пришла от источника: размер под отрисовку считает Artwork
const getCover = (track: Track | null): string | null =>
  track?.artwork_url || track?.user?.avatar_url || null;

export function useTrackAnimation(currentTrack: Track | null): Result {
  const { displayTrack, isChanging } = useDisplayTrack(currentTrack);
  const displayCover = useMemo(() => getCover(displayTrack), [displayTrack]);

  return {
    displayTrack,
    displayCover,
    isTrackChanging: isChanging,
  };
}
