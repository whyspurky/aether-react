import type { SliceCreator } from './root';
import { api } from '@lib/api';
import { errorCode } from '@lib/api/client';
import type { PlaybackSync } from '@lib/api/player';
import {
  cachedAltId,
  durationMismatch,
  findAltUpload,
  findAltUploadWithin,
  forgetAltByAlt,
  isAltCrossSourceEnabled,
  isLocked,
  isNoStream,
  markNoStream,
  peekAltUpload,
  rememberAlt,
  speedRatioFor,
} from '@lib/altUpload';
import { isAltEnabled, isRejected, rememberSpeed } from '@lib/altUpload/state';
import { altOfOriginal, clearCacheAlias, setCacheAlias } from '@lib/cacheAlias';
import { copyAsTrack, peekStreamAvailability } from '@lib/streamAvailability';
import { prefetchNextTrack } from '@lib/prefetchNext';
import { dropPlayedTemp } from '@lib/tempCache';
import { getLivePosition, noteSeekSent, noteSeekSettled, setLivePosition } from '@lib/playbackPosition';
import { srcToUi, uiToSrc } from '@lib/timeline';
import type { RecDiscovery } from '@lib/api/recommend';
import { buildRecRequest, dedupeIds, dedupeWeighted, negRateOf, profileSeeds } from '@lib/recs';
import type { AudioQuality, Track, TrackCacheEntry } from '../types';

const QUEUE_MAX = 200;
const PRELOAD_REMAINING = 3;
const PRELOAD_LIMIT = 15;
const RADIO_LIMIT = 20;
// сколько битых подряд треков пропускаем, прежде чем сдаться
const MAX_SKIP_ERRORS = 6;
// поиск копии перед стартом не должен держать тишину дольше этого
const ALT_START_TIMEOUT_MS = 2500;
// догрузка не должна вешать конец очереди: сеть может думать минуту
const REC_TIMEOUT_MS = 6000;
const SKIP_THRESHOLD_MS = 30_000;
const RETRY_DELAY_MS = 1000;
// повторное открытие после обрыва ограничено: иначе битый поток перезапускается бесконечно
const MAX_STREAM_RECOVERIES = 2;
const streamRecovery: {
  audioId: number | null;
  attempts: number;
  inflight: Promise<boolean> | null;
} = { audioId: null, attempts: 0, inflight: null };
const PREV_RESTART_THRESHOLD = 3;
const VOLUME_RUST_THROTTLE_MS = 100;
// источники, которые продолжаются всегда: это и есть бесконечное радио
const AUTO_CONTINUE_SOURCES = new Set(['Моя Волна', 'радио']);
// копию ищем один раз на трек за сессию, иначе можно уйти в цепочку копий
const altTried = new Set<number>();
// копия вместо превью: если копия не заиграет, возвращаемся к превью оригинала
const previewFallback = new Map<
  number,
  { track: Track; tracks: Track[]; index: number; source: string }
>();

export interface TransitionPreview {
  track: Track;
  index: number;
  // секунды файла входящего: копия может быть длиннее или короче оригинала
  duration: number;
  fromTrack: Track;
  fromDuration: number;
  fromPosition: number;
  fadeSecs: number;
  startedAt: number;
  // id файла, который реально играет движок: копия может быть под видом оригинала
  audioTrackId?: number;
}

export interface PlayerSlice {
  queue: {
    tracks: Track[];
    currentIndex: number;
    source: string;
    originalTracks: Track[] | null;
  };
  player: {
    isPlaying: boolean;
    isLoading: boolean;
    // поток уже играет, но читатель ждет нужный кусок сети
    isBuffering: boolean;
    isAudioReady: boolean;
    currentTrack: Track | null;
    volume: number;
    shuffle: boolean;
    repeat: 'none' | 'all' | 'one';
    position: number;
    duration: number;
    pendingSeek: number | null;
    shuffleHistory: number[];
    autoAdvancePending: boolean;
    transitionPreview: TransitionPreview | null;
    // id трека, который реально загружен в движок: копия может играть под видом оригинала
    audioTrackId: number | null;
    // дописывать похожие после конца обычной очереди: волна и радио живут всегда
    autoplaySimilar: boolean;
    // сколько места в подборе отдано незнакомым артистам
    discovery: RecDiscovery;
    // выбранный стиль волны: жанр из вкуса, null значит авто
    waveStyle: string | null;
    // временно не используется в ui: лирика выключена по умолчанию, логика сохранена
    lyricsEnabled: boolean;
  };
  preload: {
    isPreloading: boolean;
  };

  addToQueue: (track: Track) => void;
  playNext: (track: Track) => void;
  removeFromQueue: (trackId: number) => void;
  reorderQueue: (from: number, to: number) => void;
  clearQueue: () => void;
  playTrack: (track: Track, tracks: Track[], index: number, source?: string, _errorDepth?: number, audioTrack?: Track) => Promise<void>;
  // поток умер на середине: переоткрыть с той же позиции, false когда попытки кончились
  recoverStream: (audioId: number) => Promise<boolean>;
  nextTrack: (manual?: boolean) => Promise<void>;
  prevTrack: (manual?: boolean) => Promise<void>;
  togglePlay: () => Promise<void>;
  setVolume: (volume: number, force?: boolean) => void;  setPosition: (position: number) => void;
  setShuffle: (shuffle: boolean) => void;
  setRepeat: (repeat: 'none' | 'all' | 'one') => void;
  setAutoAdvancePending: (pending: boolean) => void;
  setBuffering: (buffering: boolean) => void;
  setTransitionPreview: (preview: TransitionPreview | null) => void;
  setAutoplaySimilar: (value: boolean) => void;
  setDiscovery: (value: RecDiscovery) => void;
  setWaveStyle: (value: string | null) => void;
  setLyricsEnabled: (value: boolean) => void;
  startRadio: (track: Track) => Promise<void>;
  preloadMoreTracks: (force?: boolean) => Promise<boolean>;
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

// сеть может не ответить: дальше идем по запасному пути, а не ждем вечно
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('recommend timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function shuffleArray<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

interface QueueSetup {
  tracks: Track[];
  index: number;
  original: Track[] | null;
}

function computeQueue(
  track: Track,
  tracks: Track[],
  index: number,
  shuffleOn: boolean,
  isSameQueue: boolean,
): QueueSetup {
  if (!shuffleOn || isSameQueue) {
    return {
      tracks,
      index,
      original: shuffleOn ? tracks : null,
    };
  }

  const targetTrack = tracks[index] || track;
  const others = tracks.filter((t) => t.id !== targetTrack.id);
  return {
    tracks: [targetTrack, ...shuffleArray(others)],
    index: 0,
    original: tracks,
  };
}

function enrichTrack(track: Track, stream: { genre: string | null; playback_count: number | null }): Track {
  if (!stream.genre && stream.playback_count === null) return track;
  return {
    ...track,
    genre: stream.genre || undefined,
    playback_count: stream.playback_count ?? undefined,
  };
}

function shouldPreloadQueue(
  remaining: number,
  repeat: 'none' | 'all' | 'one',
  source: string,
  autoplaySimilar: boolean
): boolean {
  if (remaining > PRELOAD_REMAINING || repeat !== 'none') return false;
  return autoplaySimilar || AUTO_CONTINUE_SOURCES.has(source);
}

// очередь кончилась: продолжаем только волну, радио или при включенной настройке
function shouldContinueQueue(source: string, autoplaySimilar: boolean): boolean {
  return autoplaySimilar || AUTO_CONTINUE_SOURCES.has(source);
}

// длительность из api и из файла почти всегда расходятся на округление:
// в пределах 4 секунд или 4 процентов верим файлу, иначе берем большее,
// иначе полоса показывала бы 5 минут у трехминутного трека
function pickDuration(current: number, decoded: number, fromFile = false): number {
  if (!decoded) return current;
  if (!current) return decoded;
  // длительность распознана по самому файлу: она точнее метаданных, а копия
  // может быть короче оригинала. иначе полоса не доедет до конца и трек
  // оборвется на середине
  if (fromFile) return decoded;
  const diff = Math.abs(current - decoded);
  const ratio = diff / Math.max(current, decoded);
  if (diff <= 4 || ratio <= 0.04) return decoded;
  return Math.max(current, decoded);
}

// следующий трек по тем же правилам, что и nextTrack: повтор одного,
// заворот в конце при повторе всех, иначе следующий по очереди
export function nextQueueIndex(
  tracks: Track[],
  index: number,
  repeat: 'none' | 'all' | 'one'
): number | null {
  if (repeat === 'one') return tracks[index]?.id ? index : null;
  const next = index + 1;
  if (next < tracks.length) return next;
  return repeat === 'all' && tracks.length > 0 ? 0 : null;
}

interface QueuePrefetchState {
  queue: { tracks: Track[]; currentIndex: number };
  player: { repeat: 'none' | 'all' | 'one' };
  audio: { transition: string };
  offline: { quality: AudioQuality; entries?: Record<number, TrackCacheEntry> };
}

function queueNextTrackOf(state: Pick<QueuePrefetchState, 'queue' | 'player'>): Track | undefined {
  const index = nextQueueIndex(state.queue.tracks, state.queue.currentIndex, state.player.repeat);
  return index === null ? undefined : state.queue.tracks[index];
}

// очередь изменилась: старый прогрев отменяется, новый следующий греется сразу
function refreshNextPrefetch(
  prevNextId: number | undefined,
  state: QueuePrefetchState,
  getNow: () => QueuePrefetchState
) {
  const next = queueNextTrackOf(state);
  if ((next?.id ?? undefined) === prevNextId) return;
  // gapless-очередь движка не знает о стор-очереди: старый queued_next надо снять
  api.clearQueuedNext().catch(() => {});
  if (!next?.id) {
    api.prefetchCancelPending().catch(() => {});
    return;
  }
  void prefetchNextTrack(next, {
    quality: state.offline.quality,
    queueForTransition: state.audio.transition !== 'off',
    entries: state.offline.entries,
    shouldContinue: () => queueNextTrackOf(getNow())?.id === next.id,
  }).catch(() => {});
}

let lastVolumePush = 0;
let lastTogglePlayAt = 0;
let lastAutoNextAt = 0;
// номер запуска воспроизведения: старые запросы не должны перебивать новые
let playSeq = 0;
let volumeFlushTimer: number | null = null;
let pendingVolume: number | null = null;
let preloadInFlight: Promise<boolean> | null = null;
// к какому треку относится pendingSeek: чужой seek нельзя применять к новому
let pendingSeekTrack: number | null = null;

const TOGGLE_PLAY_DEBOUNCE_MS = 100;
const AUTO_NEXT_GUARD_MS = 800;
// сколько ждем ответ seek_audio и сколько держим полосу после него
const SEEK_RPC_TIMEOUT_MS = 8000;
const SEEK_SETTLE_MS = 250;

export const createPlayerSlice: SliceCreator<PlayerSlice> = (set, get) => ({
  queue: {
    tracks: [] as Track[],
    currentIndex: -1,
    source: '',
    originalTracks: null,
  },
  player: {
    isPlaying: false,
    isLoading: false,
    isBuffering: false,
    isAudioReady: false,
    currentTrack: null,
    volume: 80,
    shuffle: false,
    repeat: 'none' as const,
    position: 0,
    duration: 0,
    pendingSeek: null,
    shuffleHistory: [] as number[],
    autoAdvancePending: false,
    transitionPreview: null,
    audioTrackId: null,
    autoplaySimilar: true,
    discovery: 'balanced' as const,
    waveStyle: null,
    lyricsEnabled: false,
  },
  preload: {
    isPreloading: false,
  },

  addToQueue: (track: Track) => {
    const prevId = queueNextTrackOf(get())?.id;
    set((s) => {
      if (s.queue.tracks.some((t: Track) => t.id === track.id)) {
        return s;
      }
      return { queue: { ...s.queue, tracks: [...s.queue.tracks, track] } };
    });
    refreshNextPrefetch(prevId, get(), get);
  },


  playNext: (track: Track) => {
    const s = get();
    if (!s.queue.tracks.length) {
      void s.playTrack(track, [track], 0);
      return;
    }
    const prevId = queueNextTrackOf(s)?.id;

    // трек уже в очереди: переносим его, а не дублируем, иначе ключи строк ломаются
    const tracks = s.queue.tracks.filter((t: Track) => t.id !== track.id);
    const currentId = s.player.currentTrack?.id ?? s.queue.tracks[s.queue.currentIndex]?.id;
    // текущий трек следующим не ставим: он уже играет
    if (currentId === track.id) return;
    const currentIndex = currentId !== undefined ? tracks.findIndex((t) => t.id === currentId) : -1;
    const insertAt = currentIndex < 0 ? tracks.length : currentIndex + 1;
    tracks.splice(insertAt, 0, track);

    const original = s.queue.originalTracks;
    let originalTracks: Track[] | null = null;
    if (original) {
      originalTracks = original.filter((t: Track) => t.id !== track.id);
      const index = originalTracks.findIndex((t) => t.id === currentId);
      originalTracks.splice(index < 0 ? originalTracks.length : index + 1, 0, track);
    }

    set({
      queue: {
        ...s.queue,
        tracks,
        originalTracks,
        currentIndex:
          currentIndex < 0
            ? Math.max(0, Math.min(s.queue.currentIndex, tracks.length - 1))
            : currentIndex,
      },
    });
    refreshNextPrefetch(prevId, get(), get);
  },

  removeFromQueue: (trackId: number) => {
    const s = get();
    const idx = s.queue.tracks.findIndex((t: Track) => t.id === trackId);
    if (idx === -1) return;
    const prevId = queueNextTrackOf(s)?.id;

    const isCurrent = s.queue.currentIndex === idx;
    const newTracks = s.queue.tracks.filter((t: Track) => t.id !== trackId);
    const newOriginal = s.queue.originalTracks
      ? s.queue.originalTracks.filter((t: Track) => t.id !== trackId)
      : null;

if (isCurrent) {
  set({
    queue: {
      ...s.queue,
      tracks: newTracks,
      originalTracks: newOriginal,
      currentIndex: idx - 1,
    },
  });
  refreshNextPrefetch(prevId, get(), get);
  get().nextTrack(true);
  return;
}

    const currentIndex = idx < s.queue.currentIndex
      ? s.queue.currentIndex - 1
      : s.queue.currentIndex;

    set({
      queue: {
        ...s.queue,
        tracks: newTracks,
        originalTracks: newOriginal,
        currentIndex: Math.max(0, currentIndex),
      },
    });
    refreshNextPrefetch(prevId, get(), get);
  },

  reorderQueue: (from: number, to: number) => {
    const s = get();
    const prevId = queueNextTrackOf(s)?.id;
    const tracks = s.queue.tracks;
    if (
      from === to ||
      from < 0 ||
      to < 0 ||
      from >= tracks.length ||
      to >= tracks.length
    ) {
      return;
    }
    const next = [...tracks];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    // текущий индекс едет вместе со своим треком
    const ci = s.queue.currentIndex;
    let currentIndex = ci;
    if (ci === from) currentIndex = to;
    else if (from < ci && to >= ci) currentIndex = ci - 1;
    else if (from > ci && to <= ci) currentIndex = ci + 1;
    set({ queue: { ...s.queue, tracks: next, currentIndex } });
    refreshNextPrefetch(prevId, get(), get);
  },

  clearQueue: () => {
    const s = get();
    const current = s.player.currentTrack;
    if (!current) return;
    const prevId = queueNextTrackOf(s)?.id;
    // оставляем только то, что играет: очередь пустая, текущий первым
    set({
      queue: {
        ...s.queue,
        tracks: [current],
        originalTracks: null,
        currentIndex: 0,
      },
    });
    refreshNextPrefetch(prevId, get(), get);
  },

  playTrack: async (
    track: Track,
    tracks: Track[],
    index: number,
    source = 'queue',
    _errorDepth = 0,
    audioTrack?: Track
  ) => {
    const state = get();
    // новый запуск начинает цепочку подмен заново: внутри одной цепочки копию
    // не пробуем дважды, но между запусками это уже другой случай
    if (_errorDepth === 0) altTried.clear();
    // копия играет под видом оригинала: audio это то, что реально грузим в движок
    const audio = audioTrack ?? track;
    // новый запуск дает потоку свежий бюджет восстановления и отменяет старое переоткрытие
    if (streamRecovery.inflight) playSeq = Math.max(playSeq + 1, Date.now());
    streamRecovery.audioId = audio.id;
    streamRecovery.attempts = 0;
    streamRecovery.inflight = null;
    // прошлый трек убираем из temp после старта нового
    const previousTrack = state.player.currentTrack;
    const previousAudioId = state.player.audioTrackId ?? previousTrack?.id ?? null;

    if (state.player.isLoading && state.player.currentTrack?.id === track.id) {
      return;
    }

    // смена трека отменяет чужую загрузку, даже если она еще висит в сети
    api.trackSetPlaybackTarget(audio.id).catch(() => {});

    // в кэше под оригиналом может лежать копия: играем ее сразу, не пробуя битый оригинал
    const ownCache = state.offline.entries[track.id];
    const ownAltId = cachedAltId(track.id, ownCache?.altTrackId);
    if (_errorDepth === 0 && ownAltId !== null) {
      await get().playTrack(track, tracks, index, source, _errorDepth + 1, {
        ...track,
        id: ownAltId,
        duration: ownCache?.durationMs ?? track.duration,
        // копия могла быть с другой платформы: без источника не перекачается
        source: ownCache?.altSource ?? track.source,
        external_id: ownCache?.altExternalId ?? track.external_id,
      });
      return;
    }

    // номер запуска должен переживать перезагрузку webview: rust помнит свой play_seq
    // и отбрасывал бы новые запуски с меньшим номером как устаревшие
    // shortcut: перевод системных часов назад, вернуться при жалобах на отказ запуска
    const seq = (playSeq = Math.max(playSeq + 1, Date.now()));
    const isValid = () => seq === playSeq && get().player.audioTrackId === audio.id;

    // фиксируем клик по треку один раз: повторный запуск копии это тот же клик
    if (_errorDepth === 0) {
      get().addTrackClick({ user: track.user, genre: track.genre });
      get().recordListenEvent('start', track);
    }

    // копия уже найдена раньше: играем ее тихо, оригинал даже не пробуем
    if (_errorDepth === 0) {
      const own = get().offline.entries[track.id];
      const aliased = altOfOriginal(track.id) !== undefined;
      // оригинал уже лежит в кэше целиком: подмена не нужна
      if (!(own && !own.preview && !aliased)) {
        const known = peekAltUpload(track.id);
        // копия могла скачаться другой длины: это другая запись, а не тот же трек
        const knownWrong =
          known !== null &&
          known !== undefined &&
          own?.altTrackId === known.id &&
          durationMismatch(known.duration, own.durationMs ?? 0);
        if (known && !knownWrong && known.id && known.id !== track.id) {
          altTried.add(known.id);
          setCacheAlias(track.id, known.id);
          console.info(`[player] у трека ${track.id} есть копия ${known.id}, играю ее`);
          // копия могла умереть: тогда вернемся к оригиналу, он может быть превью
          previewFallback.set(known.id, { track, tracks, index, source });
          await get().playTrack(track, tracks, index, source, _errorDepth + 1, known);
          previewFallback.delete(known.id);
          return;
        }
        if (knownWrong && known) {
          // файл копии не сошелся по длине: забываем ее и идем дальше по обычному пути
          console.info(`[player] кэш копии ${known.id} другой длины, забываю`);
          forgetAltByAlt(known.id);
          clearCacheAlias(track.id);
        }
      }
    }

    // после перезапуска память пуста: спрашиваем постоянный кэш доступности
    let availability: Awaited<ReturnType<typeof peekStreamAvailability>> = null;
    if (_errorDepth === 0 && audio.id === track.id) {
      const origin = track.source ?? 'soundcloud';
      availability = await peekStreamAvailability(
        track.id,
        origin,
        get().offline?.quality ?? 'best'
      );
      // пока спрашивали, человек мог уйти на другой трек: старт уже не наш;
      // audioTrackId здесь ещё не назначен, владение запуском держит только seq
      if (seq !== playSeq) return;
      const copy = availability?.copy;
      const ownEntry = get().offline.entries[track.id];
      const ownAlt = cachedAltId(track.id, ownEntry?.altTrackId);
      // оригинал уже лежит в кэше целиком: подмена не нужна
      const cachedOriginal = Boolean(ownEntry && !ownEntry.preview && ownAlt === null);
      const crossBlocked = Boolean(copy && copy.source !== origin && !isAltCrossSourceEnabled());
      if (
        copy &&
        copy.id !== track.id &&
        !altTried.has(copy.id) &&
        !cachedOriginal &&
        !crossBlocked &&
        !isRejected(track.id, copy.id) &&
        isAltEnabled()
      ) {
        if (copy.speedRatio !== null && Math.abs(copy.speedRatio - 1) > 0.005) {
          rememberSpeed(copy.id, copy.speedRatio);
        }
        const alt = copyAsTrack(track, copy);
        rememberAlt(track.id, alt);
        altTried.add(alt.id);
        setCacheAlias(track.id, alt.id);
        console.info(`[player] у трека ${track.id} есть сохранённая копия ${alt.id}, играю её`);
        // копия могла умереть: тогда вернемся к оригиналу, он может быть превью
        previewFallback.set(alt.id, { track, tracks, index, source });
        await get().playTrack(track, tracks, index, source, _errorDepth + 1, alt);
        previewFallback.delete(alt.id);
        return;
      }
    }

    // оригинал закрыт регионом, подпиской или уже доказал, что стрима нет:
    // копию ищем до старта, но не дольше таймаута, иначе человек слушает тишину
    if (
      _errorDepth === 0 &&
      audio.id === track.id &&
      !altTried.has(audio.id) &&
      (isLocked(track) ||
        isNoStream(track.id) ||
        availability?.stream?.status === 'unavailable')
    ) {
      const alt = await findAltUploadWithin(track, ALT_START_TIMEOUT_MS).catch(() => null);
      // пока искали, человек мог уйти на другой трек: старт уже не наш;
      // audioTrackId здесь ещё не назначен, владение запуском держит только seq
      if (seq !== playSeq) return;
      if (alt && alt.id !== track.id) {
        altTried.add(alt.id);
        setCacheAlias(track.id, alt.id);
        previewFallback.set(alt.id, { track, tracks, index, source });
        await get().playTrack(track, tracks, index, source, _errorDepth + 1, alt);
        previewFallback.delete(alt.id);
        return;
      }
    }

    // копия может быть слоу или спид апом: под капотом догоняем её до темпа оригинала.
    // пользовательская скорость остаётся базой и перемножается в useAudioSettings.
    // после перезапуска компенсация берется из записи кэша: в памяти ее уже нет
    const cachedSpeed =
      audio.id !== track.id ? get().offline.entries[track.id]?.altSpeedRatio : undefined;
    get().setAutoSpeed(speedRatioFor(audio.id) ?? cachedSpeed ?? 1);

    // seek, сделанный на другом треке, к этому применять нельзя; до старта
    // pendingSeekTrack хранит логический id, а audio.id у подставленной копии свой
    const savedSeek =
      pendingSeekTrack === track.id || pendingSeekTrack === audio.id
        ? state.player.pendingSeek
        : null;
    const startPos = savedSeek && savedSeek > 0 ? savedSeek : 0;

    const shuffleOn = state.player.shuffle;
    const isSameQueue = state.queue.tracks === tracks;

    const setup = computeQueue(track, tracks, index, shuffleOn, isSameQueue);

    // состояние пишем до await: иначе два быстрых клика оба успевают стартовать
    set((s) => ({
      queue: {
        tracks: setup.tracks,
        currentIndex: setup.index,
        source,
        originalTracks: setup.original,
      },
      player: {
        ...s.player,
        currentTrack: track,
        audioTrackId: audio.id,
        isLoading: true,
        isBuffering: false,
        isAudioReady: false,
        isPlaying: false,
        position: startPos,
        // метаданные это секунды файла копии: полоса и таймкод живут в секундах оригинала
        duration: srcToUi(((audio.duration || track.duration) / 1000) || 0, get().audio.autoSpeed),
        pendingSeek: savedSeek && savedSeek > 0 ? savedSeek : null,
        autoAdvancePending: false,
        transitionPreview: null,
      },
    }));

    try { await api.muteAudio(); } catch {}
    if (!isValid()) return;
    // движок не останавливаем: rust сам заменит источник и погасит старый,
    // а mute уже заглушил предыдущий трек. stop_audio на каждом скипе при быстрых
    // переключениях оставлял плеер остановленным до следующего ручного play

    const cacheEnabled = get().offline?.cacheEnabled ?? true;
    const quality = get().offline?.quality ?? 'best';
    // быстрый скип: предыдущий поток не должен качаться в кэш.
    // если его уже дослушали больше половины, даем загрузке завершиться
    if (previousAudioId && previousAudioId !== audio.id) {
      const playedMs = (get().player.position ?? 0) * 1000;
      const previousMs = previousTrack?.duration ?? 0;
      const keepForCache =
        previousMs > 0 ? playedMs > previousMs / 2 : playedMs > 30_000;
      if (!keepForCache) {
        api.trackCancelChunked(previousAudioId).catch(() => {});
      }
    }
    const autoSave = cacheEnabled && (get().offline?.autoSave ?? false);
    const transition = get().audio?.transition ?? 'off';

    let started = false;
    const MAX_ATTEMPTS = 3;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && !started; attempt++) {
      if (!isValid()) return;

      try {
        let sync: PlaybackSync | null = null;
        // sc отдал только 30 секунд: полоса и длительность должны быть по факту
        let previewPlayback = false;
        let previewMs = 0;
        let streamDurationMs = 0;

        // единственный режим: поток играет, пока файл качается кусками
        const played = await api.playChunked(
          audio.id,
          quality,
          seq,
          audio.source ?? 'soundcloud',
          audio.external_id,
          cacheEnabled,
          autoSave,
          audio.duration
        );
        if (!isValid()) return;
        sync = played.sync;
        streamDurationMs = played.duration_ms ?? 0;
        previewPlayback = played.stream?.preview === true;
        if (played.stream && audio.id === track.id) {
          const enriched = enrichTrack(track, played.stream);
          if (enriched !== track) {
            set((s) => ({
              player: { ...s.player, currentTrack: enriched },
            }));
          }
        }

        // без синхронизации плеер не стартовал: не помечаем трек играющим молча
        if (!sync) throw new Error('воспроизведение не стартовало');
        const startedSync = sync;

        if (previewPlayback) {
          console.info(`[player] трек ${track.id}: доступно только превью 30 с`);
        }
        set((s) => ({
          player: {
            ...s.player,
            // движок стартует с нуля, но pendingSeek ниже перемотает его: полоса
            // не должна на время перемотки падать в 0:00
            position: s.player.pendingSeek ?? srcToUi(startedSync.position_sec, s.audio.autoSpeed),
            // длительность из файла бывает больше метаданных: иначе трек обрежется раньше.
            // время файла копии переводим в секунды оригинала
            duration: previewPlayback
              ? srcToUi((previewMs || startedSync.duration_ms || 30000) / 1000, s.audio.autoSpeed)
              : pickDuration(
                  s.player.duration,
                  // у чанкового потока длительность файла не распознать: длина плейлиста
                  // ближе к факту, чем метаданные sc
                  srcToUi(
                    (streamDurationMs || startedSync.duration_ms || 0) / 1000,
                    s.audio.autoSpeed
                  ),
                  startedSync.duration_from_file === true
                ),
          },
        }));

        try {
          await api.setVolume(get().player.volume);
        } catch {}
        if (!isValid()) return;

        // длительность могла уже прийти из файла: 0 ее не затирает
        try {
          await api.setTrackDuration(
            previewPlayback
              ? previewMs || 30000
              : // длина плейлиста точнее метаданных: от нее зависит и конец, и кроссфейд
                streamDurationMs || audio.duration || 0,
            audio.id
          );
        } catch {}
        if (!isValid()) return;

        // pendingSeek могли обновить, пока применяли предыдущий: применяем последний
        let pending = get().player.pendingSeek;
        while (pending !== null) {
          if (pending > 0) {
            // pendingSeek в секундах оригинала, движку нужны секунды файла копии
            try { await api.seekAudio(uiToSrc(pending, get().audio.autoSpeed)); } catch {}
            // пока ждали движок, могли запустить другой трек: чужие флаги не трогаем
            if (!isValid()) return;
          }
          pendingSeekTrack = null;
          if (get().player.pendingSeek === pending) {
            set((s) => ({ player: { ...s.player, pendingSeek: null } }));
            break;
          }
          pending = get().player.pendingSeek;
        }

        try { await api.unmuteAudio(); } catch {}
        if (!isValid()) return;

        set((s) => ({
          player: { ...s.player, isAudioReady: true, isPlaying: true, isLoading: false, isBuffering: false },
        }));

        started = true;
        // кэш не должен вытеснять играющий трек даже после RECENT_TTL
        api.trackSetPlaying(audio.id).catch(() => {});
        get().addToHistory(track);
        api.trackMarkPlayed(audio.id).catch(() => {});

        // в потоке прослушанное не держим в temp, в кэше оно живет до вытеснения по лимиту
        if (!cacheEnabled && previousTrack && previousTrack.id !== track.id) {
          const crossfade = get().audio?.crossfadeSecs ?? 0;
          const retryAfterMs = Math.max(2000, crossfade * 1000 + 500);
          const { queue } = get();
          const nextIdx = nextQueueIndex(queue.tracks, queue.currentIndex, get().player.repeat);
          const isNext = nextIdx !== null && queue.tracks[nextIdx]?.id === previousTrack.id;
          if (!isNext) dropPlayedTemp(previousAudioId ?? previousTrack.id, retryAfterMs);
        }

        // очередь могла перемешаться: берем следующий из фактической очереди
        const nextIndex = nextQueueIndex(setup.tracks, setup.index, get().player.repeat);
        const nextTrack = nextIndex === null ? undefined : setup.tracks[nextIndex];
        if (nextTrack?.id) {
          // копия может играть под видом оригинала: прогрев сам разрешит ее
          void prefetchNextTrack(nextTrack, {
            quality,
            queueForTransition: transition !== 'off',
            entries: get().offline.entries,
            shouldContinue: () => get().player.currentTrack?.id === track.id,
          })
            .then((queued) => {
              if (queued && get().player.currentTrack?.id === track.id) {
                get().setAutoAdvancePending(true);
              }
            })
            .catch(() => {});
        }

        get().refreshCacheSizes?.();

        // остаток считаем по фактической очереди: при shuffle индекс приходит из старого списка
        const remaining = get().queue.tracks.length - get().queue.currentIndex - 1;
        if (shouldPreloadQueue(remaining, get().player.repeat, source, get().player.autoplaySimilar)) {
          get().preloadMoreTracks().catch(() => {});
        }

      } catch (err) {
        if (!isValid()) {
          previewFallback.delete(audio.id);
          return;
        }

        if (
          err instanceof Error &&
          (err.message === 'Request cancelled' || err.message === 'stale playback request')
        ) {
          previewFallback.delete(audio.id);
          set((s) => ({ player: { ...s.player, isLoading: false, isBuffering: false, isAudioReady: false, isPlaying: false } }));
          return;
        }

        // объективно битый трек не ретраим: drm и гео сами не пройдут
        const code = errorCode(err);
        const message = err instanceof Error ? err.message : String(err);
        // код есть всегда, но старые строковые ошибки страхуем текстом
        const unplayable =
          code === 'drm' ||
          code === 'geo' ||
          code === 'no_formats' ||
          /drm|encrypted hls|гео|регион|policy\s*block|no_formats|нет форматов/i.test(message);

        if (!unplayable && attempt < MAX_ATTEMPTS) {
          await delay(RETRY_DELAY_MS * attempt);
          continue;
        }

        set((s) => ({ player: { ...s.player, isLoading: false, isBuffering: false, isAudioReady: false, isPlaying: false } }));

        // без этого в логе не видно, почему трек пропущен
        console.warn(`[player] трек ${track.id} не запустился`, err);

        // копия не заиграла: забываем ее, чтобы в следующий раз поискать заново.
        // оригинал не трогаем: он мог быть чужой копией в другой связке
        if (audio.id !== track.id) {
          forgetAltByAlt(audio.id);
          const entry = get().offline.entries[track.id];
          // битый файл копии не должен остаться в temp и вернуться следующим запуском
          if (entry?.altTrackId === audio.id && !entry.offline) {
            api.trackRemoveTemp(audio.id).catch(() => {});
            get().removeCacheEntry(track.id);
          }
        }
        // стрима нет: в следующий раз копию ищем сразу, не пробуя оригинал
        if (/no stream available|no_stream/i.test(message)) markNoStream(track);

        // копия не заиграла: возвращаемся к превью оригинала, оно последний вариант
        const fallback = previewFallback.get(audio.id);
        if (fallback) {
          previewFallback.delete(audio.id);
          console.info(`[player] копия ${audio.id} не заиграла, играю превью оригинала`);
          await get().playTrack(
            fallback.track,
            fallback.tracks,
            fallback.index,
            fallback.source,
            _errorDepth + 1
          );
          return;
        }

        // оригинал мог потерять класс ошибки в кулдауне кандидатов: копию ищем
        // при любом финальном отказе, но сетевой сбой по-прежнему не скипает трек
        if (!altTried.has(audio.id)) {
          const alt = await findAltUpload(track).catch(() => null);
          if (alt && !altTried.has(alt.id) && isValid()) {
            altTried.add(alt.id);
            setCacheAlias(track.id, alt.id);
            console.info(`[player] трек ${track.id} недоступен, играю копию ${alt.id}`);
            await get().playTrack(track, tracks, index, source, _errorDepth + 1, alt);
            return;
          }
        }
        // причина не объективная (сеть, диск, движок): не скипаем трек,
        // иначе очередь выгорит на ровном месте
        if (!unplayable) return;

        // ошибка устарела: пользователь уже запустил другой трек
        if (!isValid()) return;

        const next = index + 1;
        if (next < tracks.length && _errorDepth < MAX_SKIP_ERRORS) {
          await get().playTrack(tracks[next], tracks, next, source, _errorDepth + 1);
          return;
        }

        // очередь кончилась на битом треке: похожие могут ещё быть, тишину не оставляем
        const q = get().queue;
        if (_errorDepth < MAX_SKIP_ERRORS && shouldContinueQueue(q.source, get().player.autoplaySimilar)) {
          const grew = await get().preloadMoreTracks(true);
          if (!isValid()) return;
          const grown = get().queue;
          const target =
            grew && grown.currentIndex + 1 < grown.tracks.length
              ? grown.currentIndex + 1
              : grown.tracks.length > 0
                ? 0
                : -1;
          if (target >= 0) {
            await get().playTrack(grown.tracks[target], grown.tracks, target, q.source, _errorDepth + 1);
            return;
          }
        }

        api.trackSetPlaying(null).catch(() => {});
        set((s) => ({
          player: { ...s.player, currentTrack: null, audioTrackId: null, isAudioReady: false, isPlaying: false, isLoading: false, isBuffering: false },
        }));
      }
    }
  },

  recoverStream: async (audioId) => {
    const active = streamRecovery.inflight;
    if (active && streamRecovery.audioId === audioId) return active;
    const first = get();
    const track = first.player.currentTrack;
    if (
      !track ||
      first.player.audioTrackId !== audioId ||
      !first.player.isAudioReady ||
      !first.player.isPlaying
    ) {
      return false;
    }
    if (streamRecovery.audioId !== audioId) {
      streamRecovery.audioId = audioId;
      streamRecovery.attempts = 0;
    }
    if (streamRecovery.attempts >= MAX_STREAM_RECOVERIES) return false;

    // подставленная копия живет под своим id: источник и внешний id берем у нее, а не у оригинала
    const alt = audioId !== track.id ? peekAltUpload(track.id) : null;
    const entry = first.offline.entries[track.id];
    const source = alt?.source ?? entry?.altSource ?? track.source ?? 'soundcloud';
    const externalId = alt?.external_id ?? entry?.altExternalId ?? track.external_id;
    const durationHint = track.duration ?? 0;
    const resumePosition = getLivePosition() || first.player.position;
    const seq = (playSeq = Math.max(playSeq + 1, Date.now()));
    const isValid = () => seq === playSeq && get().player.audioTrackId === audioId;

    const job = (async (): Promise<boolean> => {
      set((s) => ({ player: { ...s.player, isLoading: true, isBuffering: false } }));
      while (streamRecovery.attempts < MAX_STREAM_RECOVERIES) {
        // старый запуск не должен тратить попытки нового трека
        if (!isValid()) return true;
        streamRecovery.attempts++;
        try {
          const now = get();
          const cacheEnabled = now.offline?.cacheEnabled ?? true;
          const played = await api.playChunked(
            audioId,
            now.offline?.quality ?? 'best',
            seq,
            source,
            externalId,
            cacheEnabled,
            cacheEnabled && (now.offline?.autoSave ?? false),
            durationHint
          );
          if (!isValid()) return true;
          // ноль у fmp4 значит длительность неизвестна: нужен fallback на метаданные трека
          const durationMs =
            played.duration_ms || played.sync.duration_ms || durationHint || track.duration || 0;
          // pb.start обнуляет длительность: seek до нее вернул бы duration unknown
          try {
            await api.setTrackDuration(durationMs, audioId);
          } catch {}
          if (!isValid()) return true;
          // пока открывали поток, полосу могли перемотать: последний запрос важнее старой позиции
          let pending = get().player.pendingSeek;
          let target = pending ?? resumePosition;
          while (true) {
            if (target > 0) {
              try {
                await api.seekAudio(uiToSrc(target, get().audio.autoSpeed));
              } catch {}
              if (!isValid()) return true;
            }
            const latest = get().player.pendingSeek;
            if (latest !== null && latest !== pending) {
              pending = latest;
              target = latest;
              continue;
            }
            break;
          }
          if (!isValid()) return true;
          pendingSeekTrack = null;
          set((s) => ({
            player: {
              ...s.player,
              isAudioReady: true,
              isPlaying: true,
              isLoading: false,
              isBuffering: false,
              pendingSeek: s.player.pendingSeek === pending ? null : s.player.pendingSeek,
              autoAdvancePending: false,
              position: target,
              duration: Math.max(
                s.player.duration,
                srcToUi(durationMs / 1000, s.audio.autoSpeed)
              ),
            },
          }));
          setLivePosition(target);
          api.trackSetPlaying(audioId).catch(() => {});
          // pb.start снял очередь перехода: готовим следующий трек заново
          const { queue } = get();
          const nextIndex = nextQueueIndex(queue.tracks, queue.currentIndex, get().player.repeat);
          const nextTrack = nextIndex === null ? undefined : queue.tracks[nextIndex];
          if (nextTrack?.id) {
            void prefetchNextTrack(nextTrack, {
              quality: get().offline?.quality ?? 'best',
              queueForTransition: (get().audio?.transition ?? 'off') !== 'off',
              entries: get().offline.entries,
              shouldContinue: () => seq === playSeq && get().player.audioTrackId === audioId,
            })
              .then((queued) => {
                if (queued && seq === playSeq && get().player.audioTrackId === audioId) {
                  get().setAutoAdvancePending(true);
                }
              })
              .catch(() => {});
          }
          return true;
        } catch (err) {
          if (!isValid()) return true;
          console.warn('[player] поток не переоткрылся', err);
          if (streamRecovery.attempts < MAX_STREAM_RECOVERIES) {
            await delay(RETRY_DELAY_MS * streamRecovery.attempts);
            if (!isValid()) return true;
          }
        }
      }
      if (!isValid()) return true;
      set((s) => ({
        player: { ...s.player, isLoading: false, isBuffering: false, isAudioReady: false, isPlaying: false },
      }));
      api.stopAudio().catch(() => {});
      api.trackSetPlaying(null).catch(() => {});
      return false;
    })();

    streamRecovery.inflight = job;
    try {
      return await job;
    } finally {
      if (streamRecovery.inflight === job) streamRecovery.inflight = null;
    }
  },

  nextTrack: async (manual = false) => {
    if (!manual) {
      const now = Date.now();
      if (now - lastAutoNextAt < AUTO_NEXT_GUARD_MS) return;
      lastAutoNextAt = now;
    }

    // ручной переход на первых секундах это скип: негативный сигнал для рекомендаций
    if (manual) {
      const current = get().player.currentTrack;
      const position = getLivePosition();
      if (current && position > 0 && position < SKIP_THRESHOLD_MS) {
        get().recordListenEvent('skip', current);
      }
    }

    // гасим звук, но движок не трогаем: stop_audio на каждом скипе ломал плеер
    try { await api.muteAudio(); } catch {}

    set((s) => ({
      player: {
        ...s.player,
        isPlaying: false,
        isBuffering: false,
        position: 0,
        autoAdvancePending: false,
        transitionPreview: null,
        repeat: manual && s.player.repeat === 'one' ? 'none' : s.player.repeat,
      },
    }));

    const { queue, player } = get();

    if (!manual && player.repeat === 'one') {
      const current = get().player.currentTrack;
      if (current) {
        await get().playTrack(current, get().queue.tracks, get().queue.currentIndex, get().queue.source);
      }
      return;
    }

    let nextIndex = queue.currentIndex + 1;

    if (nextIndex >= queue.tracks.length) {
      if (player.repeat === 'all') {
        nextIndex = 0;
      } else if (shouldContinueQueue(queue.source, player.autoplaySimilar)) {
        // конец очереди: пробуем догрузить похожие, иначе гоним очередь по кругу,
        // но тишины не оставляем
        const grew = await get().preloadMoreTracks(true);
        const q = get().queue;
        if (grew && q.currentIndex + 1 < q.tracks.length) {
          nextIndex = q.currentIndex + 1;
        } else if (q.tracks.length > 0) {
          console.warn('[player] похожие не нашлись, очередь по кругу');
          nextIndex = 0;
        } else {
          try { await api.stopAudio(); } catch {}
          api.trackSetPlaying(null).catch(() => {});
          set((s) => ({
            player: { ...s.player, currentTrack: null, audioTrackId: null, isPlaying: false, isLoading: false, isBuffering: false },
          }));
          return;
        }
      } else {
        try { await api.stopAudio(); } catch {}
        api.trackSetPlaying(null).catch(() => {});
        set((s) => ({
          player: { ...s.player, currentTrack: null, audioTrackId: null, isPlaying: false, isLoading: false, isBuffering: false },
        }));
        return;
      }
    }

    const next = get().queue.tracks[nextIndex];
    if (next) {
      await get().playTrack(next, get().queue.tracks, nextIndex, get().queue.source);
    }
  },

  prevTrack: async (manual = false) => {
    const { player } = get();

    if (player.currentTrack && getLivePosition() > PREV_RESTART_THRESHOLD) {
      try {
        await api.seekAudio(0);
      } catch {}

      set((s) => ({
        player: { ...s.player, position: 0 },
      }));
      setLivePosition(0);
      return;
    }

    // как и в nextTrack: тишина вместо убийства движка
    try { await api.muteAudio(); } catch {}

    setLivePosition(0);
    set((s) => ({
      player: {
        ...s.player,
        isPlaying: false,
        position: 0,
        repeat: manual && s.player.repeat === 'one' ? 'none' : s.player.repeat,
      },
    }));

    const { queue } = get();
    const prevIndex = Math.max(0, queue.currentIndex - 1);
    const prev = get().queue.tracks[prevIndex];

    if (prev) {
      await get().playTrack(prev, get().queue.tracks, prevIndex, get().queue.source);
      return;
    }

    // предыдущего нет: только здесь движок действительно надо погасить
    try { await api.stopAudio(); } catch {}
  },

  togglePlay: async () => {
    const now = performance.now();
    if (now - lastTogglePlayAt < TOGGLE_PLAY_DEBOUNCE_MS) return;
    lastTogglePlayAt = now;

    const { isPlaying, isLoading, isAudioReady, currentTrack, position } = get().player;

    if (isLoading) return;

    if (!isAudioReady && currentTrack) {
      const { queue } = get();
      const tracks = queue.tracks.length ? queue.tracks : [currentTrack];
      const index = queue.tracks.length ? queue.currentIndex : 0;
      // после рестарта полоса уже показывает позицию из aether-position.json,
      // а в сторе лежит только последний seek: продолжать надо с живой
      const livePosition = getLivePosition();
      const startPosition = livePosition > 0 ? livePosition : position;
      pendingSeekTrack = get().player.audioTrackId ?? currentTrack.id;
      set((s) => ({
        player: { ...s.player, pendingSeek: startPosition > 0 ? startPosition : null },
      }));
      await get().playTrack(currentTrack, tracks, index, queue.source || 'restore');
      return;
    }

    if (!isAudioReady) return;

    if (isPlaying) {
      const audioId = get().player.audioTrackId;
      set((s) => ({ player: { ...s.player, isPlaying: false } }));
      try {
        await api.pauseAudio();
        // стор не пишет позицию на каждом тике: без синхронизации мини-плеер
        // и восстановление после паузы откатываются к последнему seek
        const pausedAt = await api.getPosition().catch(() => null);
        if (
          pausedAt !== null &&
          get().player.audioTrackId === audioId &&
          !get().player.isPlaying
        ) {
          set((s) => ({
            player: {
              ...s.player,
              position: srcToUi(pausedAt, s.audio.autoSpeed),
            },
          }));
        }
      } catch {
        set((s) => ({ player: { ...s.player, isPlaying: true } }));
      }
    } else {
      set((s) => ({ player: { ...s.player, isPlaying: true } }));
      try {
        const sync = await api.resumeAudio();
        if (sync) {
          set((s) => ({
            player: {
              ...s.player,
              position: srcToUi(sync.position_sec, s.audio.autoSpeed),
              duration: s.player.duration > 0
                ? s.player.duration
                : srcToUi((sync.duration_ms ?? 0) / 1000, s.audio.autoSpeed),
            },
          }));
        }
      } catch {
        // иначе кнопка залипает в play, а звука нет
        set((s) => ({ player: { ...s.player, isPlaying: false } }));
      }
    }
  },

  setVolume: (volume: number, force = false) => {
    set((s) => ({ player: { ...s.player, volume } }));

    const now = performance.now();
    if (force || now - lastVolumePush >= VOLUME_RUST_THROTTLE_MS) {
      lastVolumePush = now;
      pendingVolume = null;
      api.setVolume(volume).catch(() => {});
      return;
    }

    // последнее значение должно доехать до rust, иначе ползунок и звук расходятся
    pendingVolume = volume;
    if (volumeFlushTimer !== null) return;
    volumeFlushTimer = window.setTimeout(() => {
      volumeFlushTimer = null;
      const value = pendingVolume;
      pendingVolume = null;
      if (value === null) return;
      lastVolumePush = performance.now();
      api.setVolume(value).catch(() => {});
    }, VOLUME_RUST_THROTTLE_MS);
  },

  setPosition: (position: number) => {
    if (!Number.isFinite(position)) return;
    const { isAudioReady, isLoading, currentTrack, audioTrackId } = get().player;

    if (!isAudioReady || isLoading) {
      // запоминаем, чей это seek: чужой не должен примениться к следующему треку
      pendingSeekTrack = audioTrackId ?? currentTrack?.id ?? null;
      set((s) => ({ player: { ...s.player, position, pendingSeek: position } }));
      return;
    }

    set((s) => ({ player: { ...s.player, position } }));
    // единственная точка перемотки: drag, клик и клавиатура ходят сюда
    const ownerId = audioTrackId ?? currentTrack?.id ?? null;
    noteSeekSent(SEEK_RPC_TIMEOUT_MS);
    void api
      .seekAudio(uiToSrc(position, get().audio.autoSpeed))
      .then((sync) => {
        const now = get().player;
        const ownerNow = now.audioTrackId ?? now.currentTrack?.id ?? null;
        // трек сменился или уже отправлена новая перемотка: ответ устарел
        if (ownerNow !== ownerId || now.position !== position) return;
        if (sync) {
          noteSeekSettled(SEEK_SETTLE_MS);
          // движок мог прижать цель к концу файла: полоса встает по факту
          const applied = srcToUi(sync.position_sec, get().audio.autoSpeed);
          if (Math.abs(applied - position) > 0.05) {
            set((s) => ({ player: { ...s.player, position: applied } }));
            setLivePosition(applied);
          }
          if (sync.duration_from_file && (sync.duration_ms ?? 0) > 0) {
            const duration = srcToUi((sync.duration_ms ?? 0) / 1000, get().audio.autoSpeed);
            set((s) => ({ player: { ...s.player, duration } }));
          }
          return;
        }
        // движок не принял seek: возвращаем полосу к фактической позиции звука
        noteSeekSettled(0);
        void api
          .getPosition()
          .then((actual) => {
            const latest = get().player;
            const latestOwner = latest.audioTrackId ?? latest.currentTrack?.id ?? null;
            if (latestOwner !== ownerId || latest.position !== position) return;
            const ui = srcToUi(actual, get().audio.autoSpeed);
            set((s) => ({ player: { ...s.player, position: ui } }));
            setLivePosition(ui);
          })
          .catch(() => {});
      })
      .catch(() => {});
  },

  setShuffle: (shuffle: boolean) => {
    const { queue, player } = get();
    const prevNextId = queueNextTrackOf(get())?.id;

    if (shuffle && !player.shuffle) {
      if (queue.tracks.length < 2) {
        set((s) => ({ player: { ...s.player, shuffle: true } }));
        return;
      }

      const current = player.currentTrack;
      if (!current) {
        set((s) => ({ player: { ...s.player, shuffle: true } }));
        return;
      }

      const others = queue.tracks.filter((t: Track) => t.id !== current.id);
      const shuffled = [current, ...shuffleArray(others)];

      set((s) => ({
        player: { ...s.player, shuffle: true },
        queue: {
          ...s.queue,
          tracks: shuffled,
          currentIndex: 0,
          originalTracks: s.queue.originalTracks || s.queue.tracks,
        },
      }));
      refreshNextPrefetch(prevNextId, get(), get);
      return;
    }

    if (!shuffle && player.shuffle) {
      const original = queue.originalTracks;
      if (!original) {
        set((s) => ({ player: { ...s.player, shuffle: false } }));
        return;
      }

      const current = player.currentTrack;
      const newIndex = current ? original.findIndex((t: Track) => t.id === current.id) : 0;

      set((s) => ({
        player: { ...s.player, shuffle: false },
        queue: {
          ...s.queue,
          tracks: original,
          currentIndex: newIndex >= 0 ? newIndex : 0,
          originalTracks: null,
        },
      }));
      refreshNextPrefetch(prevNextId, get(), get);
      return;
    }

    set((s) => ({ player: { ...s.player, shuffle } }));
  },

  setRepeat: (repeat: 'none' | 'all' | 'one') => {
    const prevNextId = queueNextTrackOf(get())?.id;
    set((s) => ({ player: { ...s.player, repeat } }));
    refreshNextPrefetch(prevNextId, get(), get);
  },

  setBuffering: (isBuffering: boolean) =>
    set((s) => (s.player.isBuffering === isBuffering ? s : { player: { ...s.player, isBuffering } })),

  setAutoAdvancePending: (autoAdvancePending: boolean) =>
    set((s) => ({ player: { ...s.player, autoAdvancePending } })),

  setTransitionPreview: (transitionPreview: TransitionPreview | null) =>
    set((s) => ({ player: { ...s.player, transitionPreview } })),

  setAutoplaySimilar: (autoplaySimilar: boolean) =>
    set((s) => ({ player: { ...s.player, autoplaySimilar } })),

  setDiscovery: (discovery: RecDiscovery) =>
    set((s) => ({ player: { ...s.player, discovery } })),

  setWaveStyle: (waveStyle: string | null) =>
    set((s) => ({ player: { ...s.player, waveStyle } })),

  setLyricsEnabled: (lyricsEnabled: boolean) =>
    set((s) => ({ player: { ...s.player, lyricsEnabled } })),

  startRadio: async (track: Track) => {
    const state = get();
    const seeds = profileSeeds(state.profile);
    // сид-трек радио весит как топовый сид, иначе он теряется среди истории
    const radioSeeds = {
      ...seeds,
      artistSeeds: dedupeWeighted([
        { id: track.user?.id ?? 0, w: 1 },
        ...seeds.artistSeeds,
      ]).slice(0, 6),
      trackSeeds: dedupeWeighted([{ id: track.id, w: 1 }, ...seeds.trackSeeds]).slice(0, 5),
    };
    try {
      const result = await withTimeout(
        api.getRecommendations(
          buildRecRequest({
            intent: 'related',
            limit: RADIO_LIMIT,
            seeds: radioSeeds,
            exclude: dedupeIds([track.id, ...state.profile.dislikedTracks]),
            dislikedArtists: state.profile.dislikedArtists,
            discovery: state.player.discovery,
            negRate: negRateOf(state.recs.feedback),
            salt: Date.now(),
          })
        ),
        REC_TIMEOUT_MS
      );
      const queue = [track, ...result.tracks.filter((item) => item.id !== track.id)];
      await get().playTrack(track, queue, 0, 'радио');
    } catch {
      await get().playTrack(track, [track], 0, 'радио');
    }
  },

  preloadMoreTracks: async (force = false) => {
    const { player, perf } = get();
    if (player.repeat === 'one') return false;
    // фоновую догрузку выключает флаг производительности,
    // но у конца очереди продолжаем всегда: иначе воспроизведение встанет
    if (!force && !perf.prefetchQueue) return false;

    if (preloadInFlight) {
      // уже начатая догрузка: если она ничего не нашла, пробуем свежим запросом
      const done = await preloadInFlight.catch(() => false);
      if (done) return true;
      if (preloadInFlight) return preloadInFlight.catch(() => false);
    }

    set((s) => ({ preload: { ...s.preload, isPreloading: true } }));

    const run = (async (): Promise<boolean> => {
      const { queue, library, profile } = get();
      const existing = new Set(queue.tracks.map((t: Track) => t.id));
      const seeds = profileSeeds(profile);
      // сиды это последние сыгранные треки, а не топ артистов за всё время
      const played = queue.tracks.slice(Math.max(0, queue.currentIndex - 2), queue.currentIndex + 1);
      const exclude = dedupeIds([...existing, ...profile.dislikedTracks]);
      // сиды это последние сыгранные треки, а не топ артистов за всё время
      const playedSeeds = {
        ...seeds,
        artistSeeds: dedupeWeighted([
          ...played.map((t) => ({ id: t.user?.id ?? 0, w: 1 })),
          ...seeds.artistSeeds,
        ]).slice(0, 6),
        trackSeeds: dedupeWeighted([
          ...played.map((t) => ({ id: t.id, w: 1 })),
          ...seeds.trackSeeds,
        ]).slice(0, 5),
      };

      const request = async (intent: 'related' | 'popular'): Promise<Track[]> => {
        try {
          const result = await withTimeout(
            api.getRecommendations(
              buildRecRequest({
                intent,
                limit: PRELOAD_LIMIT,
                seeds: playedSeeds,
                exclude,
                dislikedArtists: profile.dislikedArtists,
                discovery: player.discovery,
                negRate: negRateOf(get().recs.feedback),
                salt: Date.now(),
              })
            ),
            REC_TIMEOUT_MS
          );
          return result.tracks.filter((t) => t?.id && !existing.has(t.id));
        } catch {
          return [];
        }
      };

      let fresh = await request('related');
      // похожие могли не найтись: добираем популярным и историей, чтобы очередь не встала
      if (!fresh.length) fresh = await request('popular');
      if (!fresh.length) {
        const seen = new Set<number>();
        fresh = [...library.history, ...library.favorites]
          .filter((t: Track) => {
            if (!t?.id || existing.has(t.id) || seen.has(t.id)) return false;
            seen.add(t.id);
            return true;
          })
          .slice(0, PRELOAD_LIMIT);
      }

      if (!fresh.length) return false;

      // очередь могла измениться пока шел запрос: не дублируем то, что уже добавили
      const currentIds = new Set(get().queue.tracks.map((t: Track) => t.id));
      const toAdd = fresh.filter((t) => !currentIds.has(t.id));
      if (!toAdd.length) return false;

      const prevNextId = queueNextTrackOf(get())?.id;
      set((s) => {
        const tracks = [...s.queue.tracks, ...toAdd];
        const originalTracks = s.queue.originalTracks
          ? [...s.queue.originalTracks, ...toAdd]
          : null;
        if (tracks.length > QUEUE_MAX) {
          const removed = tracks.length - QUEUE_MAX;
          return {
            queue: {
              ...s.queue,
              tracks: tracks.slice(removed),
              originalTracks: originalTracks ? originalTracks.slice(removed) : null,
              currentIndex: Math.max(0, s.queue.currentIndex - removed),
            },
          };
        }
        return { queue: { ...s.queue, tracks, originalTracks } };
      });
      refreshNextPrefetch(prevNextId, get(), get);
      return true;
    })()
      .catch(() => false)
      .finally(() => {
        preloadInFlight = null;
        set((s) => ({ preload: { ...s.preload, isPreloading: false } }));
      });

    preloadInFlight = run;
    return run;
  },
});