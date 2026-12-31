import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { createTauriPersistStorage } from '../lib/store/tauriStorage';
import { stashLegacyLibrary } from '../lib/store/legacyLibrary';
import { createProxySlice } from './slices/proxy';
import { createUiSlice, clampUiScale, normalizeCoverBackground, normalizeDiscord, PERF_DEFAULTS } from './slices/ui';
import { createCacheSlice } from './slices/cache';
import { createLibrarySlice } from './slices/library';
import { createPlayerSlice } from './slices/player';
import { createGlobalBindsSlice } from './slices/globalBinds';
import { createStatsSlice } from './slices/stats';
import { createOfflineSlice } from './slices/offline';
import { createAudioSlice } from './slices/audio';
import { createAuthSlice } from './slices/auth';
import { createLikesSlice } from './slices/likes';
import { createProfileSlice, seedProfile } from './slices/profile';
import { createRecsSlice } from './slices/recs';
import { createAppearanceSlice, normalizeAppearance } from './slices/appearance';
import { createScrobbleSlice, normalizeScrobble } from './slices/scrobble';
import type { RootState } from './slices/root';

// в файл кладем окно вокруг текущего трека: очередь в памяти может быть какой
// угодно длинной, а каждый seek сериализует весь стор
const QUEUE_PERSIST_MAX = 300;
const QUEUE_PERSIST_BEHIND = 30;

export const useStore = create<RootState>()(
  persist(
    (set, get) => ({
      ...createProxySlice(set, get),
      ...createUiSlice(set, get),
      ...createCacheSlice(set, get),
      ...createLibrarySlice(set, get),
      ...createPlayerSlice(set, get),
      ...createGlobalBindsSlice(set, get),
      ...createStatsSlice(set, get),
      ...createOfflineSlice(set, get),
      ...createAudioSlice(set, get),
      ...createAuthSlice(set, get),
      ...createLikesSlice(set, get),
      ...createProfileSlice(set, get),
      ...createRecsSlice(set, get),
      ...createAppearanceSlice(set, get),
      ...createScrobbleSlice(set, get),
    }),

    {
      name: 'aether-storage',
      version: 39,
      storage: createTauriPersistStorage<RootState>(),
      migrate: (persisted: any, version) => {
        // старый плоский perf приводим к текущей форме
        const legacyPerf = persisted.perf;
        if (!legacyPerf || !('motionTransitions' in legacyPerf)) {
          persisted.perf = {
            ...PERF_DEFAULTS,
            motionTransitions: !!legacyPerf?.animations,
            noise: legacyPerf?.noise ?? true,
            spectrum: legacyPerf?.spectrum ?? true,
          };
        }
        // v24: убраны флаги без измеримой цены, из сохранения их вычищаем
        if (version < 24 && persisted.perf) {
          for (const key of ['motionPages', 'motionPulse', 'motionMorph', 'marquee', 'glow']) {
            delete persisted.perf[key];
          }
        }
        // v25: старый дефолт был всё включено, пассивных пользователей переводим на сбалансированный
        if (version < 25 && persisted.perf) {
          const oldDefault = {
            motionTransitions: true,
            panelsBlur: true,
            noise: true,
            coverQuality: 't500x500',
            prefetchQueue: true,
            nextTrackPrep: true,
            spectrum: true,
            positionTickMs: 100,
            persistSecs: 1,
          };
          const untouched = (Object.keys(oldDefault) as (keyof typeof oldDefault)[]).every(
            (key) => persisted.perf[key] === oldDefault[key]
          );
          if (untouched) {
            persisted.perf = { ...PERF_DEFAULTS };
          }
        }
        if (version < 2) {
          if (!persisted.proxy) {
            persisted.proxy = {
              mode: 'off',
              custom: { type: 'socks5', host: '127.0.0.1', port: 1080, username: '', password: '' },
              zapret: { status: 'unknown', batPath: '' },
            };
          } else {
            if (!persisted.proxy.zapret || 'path' in (persisted.proxy.zapret || {})) {
              persisted.proxy.zapret = {
                status: 'unknown',
                batPath: persisted.proxy.zapret?.path || '',
              };
            }
            if (!persisted.proxy.custom) {
              persisted.proxy.custom = {
                type: 'socks5',
                host: '127.0.0.1',
                port: 1080,
                username: '',
                password: '',
              };
            }
            if (!persisted.proxy.mode) {
              persisted.proxy.mode = 'off';
            }
          }
        }

        if (version < 3) {
          if (!persisted.blur) {
            persisted.blur = {
              enabled: true,
              amount: 60,
              opacity: 0.25,
            };
          }
        }

        if (version < 4) {
          if (persisted.blur) {
            delete persisted.blur.mode;
            delete persisted.blur.color1;
            delete persisted.blur.color2;
            delete persisted.blur.direction;
          }
        }

        if (version < 5) {
          if (!persisted.themeId) persisted.themeId = 'neutral';
          if (persisted.themeId === 'dark') persisted.themeId = 'neutral';
          if (!persisted.customPresets) persisted.customPresets = [];
        }

                if (version < 6) {
          if (persisted.accentOverride !== undefined) {
            delete persisted.accentOverride;
          }
          if (persisted.customPresets) {
            persisted.customPresets = persisted.customPresets.map((p: any) => {
              const { accentOverride, ...rest } = p;
              return rest;
            });
          }
        }

        if (version < 7) {
          if (!persisted.globalBinds) {
            persisted.globalBinds = {
              playpause: '',
              next: '',
              prev: '',
              volumeUp: '',
              volumeDown: '',
            };
          }
          if (persisted.globalBindsEnabled === undefined) {
            persisted.globalBindsEnabled = false;
          }
        }

        if (version < 8) {
          if (!persisted.offline) {
            persisted.offline = {
              cacheEnabled: true,
              quality: 'best',
              autoSave: false,
              cacheLimitMb: 2048,
            };
          } else {
            if (!persisted.offline.quality) persisted.offline.quality = 'best';
            if (persisted.offline.autoSave === undefined) persisted.offline.autoSave = false;
            if (!persisted.offline.cacheLimitMb) persisted.offline.cacheLimitMb = 2048;
          }
        }

        if (version < 9) {
          if (!persisted.offline) {
            persisted.offline = {
              cacheEnabled: true,
              quality: 'best',
              autoSave: false,
              cacheLimitMb: 2048,
            };
          } else {
            if (persisted.offline.cacheEnabled === undefined) {
              persisted.offline.cacheEnabled = true;
            }
            if (!persisted.offline.cacheEnabled) {
              persisted.offline.autoSave = false;
            }
          }
        }

        if (version < 10) {
          if (!persisted.audio) {
            persisted.audio = { outputDevice: '' };
          }
        }

        if (version < 12) {
          if (!persisted.audio) persisted.audio = {};
          if (persisted.audio.pitchSemitones === undefined) persisted.audio.pitchSemitones = 0;
        }

        if (version < 15) {
          if (!persisted.audio) persisted.audio = {};
          if (!persisted.audio.eqPreset) persisted.audio.eqPreset = 'custom';
        }

        if (version < 14) {
          if (!persisted.audio) persisted.audio = {};
          if (!Array.isArray(persisted.audio.eqBands)) {
            const freqs = [31.25, 62.5, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
            const gains = Array.isArray(persisted.audio.eqGains) ? persisted.audio.eqGains : [];
            persisted.audio.eqBands = freqs.map((freq, index) => ({
              id: index + 1,
              enabled: true,
              kind: 'peaking',
              freq,
              gainDb: gains[index] ?? 0,
              q: 1.414,
            }));
          }
          delete persisted.audio.eqGains;
        }

        if (version < 18) {
          if (!persisted.audio) persisted.audio = {};
          // цель нормализации: -14 LUFS как в стриминге
          if (persisted.audio.normalizationTargetLufs === undefined) {
            persisted.audio.normalizationTargetLufs = -14;
          }
        }

        if (version < 20) {
          if (!persisted.auth) persisted.auth = { clientId: '' };
        }

        if (version < 21) {
          if (!persisted.auth) persisted.auth = { clientId: '' };
          if (persisted.auth.loggedIn === undefined) persisted.auth.loggedIn = false;
          if (persisted.auth.user === undefined) persisted.auth.user = null;
        }

        if (version < 26) {
          if (!persisted.auth) persisted.auth = { clientId: '' };
          if (persisted.auth.sessionAlive === undefined) persisted.auth.sessionAlive = true;
        }

        if (version < 27) {
          if (!persisted.audio) persisted.audio = {};
          if (persisted.audio.gaplessStrength === undefined) {
            persisted.audio.gaplessStrength = 3;
          }
        }

        if (version < 22) {
          if (!persisted.likes) persisted.likes = { ids: [], loaded: false };
        }

        if (version < 13) {
          if (!persisted.audio) persisted.audio = {};
          if (persisted.audio.linked === undefined) persisted.audio.linked = true;
          if (persisted.audio.linked) {
            const speed = persisted.audio.speed ?? 1;
            persisted.audio.pitchSemitones = 12 * Math.log2(speed);
          }
        }

        if (version < 11) {
          if (!persisted.audio) persisted.audio = {};
          if (persisted.audio.normalization === undefined) persisted.audio.normalization = false;
          if (persisted.audio.eqEnabled === undefined) persisted.audio.eqEnabled = false;
          if (persisted.audio.eqPreampDb === undefined) persisted.audio.eqPreampDb = 0;
          if (!Array.isArray(persisted.audio.eqGains) || persisted.audio.eqGains.length !== 10) {
            persisted.audio.eqGains = Array(10).fill(0);
          }
          if (persisted.audio.speed === undefined) persisted.audio.speed = 1;
          if (!persisted.audio.transition) persisted.audio.transition = 'off';
          if (persisted.audio.crossfadeSecs === undefined) persisted.audio.crossfadeSecs = 4;
        }

        // v19: blur и perf.bgCover сведены в один объект фона
        if (persisted.coverBackground === undefined) {
          const legacy = persisted.blur;
          persisted.coverBackground = normalizeCoverBackground({
            enabled: legacy?.enabled !== false && persisted.perf?.bgCover !== false,
            amount: legacy?.amount,
            opacity: legacy?.opacity,
          });
        }
        persisted.coverBackground = normalizeCoverBackground(persisted.coverBackground);
        delete persisted.blur;
        if (persisted.perf) delete persisted.perf.bgCover;

        if (Array.isArray(persisted.customPresets)) {
          persisted.customPresets = persisted.customPresets.map((preset: any) => {
            const { blur, ...rest } = preset;
            return {
              ...rest,
              coverBackground: normalizeCoverBackground(preset.coverBackground ?? blur),
            };
          });
        }

        // профиль рекомендаций появляется в 28: строим его из истории и избранного
        if (version < 28) {
          const library = persisted.library ?? {};
          persisted.profile = seedProfile(library.history ?? [], library.favorites ?? []);
        }

        // v30: сортировка каждого плейлиста запоминается между запусками
        if (version < 30) {
          persisted.playlistSorts =
            persisted.playlistSorts && typeof persisted.playlistSorts === 'object'
              ? persisted.playlistSorts
              : {};
        }

        // v31: оформление в одном срезе, старые пресеты темы и фона переезжают в v2
        if (version < 31) {
          const legacyPresets = Array.isArray(persisted.customPresets) ? persisted.customPresets : [];
          const base = normalizeAppearance(persisted.appearance);
          persisted.appearance = base;
          persisted.appearancePresets = legacyPresets.map((preset: any, index: number) => ({
            id: `apreset-legacy-${index}`,
            name: String(preset?.name ?? 'пресет').slice(0, 24),
            createdAt: Number(preset?.createdAt) || Date.now(),
            themeId: typeof preset?.themeId === 'string' ? preset.themeId : 'neutral',
            appearance: normalizeAppearance({
              ...base,
              background: {
                ...base.background,
                mode: preset?.coverBackground?.enabled === false ? 'none' : 'cover',
                blur: Number(preset?.coverBackground?.amount ?? base.background.blur),
              },
            }),
          }));
          delete persisted.customPresets;
        }

        // v33: разделители в списках по умолчанию выключены, прежний дефолт lines снимаем
        if (version < 33 && persisted.appearance?.shape) {
          if (persisted.appearance.shape.separator === 'lines') {
            persisted.appearance.shape.separator = 'none';
          }
        }

        // v34: режимов фона осталось три, градиент, сплошной и свой цвет ушли в без фона
        if (version < 34 && persisted.appearance?.background) {
          const mode = persisted.appearance.background.mode;
          if (mode !== 'cover' && mode !== 'image' && mode !== 'none') {
            persisted.appearance.background.mode = 'none';
          }
        }

        // v35: режим замера громкости, по умолчанию точный
        if (version < 35) {
          if (!persisted.audio) persisted.audio = {};
          if (persisted.audio.normalizationMode === undefined) {
            persisted.audio.normalizationMode = 'accurate';
          }
        }

        // v36: вход стал мультиплатформенным, старый auth это soundcloud
        if (version < 36 && persisted.auth && !persisted.auth.soundcloud) {
          const legacy = persisted.auth;
          persisted.auth = {
            soundcloud: {
              loggedIn: legacy.loggedIn ?? false,
              user: legacy.user ?? null,
              sessionAlive: legacy.sessionAlive ?? true,
              clientId: legacy.clientId ?? '',
            },
            ytmusic: { loggedIn: false, user: null, sessionAlive: true, clientId: '' },
          };
        }

        // v37: старый сейв очереди терял source/external_id. восстанавливаем по
        // permalink, иначе youtube-трек после рестарта играет как soundcloud
        if (version < 37) {
          const restore = (track: any) => {
            if (!track || track.source) return track;
            const url = typeof track.permalink_url === 'string' ? track.permalink_url : '';
            // yt id помечен битом 2^52, поэтому источник виден и без permalink
            const youtube =
              Number(track.id) >= 2 ** 52 ||
              url.includes('youtube.com') ||
              url.includes('youtu.be');
            if (youtube) {
              const match =
                /[?&]v=([^&]+)/.exec(url) ?? /youtu\.be\/([^?&]+)/.exec(url);
              return {
                ...track,
                source: 'ytmusic',
                external_id: track.external_id ?? match?.[1],
              };
            }
            if (url.includes('soundcloud.com')) return { ...track, source: 'soundcloud' };
            return track;
          };
          if (Array.isArray(persisted.queue?.tracks)) {
            persisted.queue.tracks = persisted.queue.tracks.map(restore);
          }
          if (persisted.player?.currentTrack) {
            persisted.player.currentTrack = restore(persisted.player.currentTrack);
          }
        }

        // режим воспроизведения один: чанковый поток. старый streamMode из сейва не храним
        if (persisted.offline) delete persisted.offline.streamMode;

        return persisted;
      },
      merge: (persisted: any, current: any) => {
        const persistedState = { ...(persisted ?? {}) };
        // библиотека переехала в отдельный файл: старую копию забираем
        // до первого сохранения, иначе она потеряется
        if (persistedState.library) {
          stashLegacyLibrary(persistedState.library);
          delete persistedState.library;
        }

        return {
          ...current,
          ...persistedState,
          uiScale: clampUiScale(persistedState?.uiScale ?? current.uiScale),
          coverBackground: normalizeCoverBackground(
            persistedState?.coverBackground ?? current.coverBackground
          ),
          potato: { ...current.potato, ...(persistedState?.potato ?? {}) },
          discord: normalizeDiscord(persistedState?.discord ?? current.discord),
          scrobble: normalizeScrobble(persistedState?.scrobble ?? current.scrobble),
          perf: { ...current.perf, ...(persistedState?.perf ?? {}) },
          appearance: normalizeAppearance(persistedState?.appearance ?? current.appearance),
          appearancePresets: Array.isArray(persistedState?.appearancePresets)
            ? persistedState.appearancePresets
            : current.appearancePresets,
          // offline хранит entries и progress только в памяти, из стора приходят настройки
          offline: { ...current.offline, ...(persistedState?.offline ?? {}) },
          player: { ...current.player, ...(persistedState?.player ?? {}) },
          audio: { ...current.audio, ...(persistedState?.audio ?? {}) },
          profile: { ...current.profile, ...(persistedState?.profile ?? {}) },
          recs: persistedState?.recs
            ? {
                wave: {
                  ...current.recs.wave,
                  ...(persistedState.recs.wave ?? {}),
                  tracks: Array.isArray(persistedState.recs.wave?.tracks)
                    ? persistedState.recs.wave.tracks
                    : [],
                  buffer: Array.isArray(persistedState.recs.wave?.buffer)
                    ? persistedState.recs.wave.buffer
                    : [],
                  sections: Array.isArray(persistedState.recs.wave?.sections)
                    ? persistedState.recs.wave.sections
                    : [],
                  loading: false,
                  error: null,
                },
                mixes: {
                  ...current.recs.mixes,
                  ...(persistedState.recs.mixes ?? {}),
                  mixes: Array.isArray(persistedState.recs.mixes?.mixes)
                    ? persistedState.recs.mixes.mixes
                    : [],
                  loading: false,
                  error: null,
                },
                feedback: {
                  ...current.recs.feedback,
                  ...(persistedState.recs.feedback ?? {}),
                },
              }
            : current.recs,
        };
      },
      partialize: (s) => ({
        globalBinds: s.globalBinds,
        globalBindsEnabled: s.globalBindsEnabled,
        artistScores: s.artistScores,
        genreScores: s.genreScores,
        profile: s.profile,
        tracksPlayedCount: s.tracksPlayedCount,
        tracksCompletedCount: s.tracksCompletedCount,
        totalListenedMs: s.totalListenedMs,
        player: {
          volume: s.player.volume,
          shuffle: s.player.shuffle,
          repeat: s.player.repeat,
          currentTrack: s.player.currentTrack,
          position: s.player.position,
          autoplaySimilar: s.player.autoplaySimilar,
          discovery: s.player.discovery,
          waveStyle: s.player.waveStyle,
          lyricsEnabled: s.player.lyricsEnabled,
        },
        recs: {
          wave: { ...s.recs.wave, loading: false, error: null },
          mixes: { ...s.recs.mixes, loading: false, error: null },
          feedback: s.recs.feedback,
        },
        themeId: s.themeId,
        uiScale: s.uiScale,
        playlistSorts: s.playlistSorts,
        coverBackground: {
          enabled: s.coverBackground.enabled,
          amount: s.coverBackground.amount,
          opacity: s.coverBackground.opacity,
        },
        perf: s.perf,
        potato: s.potato,
        discord: s.discord,
        scrobble: s.scrobble,
        customPresets: s.customPresets,
        appearance: s.appearance,
        appearancePresets: s.appearancePresets,
        hideBindsWarning: s.hideBindsWarning,
        settingsTab: s.settingsTab,
        settingsAudioSection: s.settingsAudioSection,
        settingsAppearanceSection: s.settingsAppearanceSection,
        settingsScroll: s.settingsScroll,
        proxy: {
          mode: s.proxy.mode,
          custom: s.proxy.custom,
          zapret: {
            batPath: s.proxy.zapret.batPath,
            folder: s.proxy.zapret.folder,
          },
        },
        offline: {
          cacheEnabled: s.offline.cacheEnabled,
          quality: s.offline.quality,
          autoSave: s.offline.autoSave,
          cacheLimitMb: s.offline.cacheLimitMb,
          cacheMaxAgeDays: s.offline.cacheMaxAgeDays,
          playAltUploads: s.offline.playAltUploads,
          altUploadsCrossSource: s.offline.altUploadsCrossSource,
        },
        audio: {
          outputDevice: s.audio.outputDevice,
          normalization: s.audio.normalization,
          normalizationTargetLufs: s.audio.normalizationTargetLufs,
          normalizationMode: s.audio.normalizationMode,
          eqEnabled: s.audio.eqEnabled,
          eqPreampDb: s.audio.eqPreampDb,
          eqBands: s.audio.eqBands,
          eqPreset: s.audio.eqPreset,
          speed: s.audio.speed,
          pitchSemitones: s.audio.pitchSemitones,
          linked: s.audio.linked,
          transition: s.audio.transition,
          crossfadeSecs: s.audio.crossfadeSecs,
          gaplessStrength: s.audio.gaplessStrength,
        },
        queue: (() => {
          const total = s.queue.tracks.length;
          const start = Math.max(
            0,
            Math.min(s.queue.currentIndex - QUEUE_PERSIST_BEHIND, total - QUEUE_PERSIST_MAX)
          );
          const tracks = s.queue.tracks
            .slice(start, start + QUEUE_PERSIST_MAX)
            .map((t: any) => ({
              id: t.id,
              title: t.title,
              // источник и youtube id обязательны: без них очередь после рестарта
              // становится soundcloud и трек ищется не там
              source: t.source,
              external_id: t.external_id,
              // user целиком это половина веса записи, для очереди хватает этих полей
              user: t.user && {
                id: t.user.id,
                username: t.user.username,
                avatar_url: t.user.avatar_url,
                permalink_url: t.user.permalink_url,
                verified: t.user.verified,
              },
              duration: t.duration,
              artwork_url: t.artwork_url,
              permalink_url: t.permalink_url,
              genre: t.genre,
              playback_count: t.playback_count,
            }));
          return {
            tracks,
            // индекс пересчитывается в координаты окна, иначе восстановление
            // уедет на другой трек
            currentIndex: Math.max(0, s.queue.currentIndex - start),
            source: s.queue.source,
          };
        })(),
      }),
    }
  )
);