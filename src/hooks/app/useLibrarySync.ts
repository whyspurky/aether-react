import { useEffect } from 'react';
import { api } from '@lib/api';
import type { LibrarySnapshot } from '@/features/library/model';
import { takeLegacyLibrary } from '@lib/store/legacyLibrary';
import { markLibraryPersisted } from '@lib/store/libraryStorage';
import { useStore } from '@store/store';

function isEmpty(snapshot: LibrarySnapshot): boolean {
  return (
    snapshot.favorites.length === 0 &&
    snapshot.history.length === 0 &&
    snapshot.playlists.length === 0
  );
}

async function waitForHydration(): Promise<void> {
  if (useStore.persist.hasHydrated()) return;

  await new Promise<void>((resolve) => {
    const unsubscribe = useStore.persist.onFinishHydration(() => {
      unsubscribe();
      resolve();
    });
  });
}

// библиотека живет отдельно от общего стора: сначала бекенд, потом старый файл
export function useLibrarySync() {
  useEffect(() => {
    let cancelled = false;
    // библиотека отдельный файл: читаем параллельно с гидратацией основного стора
    const loaded = api.libraryLoad().catch((error) => {
      console.warn('[library] load failed', error);
      return null;
    });

    (async () => {
      await waitForHydration();
      if (cancelled) return;

      const snapshot = await loaded;
      if (cancelled) return;
      // пустой новый файл не должен затирать старую библиотеку
      if (snapshot && !isEmpty(snapshot)) {
        takeLegacyLibrary();
        useStore.getState().hydrateLibrary(snapshot);
        markLibraryPersisted(useStore.getState().library);
        return;
      }

      const legacy = takeLegacyLibrary();
      const current = legacy ?? useStore.getState().library;

      let saved = false;
      try {
        await api.librarySave(current);
        saved = true;
      } catch (error) {
        console.warn('[library] migration failed', error);
      }

      if (cancelled) return;
      useStore.getState().hydrateLibrary(current);
      // если миграция не записалась, обычный persist ниже повторит сохранение
      if (saved) markLibraryPersisted(useStore.getState().library);
    })();

    return () => {
      cancelled = true;
    };
  }, []);
}
