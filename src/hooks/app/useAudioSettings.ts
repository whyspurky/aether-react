import { useEffect } from 'react';
import { api } from '@lib/api';
import {
  setAltCrossSourceEnabled,
  setAltExclusions,
  setAltUploadsEnabled,
} from '@lib/altUpload';
import { useStore } from '@store/store';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';

export function useAudioSettings() {
  const hydrated = useStoreHydrated();
  const normalization = useStore((s) => s.audio.normalization);
  const normalizationTargetLufs = useStore((s) => s.audio.normalizationTargetLufs);
  const normalizationMode = useStore((s) => s.audio.normalizationMode);
  const speed = useStore((s) => s.audio.speed);
  const autoSpeed = useStore((s) => s.audio.autoSpeed);
  const pitchSemitones = useStore((s) => s.audio.pitchSemitones);
  const linked = useStore((s) => s.audio.linked);
  const transition = useStore((s) => s.audio.transition);
  const crossfadeSecs = useStore((s) => s.audio.crossfadeSecs);
  const gaplessStrength = useStore((s) => s.audio.gaplessStrength);
  const eqEnabled = useStore((s) => s.audio.eqEnabled);
  const eqPreampDb = useStore((s) => s.audio.eqPreampDb);
  const eqBands = useStore((s) => s.audio.eqBands);
  const playAltUploads = useStore((s) => s.offline.playAltUploads);
  const altUploadsCrossSource = useStore((s) => s.offline.altUploadsCrossSource);
  const dislikedTracks = useStore((s) => s.profile.dislikedTracks);
  const dislikedArtists = useStore((s) => s.profile.dislikedArtists);

  // копии и дизлайки живут в lib без стора: флаг и исключения толкаем сюда
  useEffect(() => {
    if (!hydrated) return;
    setAltUploadsEnabled(playAltUploads);
    setAltCrossSourceEnabled(altUploadsCrossSource);
    setAltExclusions(dislikedTracks, dislikedArtists);
  }, [hydrated, playAltUploads, altUploadsCrossSource, dislikedTracks, dislikedArtists]);

  useEffect(() => {
    if (!hydrated) return;
    // движок сам умножает базу пользователя на компенсацию копии
    api
      .setAudioSettings({
        normalization,
        normalizationTargetLufs,
        normalizationMode,
        speed,
        speedRatio: autoSpeed,
        pitchSemitones,
        linked,
        transition,
        crossfadeSecs,
        gaplessStrength,
      })
      .catch(() => {});
  }, [
    hydrated,
    normalization,
    normalizationTargetLufs,
    normalizationMode,
    speed,
    autoSpeed,
    pitchSemitones,
    linked,
    transition,
    crossfadeSecs,
    gaplessStrength,
  ]);

  useEffect(() => {
    if (!hydrated) return;
    const timer = window.setTimeout(() => {
      api
        .setEq({ enabled: eqEnabled, preampDb: eqPreampDb, bands: eqBands })
        .catch(() => {});
    }, 120);
    return () => window.clearTimeout(timer);
  }, [hydrated, eqEnabled, eqPreampDb, eqBands]);
}
