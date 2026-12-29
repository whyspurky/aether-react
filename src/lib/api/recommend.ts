import { invokeCmdStrict } from './client';
import { parseList, trackSchema } from './schemas';
import type { Track } from '@store/types';

export type RecIntent = 'wave' | 'related' | 'popular';

// сколько места отдать незнакомым артистам
export type RecDiscovery = 'familiar' | 'balanced' | 'fresh';

// бакеты подбора: волна это не один список, а смесь с заданными долями
export type RecBucket = 'wave' | 'same_artist' | 'adjacent' | 'same_vibe' | 'fresh' | 'other';

export interface RecWeightedId {
  id: number;
  w: number;
}

export interface RecWeightedName {
  name: string;
  w: number;
}

export interface RecRequest {
  intent: RecIntent;
  limit?: number;
  discovery?: RecDiscovery;
  // стиль волны: жанр из вкуса, сужает подбор до одной темы
  style?: string | null;
  seedArtists?: RecWeightedId[];
  seedTracks?: RecWeightedId[];
  genres?: RecWeightedName[];
  exclude?: number[];
  dislikedArtists?: number[];
  heardArtists?: number[];
  negRate?: number;
  salt?: number;
}

export interface RecSection {
  id: RecBucket;
  trackIds: number[];
}

export interface RecResult {
  tracks: Track[];
  sections: RecSection[];
  sources: Record<string, number>;
}

export interface MixRequest {
  seedArtists?: RecWeightedId[];
  exclude?: number[];
  dislikedArtists?: number[];
  // локальная дата: миксы меняются раз в день и стабильны внутри дня
  day?: string;
  limit?: number;
}

export interface Mix {
  id: string;
  title: string;
  subtitle: string;
  tracks: Track[];
}

export interface MixResult {
  mixes: Mix[];
  day: string;
}

const BUCKETS: RecBucket[] = ['wave', 'same_artist', 'adjacent', 'same_vibe', 'fresh', 'other'];

export function parseSections(raw: unknown): RecSection[] {
  if (!Array.isArray(raw)) return [];
  const out: RecSection[] = [];
  for (const item of raw) {
    const id = BUCKETS.find((bucket) => bucket === item?.id);
    if (!id) continue;
    const ids = Array.isArray(item?.trackIds)
      ? item.trackIds.filter((value: unknown): value is number => Number.isFinite(value))
      : [];
    if (ids.length) out.push({ id, trackIds: ids });
  }
  return out;
}

export const recommendApi = {
  getRecommendations: async (request: RecRequest): Promise<RecResult> => {
    const data = await invokeCmdStrict<any>('get_recommendations', { request });
    return {
      tracks: parseList(trackSchema, data?.collection),
      sections: parseSections(data?.sections),
      sources: data?.sources || {},
    };
  },

  getMixes: async (request: MixRequest): Promise<MixResult> => {
    const data = await invokeCmdStrict<any>('get_mixes', { request });
    const raw = Array.isArray(data?.mixes) ? data.mixes : [];
    const mixes: Mix[] = [];
    for (const item of raw) {
      if (typeof item?.id !== 'string' || !Array.isArray(item?.collection)) continue;
      const tracks = parseList(trackSchema, item.collection);
      if (!tracks.length) continue;
      mixes.push({
        id: item.id,
        title: typeof item.title === 'string' ? item.title : '',
        subtitle: typeof item.subtitle === 'string' ? item.subtitle : '',
        tracks,
      });
    }
    return { mixes, day: typeof data?.day === 'string' ? data.day : '' };
  },
};
