import type { CSSProperties } from 'react';
import type { Playlist, PlaylistCoverCrop } from '@store/types';

export const COVER_CROP_MIN_ZOOM = 1;
export const COVER_CROP_MAX_ZOOM = 4;
export const DEFAULT_COVER_CROP: PlaylistCoverCrop = { zoom: 1, offsetX: 0, offsetY: 0 };

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

export function normalizeCoverCrop(
  crop?: Partial<PlaylistCoverCrop> | null
): PlaylistCoverCrop {
  const rawZoom = Number(crop?.zoom);
  const zoom = Number.isFinite(rawZoom)
    ? clamp(rawZoom, COVER_CROP_MIN_ZOOM, COVER_CROP_MAX_ZOOM)
    : 1;
  if (zoom <= 1.001) return { ...DEFAULT_COVER_CROP };
  const rawX = Number(crop?.offsetX);
  const rawY = Number(crop?.offsetY);
  return {
    zoom,
    offsetX: clamp(Number.isFinite(rawX) ? rawX : 0, -1, 1),
    offsetY: clamp(Number.isFinite(rawY) ? rawY : 0, -1, 1),
  };
}

export function isDefaultCoverCrop(crop?: Partial<PlaylistCoverCrop> | null): boolean {
  return normalizeCoverCrop(crop).zoom === 1;
}

// сдвиг в процентах от квадрата обложки: на краю картинка не должна открывать пустоту
export function coverCropShift(crop?: Partial<PlaylistCoverCrop>): { x: number; y: number; zoom: number } {
  const normalized = normalizeCoverCrop(crop);
  const span = ((normalized.zoom - 1) / 2) * 100;
  return {
    x: normalized.offsetX * span,
    y: normalized.offsetY * span,
    zoom: normalized.zoom,
  };
}

export function coverCropTransform(crop?: Partial<PlaylistCoverCrop>): string {
  const { x, y, zoom } = coverCropShift(crop);
  if (zoom === 1) return 'none';
  return `translate(${x}%, ${y}%) scale(${zoom})`;
}

// для картинок в списках: отдельные свойства translate/scale не конфликтуют с ховерным transform
export function coverCropStyle(crop?: Partial<PlaylistCoverCrop>): CSSProperties | undefined {
  const { x, y, zoom } = coverCropShift(crop);
  if (zoom === 1) return undefined;
  return {
    translate: `${x}% ${y}%`,
    scale: String(zoom),
  } as CSSProperties;
}

export function playlistCoverStyle(playlist: Playlist): CSSProperties | undefined {
  if (!playlist.customArtworkUrl) return undefined;
  return coverCropStyle(playlist.coverCrop);
}
