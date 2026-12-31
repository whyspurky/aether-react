import { invokeCmd } from './client';

// метаданные трека для smtc: play/pause, позицию и длительность rust берёт из движка сам
export interface SmtcTrackMeta {
  id: number;
  title: string;
  artist: string;
  coverUrl: string | null;
  durationMs: number;
}

export const smtcApi = {
  setTrack: async (track: SmtcTrackMeta | null): Promise<void> => {
    await invokeCmd('smtc_set_track', { track });
  },
};
