import { useEffect } from 'react';
import { listen } from '@tauri-apps/api/event';
import { api } from '@lib/api';
import { useStore } from '@store/store';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';
import type { TrackSource } from '@store/types';

const DEBOUNCE_MS = 500;
const SOURCES: TrackSource[] = ['soundcloud', 'ytmusic'];

// свой client_id хранится в rust, фронт только держит поле и пересылает при изменении
// статусы входа тянем на старте и по событию auth:changed из rust
export function useAuthSync() {
  const clientId = useStore((s) => s.auth.soundcloud.clientId);
  const setAuthStatus = useStore((s) => s.setAuthStatus);
  const hydrated = useStoreHydrated();

  useEffect(() => {
    if (!hydrated) return;
    const t = setTimeout(async () => {
      try {
        await api.authSetClientId(clientId);
      } catch {}
    }, DEBOUNCE_MS);

    return () => clearTimeout(t);
  }, [clientId, hydrated]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    const load = async () => {
      for (const source of SOURCES) {
        try {
          const status = await api.authStatus(source);
          if (!disposed) setAuthStatus(source, status);
        } catch {}
      }
    };

    load();
    listen<boolean>('auth:changed', () => {
      void load();
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [setAuthStatus]);
}
