import { TrackList } from '../track/TrackList';
import { useStore } from '@store/store';
import type { Track } from '@store/types';

interface Props {
  tracks: Track[];
  // свой скроллер страницы; без него список скроллит сам
  scrollRef?: React.RefObject<HTMLDivElement | null>;
  onRemove: (trackId: number) => void;
}

export function PlayerQueue({ tracks, scrollRef, onRemove }: Props) {
  const currentIndex = useStore((s) => s.queue.currentIndex);
  if (!tracks.length) return null;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="flex items-center justify-between mb-3 flex-shrink-0">
        <h3 className="text-sm font-medium text-text-tertiary tracking-wider">
          очередь - {tracks.length} треков
        </h3>
      </div>
      <div className="flex-1 min-h-0">
        <TrackList
          tracks={tracks}
          virtualize
          scrollRef={scrollRef}
          showQueueButton
          queue
          queueIndex={currentIndex}
          onRemove={(track) => onRemove(track.id)}
        />
      </div>
    </div>
  );
}
