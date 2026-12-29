import type { SliceCreator } from './root';
import type { Track } from '../types';
import type { Mix, RecSection } from '@lib/api/recommend';
import { api } from '@lib/api';
import {
  buildRecRequest,
  dedupeIds,
  heardWindow,
  localDay,
  mixSeeds,
  negRateOf,
  profileSeeds,
} from '@lib/recs';
import { hasProfileSeeds } from './profile';

export interface RecBlock {
  tracks: Track[];
  buffer: Track[];
  // разбивка на бакеты подбора: волна это смесь, а не один список
  sections: RecSection[];
  loadedAt: number;
  profileVersion: number;
  loading: boolean;
  error: string | null;
}

export interface MixBlock {
  mixes: Mix[];
  // миксы живут один день: по этой дате фронт понимает, что пора пересобрать
  day: string;
  loadedAt: number;
  loading: boolean;
  error: string | null;
}

export interface RecsSlice {
  recs: {
    wave: RecBlock;
    mixes: MixBlock;
    // отказы в текущей сессии: по их доле считается negRate для бэкенда
    feedback: { dropped: number; shown: number };
  };
  loadWave: (force?: boolean) => Promise<void>;
  dropWaveTrack: (trackId: number) => Promise<void>;
  loadMixes: (force?: boolean) => Promise<void>;
  resetRecs: () => void;
}

const WAVE_LIMIT = 36;
const WAVE_VISIBLE = 20;
const WAVE_MIN = 12;
const WAVE_TTL = 30 * 60 * 1000;
const WAVE_REFRESH_EVENTS = 10;

const MIX_LIMIT = 16;
const MIX_TTL = 24 * 60 * 60 * 1000;
// миксы не должны повторять то, что играло на этой неделе, но и прятать всю
// историю в них нельзя: иначе от топ-артистов останутся рожки да ножки
const MIX_RECENT_MS = 7 * 86_400_000;

const emptyBlock = (): RecBlock => ({
  tracks: [],
  buffer: [],
  sections: [],
  loadedAt: 0,
  profileVersion: 0,
  loading: false,
  error: null,
});

const emptyMixes = (): MixBlock => ({
  mixes: [],
  day: '',
  loadedAt: 0,
  loading: false,
  error: null,
});

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'не удалось загрузить';
}

export const createRecsSlice: SliceCreator<RecsSlice> = (set, get) => ({
  recs: {
    wave: emptyBlock(),
    mixes: emptyMixes(),
    feedback: { dropped: 0, shown: 0 },
  },

  loadWave: async (force = false) => {
    const state = get();
    const { wave } = state.recs;
    if (wave.loading) return;
    // без истории и избранного волну не из чего строить: карточку фронт не показывает
    if (!hasProfileSeeds(state.profile)) return;

    const fresh = wave.tracks.length > 0 && Date.now() - wave.loadedAt < WAVE_TTL;
    const changed = state.profile.version - wave.profileVersion >= WAVE_REFRESH_EVENTS;
    if (!force && fresh && !changed) return;

    set((s) => ({ recs: { ...s.recs, wave: { ...s.recs.wave, loading: true, error: null } } }));

    try {
      const seeds = profileSeeds(state.profile);
      // дизлайки идут первыми: список exclude обрезается, а их терять нельзя
      const exclude = dedupeIds([
        ...state.profile.dislikedTracks,
        ...state.queue.tracks.map((track) => track.id),
        ...heardWindow(state.profile),
        ...wave.tracks.map((track) => track.id),
      ]);
      const result = await api.getRecommendations(
        buildRecRequest({
          intent: 'wave',
          limit: WAVE_LIMIT,
          seeds,
          exclude,
          dislikedArtists: state.profile.dislikedArtists,
          discovery: state.player.discovery,
          style: state.player.waveStyle,
          negRate: negRateOf(state.recs.feedback),
          salt: Date.now(),
        })
      );
      set((s) => ({
        recs: {
          ...s.recs,
          wave: {
            tracks: result.tracks.slice(0, WAVE_VISIBLE),
            buffer: result.tracks.slice(WAVE_VISIBLE),
            sections: result.sections,
            loadedAt: Date.now(),
            profileVersion: state.profile.version,
            loading: false,
            error: null,
          },
          feedback: {
            dropped: s.recs.feedback.dropped,
            shown: s.recs.feedback.shown + result.tracks.length,
          },
        },
      }));
    } catch (error) {
      set((s) => ({
        recs: { ...s.recs, wave: { ...s.recs.wave, loading: false, error: messageOf(error) } },
      }));
    }
  },

  dropWaveTrack: async (trackId: number) => {
    const { wave } = get().recs;
    const track = wave.tracks.find((item) => item.id === trackId);
    if (track) get().recordDislike(track);

    const rest = wave.tracks.filter((item) => item.id !== trackId);
    const buffer = [...wave.buffer];
    const next = buffer.shift();
    const tracks = next ? [...rest, next] : rest;

    set((s) => ({
      recs: {
        ...s.recs,
        wave: {
          ...s.recs.wave,
          tracks,
          buffer,
          sections: s.recs.wave.sections
            .map((section) => ({
              ...section,
              trackIds: section.trackIds.filter((id) => id !== trackId),
            }))
            .filter((section) => section.trackIds.length > 0),
        },
        feedback: { ...s.recs.feedback, dropped: s.recs.feedback.dropped + 1 },
      },
    }));

    if (tracks.length < WAVE_MIN) await get().loadWave(true);
  },

  loadMixes: async (force = false) => {
    const state = get();
    const { mixes } = state.recs;
    if (mixes.loading) return;
    if (!hasProfileSeeds(state.profile)) return;

    const day = localDay();
    const fresh = mixes.mixes.length > 0 && mixes.day === day && Date.now() - mixes.loadedAt < MIX_TTL;
    if (!force && fresh) return;

    set((s) => ({ recs: { ...s.recs, mixes: { ...s.recs.mixes, loading: true, error: null } } }));

    try {
      const result = await api.getMixes({
        seedArtists: mixSeeds(state.profile),
        exclude: dedupeIds([
          ...state.profile.dislikedTracks,
          ...state.queue.tracks.map((track) => track.id),
          ...heardWindow(state.profile, Date.now(), MIX_RECENT_MS),
        ]),
        dislikedArtists: state.profile.dislikedArtists,
        day,
        limit: MIX_LIMIT,
      });
      set((s) => ({
        recs: {
          ...s.recs,
          mixes: {
            mixes: result.mixes,
            day: result.day || day,
            loadedAt: Date.now(),
            loading: false,
            error: null,
          },
        },
      }));
    } catch (error) {
      set((s) => ({
        recs: { ...s.recs, mixes: { ...s.recs.mixes, loading: false, error: messageOf(error) } },
      }));
    }
  },

  resetRecs: () =>
    set({ recs: { wave: emptyBlock(), mixes: emptyMixes(), feedback: { dropped: 0, shown: 0 } } }),
});
