import { invokeCmd } from './client';

// метаданные трека для discord presence: play/pause и позицию rust знает сам
export interface DiscordTrackMeta {
  id: number;
  title: string;
  artist: string;
  coverUrl: string | null;
  permalinkUrl: string | null;
  durationMs: number;
}

export const discordApi = {
  setConfig: async (enabled: boolean, showPaused: boolean, showButton: boolean): Promise<void> => {
    await invokeCmd('discord_set_config', { enabled, showPaused, showButton });
  },

  setTrack: async (track: DiscordTrackMeta | null): Promise<void> => {
    await invokeCmd('discord_set_track', { track });
  },

  status: async (): Promise<string | null> => {
    return await invokeCmd<string>('discord_status');
  },
};
