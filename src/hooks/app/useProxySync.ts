import { useEffect, useRef, useState } from 'react';
import { api } from '@lib/api';
import { useStore } from '@store/store';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';

const DEBOUNCE_MS = 500;

// первый sync применяет сохранённый маршрут до стартовых сетевых эффектов,
// последующие правки настроек уже можно дебаунсить
let proxyReady = false;
const proxyReadyListeners = new Set<() => void>();

function markProxyReady(): void {
  if (proxyReady) return;
  proxyReady = true;
  proxyReadyListeners.forEach((listener) => listener());
  proxyReadyListeners.clear();
}

export function useProxyReady(): boolean {
  const [ready, setReady] = useState(proxyReady);
  useEffect(() => {
    if (proxyReady) {
      setReady(true);
      return;
    }
    const listener = () => setReady(true);
    proxyReadyListeners.add(listener);
    return () => {
      proxyReadyListeners.delete(listener);
    };
  }, []);
  return ready;
}

export function useProxySync() {
  const proxyMode = useStore((s) => s.proxy.mode);
  const customProxy = useStore((s) => s.proxy.custom);
  const hydrated = useStoreHydrated();
  const appliedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;
    const initial = appliedRef.current === null;

    const apply = async () => {
      try {
        let signature: string;
        if (proxyMode === 'custom') {
          const host = customProxy.host.trim();
          if (!host || customProxy.port <= 0) return;
          signature = JSON.stringify([
            'custom',
            customProxy.type,
            host,
            customProxy.port,
            customProxy.username,
            customProxy.password,
          ]);
          if (appliedRef.current === signature) return;
          await api.proxySetCustom({
            kind: customProxy.type,
            host,
            port: customProxy.port,
            username: customProxy.username,
            password: customProxy.password,
          });
        } else if (proxyMode === 'builtin') {
          signature = 'builtin';
          if (appliedRef.current === signature) return;
          await api.proxySetBuiltin();
        } else {
          signature = 'off';
          if (appliedRef.current === signature) return;
          await api.proxyClear();
        }
        if (!cancelled) appliedRef.current = signature;
      } catch {
      } finally {
        // ошибка применения не должна навсегда останавливать загрузку данных
        if (initial && !cancelled) markProxyReady();
      }
    };

    if (initial) {
      void apply();
      return () => {
        cancelled = true;
      };
    }

    const t = setTimeout(() => {
      void apply();
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [
    hydrated,
    proxyMode,
    customProxy.type,
    customProxy.host,
    customProxy.port,
    customProxy.username,
    customProxy.password,
  ]);
}
