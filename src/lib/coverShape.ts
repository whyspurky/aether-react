import { useStore } from '@store/store';
import type { CoverShape } from '@store/slices/appearance';

// одна форма обложки на всё приложение: списки, карточки, рельс, полоса плеера
export function coverShapeClass(shape: CoverShape): string {
  if (shape === 'circle') return 'rounded-full';
  if (shape === 'square') return 'rounded-none';
  if (shape === 'frame') return 'rounded-md ring-1 ring-border-visible';
  return 'rounded-md';
}

export function useCoverShapeClass(): string {
  return coverShapeClass(useStore((s) => s.appearance.player.coverShape));
}
