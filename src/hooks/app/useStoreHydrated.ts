import { useEffect, useState } from 'react';
import { useStore } from '@store/store';

// стор гидрируется асинхронно и до этого отдаёт дефолты: по этому флагу
// компоненты не рисуют сохранённый вид раньше времени
export function useStoreHydrated(): boolean {
  const [hydrated, setHydrated] = useState(() => useStore.persist.hasHydrated());

  useEffect(() => {
    if (hydrated) return;
    const unsub = useStore.persist.onFinishHydration(() => setHydrated(true));
    // гидратация могла закончиться между рендером и эффектом
    if (useStore.persist.hasHydrated()) setHydrated(true);
    return unsub;
  }, [hydrated]);

  return hydrated;
}
