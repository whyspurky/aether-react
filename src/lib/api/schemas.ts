import { z } from 'zod';

// схемы границы ipc: rust уже отдает урезанные объекты, но проверка нужна,
// чтобы расхождение контракта падало здесь, а не undefined в разметке

// null из json превращаем в undefined: в типах стора поля опциональные
const optString = z
  .string()
  .nullish()
  .transform((value) => value ?? undefined);
const optNumber = z
  .number()
  .nullish()
  .transform((value) => value ?? undefined);
const optBoolean = z
  .boolean()
  .nullish()
  .transform((value) => value ?? undefined);
const optSource = z.enum(['soundcloud', 'ytmusic']).optional();
// у ленты поля объявлены как string | null, а не опциональные
const nullString = z
  .string()
  .nullish()
  .transform((value) => value ?? null);

// в типах стора это объединение, неизвестное значение просто отбрасываем
const PLAYLIST_TYPES = ['album', 'compilation', 'ep', 'playlist', 'single'] as const;
const optPlaylistType = z
  .string()
  .nullish()
  .transform((value) =>
    value && (PLAYLIST_TYPES as readonly string[]).includes(value)
      ? (value as (typeof PLAYLIST_TYPES)[number])
      : undefined
  );

export const userSchema = z.object({
  id: z.number(),
  username: z.string().default(''),
  full_name: optString,
  permalink_url: optString,
  avatar_url: optString,
  verified: optBoolean,
  followers_count: optNumber,
  track_count: optNumber,
  reposts_count: optNumber,
  city: optString,
  country_code: optString,
  description: optString,
});

export const trackSchema = z.object({
  id: z.number(),
  title: z.string().default(''),
  permalink_url: z.string().default(''),
  duration: z.number().default(0),
  artwork_url: optString,
  // временно не используется в ui: поле остаётся в схеме
  waveform_url: optString,
  user: userSchema.optional(),
  streamable: optBoolean,
  access: optString,
  policy: optString,
  playback_count: optNumber,
  genre: optString,
  created_at: optString,
  source: optSource,
  external_id: optString,
});

export const playlistSchema = z.object({
  id: z.number(),
  title: z.string().default(''),
  // soundcloud присылает title, локальное имя плейлиста живет отдельно
  name: z.string().default(''),
  permalink_url: optString,
  artwork_url: optString,
  user: userSchema.optional(),
  track_count: optNumber,
  duration: optNumber,
  playlist_type: optPlaylistType,
  is_album: optBoolean,
  release_date: optString,
  created_at: optString,
  genre: optString,
  label_name: optString,
  likes_count: optNumber,
  source: optSource,
  external_id: optString,
  // вложенные треки тоже проверяем, но битый элемент не роняет плейлист
  tracks: z.array(z.unknown()).default([]).transform((items) => parseList(trackSchema, items)),
});

export const repostSchema = z.object({
  track: trackSchema.optional(),
  playlist: playlistSchema.optional(),
});

export const commentSchema = z.object({
  id: z.number(),
  body: z.string().default(''),
  created_at: optString,
  timestamp: optNumber,
  track_id: optNumber,
  user_id: optNumber,
  user: userSchema.optional(),
});

export const selectionItemSchema = z.object({
  kind: z.enum(['playlist', 'system-playlist']),
  id: optNumber,
  urn: optString,
  title: z.string(),
  description: optString,
  artwork_url: optString,
  permalink_url: optString,
  track_count: optNumber,
});

export const selectionShelfSchema = z.object({
  urn: z.string(),
  title: z.string(),
  description: optString,
  items: z.array(z.unknown()).default([]).transform((items) => parseList(selectionItemSchema, items)),
});

export const systemPlaylistSchema = z.object({
  urn: z.string(),
  title: z.string().default(''),
  description: optString,
  artwork_url: optString,
  permalink_url: optString,
  tracks: z.array(z.unknown()).default([]).transform((items) => parseList(trackSchema, items)),
});

export const feedItemSchema = z.object({
  id: z.string(),
  kind: z.enum(['track', 'playlist']),
  type: z.string().default(''),
  createdAt: nullString,
  reposter: nullString,
  track: trackSchema.optional(),
  playlist: playlistSchema.optional(),
});

// одна битая запись не должна ронять страницу: остальные остаются
export function parseList<T>(schema: z.ZodType<T>, items: unknown): T[] {
  if (!Array.isArray(items)) return [];
  const out: T[] = [];
  for (const item of items) {
    const parsed = schema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export function parseOne<T>(schema: z.ZodType<T>, value: unknown): T | null {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
