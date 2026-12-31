// временно не используется в ui: обёртки сохранены, rust-команды лирики остаются
import { invokeCmdStrict } from './client';
import type { LyricsResult } from '@store/types';

export interface LyricsQuery {
  trackId: number;
  source: string;
  title: string;
  artist: string;
  album?: string;
  durationMs: number;
}

export interface LyricsUserSave {
  trackId: number;
  source: string;
  text: string;
  offsetMs: number;
}

// весь текст приходит из rust: webview не ходит на lrclib и не читает чужие cookie
export const lyricsApi = {
  lyricsGet: async (track: LyricsQuery): Promise<LyricsResult | null> => {
    return await invokeCmdStrict<LyricsResult | null>('lyrics_get', { track });
  },

  lyricsSaveUser: async (input: LyricsUserSave): Promise<void> => {
    await invokeCmdStrict<void>('lyrics_save_user', { input });
  },

  lyricsClearUser: async (trackId: number, source: string): Promise<void> => {
    await invokeCmdStrict<void>('lyrics_clear_user', { trackId, source });
  },
};
