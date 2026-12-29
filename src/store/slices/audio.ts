import type { SliceCreator } from './root';
import type { EqBand, NormalizationMode, TransitionMode } from '@store/types';

import { EQ_PRESETS, createBandsFromPreset, createDefaultEqBands } from '@lib/eqPresets';

export interface AudioState {
  outputDevice: string;
  normalization: boolean;
  normalizationTargetLufs: number;
  normalizationMode: NormalizationMode;
  eqEnabled: boolean;
  eqPreampDb: number;
  eqBands: EqBand[];
  eqPreset: string;
  speed: number;
  // компенсация копии-варианта (слоу/спид ап): эффективная скорость это speed * autoSpeed.
  // в файл не пишется: это внутренняя поправка, а не выбор пользователя
  autoSpeed: number;
  pitchSemitones: number;
  linked: boolean;
  transition: TransitionMode;
  crossfadeSecs: number;
  gaplessStrength: number;
}

export interface AudioSlice {
  audio: AudioState;
  setOutputDevice: (id: string) => void;
  setNormalization: (enabled: boolean) => void;
  setNormalizationTargetLufs: (lufs: number) => void;
  setNormalizationMode: (mode: NormalizationMode) => void;
  setEqEnabled: (enabled: boolean) => void;
  setEqPreset: (preset: string) => void;
  setEqBand: (id: number, patch: Partial<EqBand>) => void;
  setEqBandGain: (id: number, gainDb: number) => void;
  addEqBand: () => void;
  removeEqBand: (id: number) => void;
  setEqPreamp: (gain: number) => void;
  resetEq: () => void;
  setSpeed: (speed: number) => void;
  setAutoSpeed: (speed: number) => void;
  setPitchSemitones: (semitones: number) => void;
  setLinked: (linked: boolean) => void;
  setTransition: (mode: TransitionMode) => void;
  setCrossfadeSecs: (seconds: number) => void;
  setGaplessStrength: (strength: number) => void;
}

export const createAudioSlice: SliceCreator<AudioSlice> = (set, _get) => ({
  audio: {
    outputDevice: '',
    normalization: false,
    normalizationTargetLufs: -14,
    normalizationMode: 'accurate',
    eqEnabled: false,
    eqPreampDb: 0,
    eqBands: createDefaultEqBands(),
    eqPreset: 'flat',
    speed: 1,
    autoSpeed: 1,
    pitchSemitones: 0,
    linked: true,
    transition: 'off',
    crossfadeSecs: 4,
    gaplessStrength: 3,
  } as AudioState,

  setOutputDevice: (outputDevice: string) =>
    set((s) => ({ audio: { ...s.audio, outputDevice } })),

  setNormalization: (normalization: boolean) =>
    set((s) => ({ audio: { ...s.audio, normalization } })),

  setNormalizationTargetLufs: (normalizationTargetLufs: number) =>
    set((s) => ({
      audio: {
        ...s.audio,
        normalizationTargetLufs: Math.max(-18, Math.min(-9, normalizationTargetLufs)),
      },
    })),

  setNormalizationMode: (normalizationMode: NormalizationMode) =>
    set((s) => ({ audio: { ...s.audio, normalizationMode } })),

  setEqEnabled: (eqEnabled: boolean) =>
    set((s) => ({ audio: { ...s.audio, eqEnabled } })),

  setEqPreset: (presetId: string) =>
    set((s) => {
      if (presetId === 'custom') return s;
      const preset = EQ_PRESETS.find((item) => item.id === presetId);
      if (!preset) return s;
      return {
        audio: {
          ...s.audio,
          eqPreset: preset.id,
          eqBands: createBandsFromPreset(preset),
        },
      };
    }),

  setEqBand: (id: number, patch: Partial<EqBand>) =>
    set((s) => ({
      audio: {
        ...s.audio,
        eqPreset: 'custom',
        eqBands: s.audio.eqBands.map((band: EqBand) =>
          band.id === id
            ? {
                ...band,
                ...patch,
                freq:
                  patch.freq === undefined
                    ? band.freq
                    : Math.max(20, Math.min(20000, patch.freq)),
                gainDb:
                  patch.gainDb === undefined
                    ? band.gainDb
                    : Math.max(-18, Math.min(18, patch.gainDb)),
                q: patch.q === undefined ? band.q : Math.max(0.1, Math.min(10, patch.q)),
              }
            : band
        ),
      },
    })),

  setEqBandGain: (id: number, gainDb: number) =>
    set((s) => ({
      audio: {
        ...s.audio,
        eqPreset: 'custom',
        eqBands: s.audio.eqBands.map((band: EqBand) =>
          band.id === id
            ? { ...band, gainDb: Math.max(-18, Math.min(18, gainDb)) }
            : band
        ),
      },
    })),

  addEqBand: () =>
    set((s) => {
      if (s.audio.eqBands.length >= 24) return s;
      const nextId =
        s.audio.eqBands.reduce((max: number, band: EqBand) => Math.max(max, band.id), 0) + 1;
      const band: EqBand = {
        id: nextId,
        enabled: true,
        kind: 'peaking',
        freq: 1000,
        gainDb: 0,
        q: 1.414,
      };
      return {
        audio: { ...s.audio, eqPreset: 'custom', eqBands: [...s.audio.eqBands, band] },
      };
    }),

  removeEqBand: (id: number) =>
    set((s) => ({
      audio: {
        ...s.audio,
        eqPreset: 'custom',
        eqBands: s.audio.eqBands.filter((band: EqBand) => band.id !== id),
      },
    })),

  setEqPreamp: (eqPreampDb: number) =>
    set((s) => ({
      audio: {
        ...s.audio,
        eqPreset: 'custom',
        eqPreampDb: Math.max(-12, Math.min(6, eqPreampDb)),
      },
    })),

  resetEq: () =>
    set((s) => ({
      audio: {
        ...s.audio,
        eqPreset: 'flat',
        eqPreampDb: 0,
        eqBands: createDefaultEqBands(),
      },
    })),

  setSpeed: (speed: number) =>
    set((s) => {
      const nextSpeed = Math.max(0.5, Math.min(2, speed));
      return {
        audio: {
          ...s.audio,
          speed: nextSpeed,
          // автокомпенсацию копии не сбрасываем: ручная скорость умножается на расхождение трека
          pitchSemitones: s.audio.linked
            ? 12 * Math.log2(nextSpeed)
            : s.audio.pitchSemitones,
        },
      };
    }),

  setAutoSpeed: (speed: number) =>
    set((s) => ({
      audio: { ...s.audio, autoSpeed: Math.max(0.5, Math.min(2, speed)) },
    })),

  setPitchSemitones: (pitchSemitones: number) =>
    set((s) => {
      const nextPitch = Math.max(-12, Math.min(12, pitchSemitones));
      if (!s.audio.linked) {
        return { audio: { ...s.audio, pitchSemitones: nextPitch } };
      }
      const nextSpeed = Math.max(0.5, Math.min(2, 2 ** (nextPitch / 12)));
      return {
        audio: {
          ...s.audio,
          speed: nextSpeed,
          // автокомпенсация копии остаётся: ручной питч задаёт темп относительно оригинала
          pitchSemitones: 12 * Math.log2(nextSpeed),
        },
      };
    }),

  setLinked: (linked: boolean) =>
    set((s) => ({
      audio: {
        ...s.audio,
        linked,
        pitchSemitones: linked
          ? 12 * Math.log2(s.audio.speed)
          : s.audio.pitchSemitones,
      },
    })),

  setTransition: (transition: TransitionMode) =>
    set((s) => ({
      audio: { ...s.audio, transition },
      // переход всегда готовит следующий трек, флаг не должен его выключать
      perf: transition !== 'off' ? { ...s.perf, nextTrackPrep: true } : s.perf,
    })),

  setCrossfadeSecs: (crossfadeSecs: number) =>
    set((s) => ({
      audio: {
        ...s.audio,
        crossfadeSecs: Math.max(1, Math.min(12, crossfadeSecs)),
      },
    })),

  setGaplessStrength: (gaplessStrength: number) =>
    set((s) => ({
      audio: {
        ...s.audio,
        gaplessStrength: Math.max(1, Math.min(5, Math.round(gaplessStrength))),
      },
    })),
});
