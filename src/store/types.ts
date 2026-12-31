export interface UserVisual {
  visual_url?: string;
}

// источник трека: новый сервис добавляется сюда и в свой модуль api
export type TrackSource = 'soundcloud' | 'ytmusic';

export interface UserVisuals {
  enabled?: boolean;
  visuals?: UserVisual[];
}

export interface User {
  id: number;
  username: string;
  full_name?: string;
  first_name?: string;
  last_name?: string;
  permalink?: string;
  permalink_url?: string;
  avatar_url?: string;
  description?: string;
  followers_count?: number;
  followings_count?: number;
  track_count?: number;
  reposts_count?: number;
  likes_count?: number;
  playlist_count?: number;
  comments_count?: number;
  verified?: boolean;
  city?: string;
  country_code?: string;
  created_at?: string;
  last_modified?: string;
  web_profiles?: string[];
  visuals?: UserVisuals;
  badges?: { kind?: string }[];
  station_permalink?: string;
}

export interface Track {
  id: number;
  title: string;
  permalink_url: string;
  duration: number;
  artwork_url?: string;
  // временно не используется в ui: поле приходит с бекенда и хранится в типе
  waveform_url?: string;
  user?: User;
  streamable?: boolean;
  access?: string;
  // ALLOW, MONETIZE, SNIP, BLOCK: от страны и подписки
  policy?: string;
  playback_count?: number;
  genre?: string;
  created_at?: string;
  // источник и внешний id: у yt music это video id, у soundcloud полей нет
  source?: TrackSource;
  external_id?: string;
}

export interface ScComment {
  id: number;
  body: string;
  created_at?: string;
  timestamp?: number;
  track_id?: number;
  user_id?: number;
  user?: User;
}

export interface SelectionItem {
  kind: 'playlist' | 'system-playlist';
  id?: number;
  urn?: string;
  title: string;
  description?: string;
  artwork_url?: string;
  permalink_url?: string;
  track_count?: number;
}

export interface SelectionShelf {
  urn: string;
  title: string;
  description?: string;
  items: SelectionItem[];
}

export interface SystemPlaylist {
  urn: string;
  title: string;
  description?: string;
  artwork_url?: string;
  permalink_url?: string;
  tracks: Track[];
}

export interface LyricLine {
  timeMs?: number | null;
  text: string;
}

export interface LyricsResult {
  trackKey: string;
  source: string;
  synced: boolean;
  instrumental: boolean;
  offsetMs: number;
  lines: LyricLine[];
  rawText?: string;
}

export interface PlaylistCoverCrop {
  zoom: number;
  // сдвиг кадра по осям от -1 до 1, где 1 это край при текущем зуме
  offsetX: number;
  offsetY: number;
}

export interface Playlist {
  id: string | number;
  name: string;
  // soundcloud возвращает title, локально используем name
  title?: string;
  tracks: Track[];
  artwork_url?: string;
  // обложка, которую пользователь поставил вручную: не зависит от верхнего трека
  customArtworkUrl?: string;
  // кадр своей обложки: зум и сдвиг, без него показывается центр
  coverCrop?: PlaylistCoverCrop;
  createdAt?: number;
  pinned?: boolean;
  // локальные правки после импорта: повторный импорт не должен их затирать
  dirty?: boolean;
  sourceId?: string | number;
  sourceTitle?: string;
  sourceUpdatedAt?: number;
  user?: User;
  track_count?: number;
  duration?: number;
  playlist_type?: 'playlist' | 'album' | 'ep' | 'single' | 'compilation';
  is_album?: boolean;
  release_date?: string;
  created_at?: string;
  permalink_url?: string;
  description?: string;
  genre?: string;
  label_name?: string;
  likes_count?: number;
  source?: TrackSource;
  external_id?: string;
}

export type ArtistTab =
  | 'overview'
  | 'tracks'
  | 'releases'
  | 'playlists'
  | 'reposts'
  | 'followers'
  | 'followings';

export type ArtistSectionKey =
  | 'popular'
  | 'tracks'
  | 'tracksPopular'
  | 'playlists'
  | 'reposts'
  | 'followers'
  | 'followings';

export type ArtistTracksSort = 'popular' | 'new';

export type ArtistSectionStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface ArtistSectionMeta {
  status: ArtistSectionStatus;
  error: string | null;
  hasMore: boolean;
  offset: number;
  // курсор api-v2 из next_href, у новых треков offset это не число
  cursor?: string | null;
}

export type AudioQuality = 'best' | 'high' | 'medium' | 'low';
export type TransitionMode = 'off' | 'gapless' | 'crossfade';
// точный замер громкости по всему треку или быстрый по трем окнам
export type NormalizationMode = 'accurate' | 'fast';

export type EqKind =
  | 'peaking'
  | 'lowShelf'
  | 'highShelf'
  | 'lowPass'
  | 'highPass'
  | 'notch'
  | 'bandPass';

export interface EqBand {
  id: number;
  enabled: boolean;
  kind: EqKind;
  freq: number;
  gainDb: number;
  q: number;
}

export interface EqSettings {
  enabled: boolean;
  preampDb: number;
  bands: EqBand[];
}

export interface AudioSettings {
  normalization: boolean;
  // цель нормализации по интегрированной громкости, LUFS
  normalizationTargetLufs: number;
  // точный замер по всему треку или быстрый по окнам
  normalizationMode: NormalizationMode;
  speed: number;
  // компенсация скорости копии-варианта: движок сам умножает speed на это число
  speedRatio: number;
  pitchSemitones: number;
  linked: boolean;
  transition: TransitionMode;
  crossfadeSecs: number;
  // сила бесшовности 1..5: насколько смело режется тишина по краям трека
  gaplessStrength: number;
}

// запись ленты: активность подписки, уже развернутая в трек или плейлист
export interface FeedItem {
  id: string;
  kind: 'track' | 'playlist';
  type: string;
  createdAt: string | null;
  reposter: string | null;
  track?: Track;
  playlist?: Playlist;
}

export interface StreamInfo {
  url: string;
  genre: string | null;
  playback_count: number | null;
  preset: string;
  protocol: string;
  bitrate: number | null;
  quality: AudioQuality;
  preview: boolean;
  // когда подписанный url протухнет, мс: null значит срока в ссылке нет
  expires_at_ms?: number | null;
}

export interface TrackCacheEntry {
  trackId: number;
  path: string;
  quality: AudioQuality;
  preset: string;
  bitrate: number | null;
  source: string;
  offline: boolean;
  size: number;
  durationMs: number | null;
  // в кэше 30-секундное превью, а не полный трек
  preview: boolean;
  // файл копии, которая лежит под id оригинала
  altTrackId?: number;
  // компенсация темпа копии: после перезапуска движок должен взять ее отсюда
  altSpeedRatio?: number;
  // копия с другой платформы: без источника и внешнего id ее не перекачать заново
  altSource?: TrackSource;
  altExternalId?: string;
  // скрытый прогрев режима потока: в статистике и списках не показывается
  hidden?: boolean;
}

export interface EnsureCachedResult {
  entry: TrackCacheEntry;
  stream: StreamInfo | null;
}

export interface CacheSizes {
  temp: number;
  offline: number;
}

export interface BulkCacheStatus {
  scope: string;
  phase: 'running' | 'done' | 'cancelled';
  total: number;
  done: number;
  failed: number;
  skipped: number;
}

export type ProxyMode = 'off' | 'builtin' | 'custom' | 'zapret';

export type CustomProxyType = 'socks5' | 'http' | 'https';

export interface CustomProxyConfig {
  type: CustomProxyType;
  host: string;
  port: number;
  username: string;
  password: string;
}