import type { CSSProperties } from 'react';

// обложки нет: детерминированный градиент из seed плюс мелкий шум-точка,
// чтобы коллажи и рельсы не рассыпались на серые квадраты
export function fallbackArtStyle(seed: string | number): CSSProperties {
  const key = String(seed);
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  const hue = hash % 360;
  const hue2 = (hue + 36 + ((hash >> 9) % 84)) % 360;
  return {
    backgroundColor: `hsl(${hue} 36% 20%)`,
    backgroundImage:
      'radial-gradient(rgba(255,255,255,0.07) 1px, transparent 1.2px),' +
      `linear-gradient(140deg, hsl(${hue} 42% 32%), hsl(${hue2} 50% 13%))`,
    backgroundSize: '5px 5px, cover',
  };
}
