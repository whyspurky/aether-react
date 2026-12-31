import { useEffect } from 'react';
import { api } from '@lib/api';
import { useStore } from '@store/store';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';
import type { Track } from '@store/types';

// серверная история и id лайков soundcloud: запросы только для вошедшего аккаунта,
// ошибки не должны ломать локальный профиль
export function useServerProfileSync() {
  const hydrated = useStoreHydrated();
  const loggedIn = useStore((s) => s.auth.soundcloud.loggedIn && s.auth.soundcloud.sessionAlive);
  const userId = useStore((s) => s.auth.soundcloud.user?.id ?? null);

  useEffect(() => {
    if (!hydrated || !loggedIn) return;
    let cancelled = false;

    (async () => {
      const [history, likedIds] = await Promise.all([
        api
          .myPlayHistory(50)
          .then((page) => page.collection as Track[] | null)
          .catch(() => null),
        api.myTrackLikesIds(100).catch(() => null),
      ]);
      if (cancelled) return;
      // null это ошибка запроса: старые данные в профиле и likes не трогаем
      if (likedIds) useStore.getState().setLikes(likedIds);
      const historyTracks = history ?? [];
      const likes = likedIds ?? [];
      if (historyTracks.length || likes.length) {
        useStore.getState().mergeServerTaste(historyTracks, likes);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [hydrated, loggedIn, userId]);
}
