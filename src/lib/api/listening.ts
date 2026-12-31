import { invokeCmdStrict } from './client';

export interface ListeningEventInput {
  id: string;
  trackId: number;
  title: string;
  artist: string;
  artistId?: number;
  genre?: string;
  durationMs?: number;
  playedMs?: number;
  endReason?: string;
  context?: string;
  loopCount?: number;
  session?: string;
  origin?: string;
  startedAt: number;
}

export interface ListeningEvent {
  id: string;
  trackId: number;
  title: string;
  artist: string;
  artistId: number | null;
  genre: string;
  durationMs: number;
  playedMs: number;
  endReason: string;
  context: string;
  loopCount: number;
  session: string;
  origin: string;
  startedAt: number;
}

export interface ListeningSettings {
  paused: boolean;
  retentionDays: number;
}

export interface DayStat {
  day: string;
  startedMs: number;
  count: number;
  playedMs: number;
}

export interface TopTrack {
  trackId: number;
  title: string;
  artist: string;
  plays: number;
  playedMs: number;
}

export interface TopArtist {
  artistId: number | null;
  artist: string;
  plays: number;
  playedMs: number;
}

export interface ListeningStats {
  totalMs: number;
  totalPlays: number;
  uniqueTracks: number;
  uniqueArtists: number;
  days: DayStat[];
  hours: number[];
  topTracks: TopTrack[];
  topArtists: TopArtist[];
  forgotten: TopTrack[];
  currentStreak: number;
  longestStreak: number;
}

export interface TrackNote {
  trackId: number;
  note: string;
  updatedAt: number;
}

export interface SearchHistoryItem {
  id: number;
  query: string;
  kind: string;
  createdAt: number;
}

export const listeningApi = {
  listeningSettingsGet: async (): Promise<ListeningSettings> =>
    await invokeCmdStrict<ListeningSettings>('listening_settings_get'),
  listeningSettingsSet: async (
    paused: boolean,
    retentionDays: number
  ): Promise<ListeningSettings> =>
    await invokeCmdStrict<ListeningSettings>('listening_settings_set', { paused, retentionDays }),
  listeningUpsert: async (event: ListeningEventInput): Promise<boolean> =>
    await invokeCmdStrict<boolean>('listening_upsert', { event }),
  listeningEvents: async (fromMs?: number, toMs?: number): Promise<ListeningEvent[]> =>
    await invokeCmdStrict<ListeningEvent[]>('listening_events', { fromMs, toMs }),
  listeningDeleteRange: async (fromMs: number, toMs: number): Promise<number> =>
    await invokeCmdStrict<number>('listening_delete_range', { fromMs, toMs }),
  listeningStats: async (
    nowMs: number,
    days: number,
    tzOffsetMin: number
  ): Promise<ListeningStats> =>
    await invokeCmdStrict<ListeningStats>('listening_stats', { nowMs, days, tzOffsetMin }),
  trackNoteGet: async (trackId: number): Promise<TrackNote | null> =>
    await invokeCmdStrict<TrackNote | null>('track_note_get', { trackId }),
  trackNoteSet: async (trackId: number, note: string): Promise<TrackNote | null> =>
    await invokeCmdStrict<TrackNote | null>('track_note_set', { trackId, note }),
  trackNoteDelete: async (trackId: number): Promise<void> =>
    await invokeCmdStrict<void>('track_note_delete', { trackId }),
  searchHistoryAdd: async (query: string, kind: string): Promise<void> =>
    await invokeCmdStrict<void>('search_history_add', { query, kind }),
  searchHistoryList: async (): Promise<SearchHistoryItem[]> =>
    await invokeCmdStrict<SearchHistoryItem[]>('search_history_list'),
  searchHistoryDelete: async (id: number): Promise<void> =>
    await invokeCmdStrict<void>('search_history_delete', { id }),
  searchHistoryClear: async (kind?: string): Promise<void> =>
    await invokeCmdStrict<void>('search_history_clear', { kind }),
};
