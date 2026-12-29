import { useEffect, useRef } from 'react';
import { useStore } from '@store/store';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';
import { themes, DEFAULT_THEME_ID, type ThemeColors } from '@/theme/themes';
import {
  borderAlphaColors,
  deriveAccent,
  lightThemeColors,
  toneColors,
} from '@lib/appearance/color';
import { applyThemeVars, extractCoverAccent } from '@lib/appearance/apply';

// цвета собираются по порядку: база темы, светлый вариант, акцент, тон, границы.
// акцент из обложки доезжает асинхронно и заменяет цвет темы только когда
// реально прочитан: выдуманный оттенок выглядел как чужая тема
export function useTheme() {
  const themeId = useStore((s) => s.themeId);
  const appearance = useStore((s) => s.appearance);
  const artworkUrl = useStore(
    (s) => s.player.currentTrack?.artwork_url || s.player.currentTrack?.user?.avatar_url || ''
  );
  const coverAccentRef = useRef<string | null>(null);

  const base: ThemeColors = (() => {
    const customTheme = appearance.theme.customThemes.find((item) => item.id === themeId);
    if (customTheme) return customTheme.colors;
    return (themes[themeId] || themes[DEFAULT_THEME_ID]).colors;
  })();

  const accentMode = appearance.theme.accentMode;
  const hydrated = useStoreHydrated();

  useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;

    const build = (coverAccent: string | null): ThemeColors => {
      let colors = appearance.theme.light ? lightThemeColors(base) : base;

      if (accentMode === 'custom') {
        colors = { ...colors, accent: deriveAccent(appearance.theme.accentHex) };
      } else if (accentMode === 'cover' && coverAccent) {
        colors = { ...colors, accent: deriveAccent(coverAccent) };
      }

      const contrast = appearance.access.highContrast
        ? Math.min(140, appearance.theme.accentContrast * 1.25)
        : appearance.theme.accentContrast;

      colors = toneColors(colors, appearance.theme.accentSaturation, contrast);
      return borderAlphaColors(colors, appearance.shape.borderAlpha);
    };

    // пока обложка не прочитана показываем цвет темы, без подмены на лету
    applyThemeVars(build(coverAccentRef.current));

    if (accentMode !== 'cover' || !artworkUrl) return;

    void extractCoverAccent(artworkUrl).then((accent) => {
      if (cancelled) return;
      coverAccentRef.current = accent;
      if (!accent) return;
      applyThemeVars(build(accent));
    });

    return () => {
      cancelled = true;
    };
  }, [base, accentMode, appearance, artworkUrl, hydrated]);
}
