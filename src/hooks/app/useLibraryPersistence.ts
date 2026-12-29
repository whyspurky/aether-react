import { useEffect, useRef } from 'react';
import { scheduleLibrarySave, takeLibrarySavedBaseline } from '@lib/store/libraryStorage';
import { useStore } from '@store/store';

// общий persist больше не хранит библиотеку: пишем ее отдельным файлом.
// история и плейлисты ходят отдельными командами (library_history_*,
// library_playlist_*), поэтому снапшот целиком гоняем только на лайках.
// любое полное сохранение переписывает и плейлисты из стора, то есть
// подтягивает за собой все, что точечные команды могли пропустить
export function useLibraryPersistence() {
  const library = useStore((s) => s.library);
  const hydrated = useStore((s) => s.libraryHydrated);
  const saved = useRef<unknown>(null);

  useEffect(() => {
    if (!hydrated) return;
    if (saved.current === library.favorites) return;
    if (saved.current === null) {
      const baseline = takeLibrarySavedBaseline();
      if (baseline && baseline.favorites === library.favorites) {
        saved.current = library.favorites;
        return;
      }
    }
    saved.current = library.favorites;
    scheduleLibrarySave(library);
  }, [library, hydrated]);
}
