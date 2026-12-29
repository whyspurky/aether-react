import { useEffect, useState } from 'react';
import { coverPalette, type CoverPalette } from '@lib/coverPalette';

// палитра текущей обложки: нужна только фону, поэтому считается по url
// и переиспользуется из кэша модуля
export function useCoverPalette(url: string | null | undefined): CoverPalette | null {
  const [palette, setPalette] = useState<CoverPalette | null>(null);

  useEffect(() => {
    if (!url) {
      setPalette(null);
      return;
    }
    let alive = true;
    coverPalette(url).then((result) => {
      if (alive) setPalette(result);
    });
    return () => {
      alive = false;
    };
  }, [url]);

  return palette;
}
