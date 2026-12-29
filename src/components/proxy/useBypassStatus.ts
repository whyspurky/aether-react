import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@lib/api';
import type { BypassStatus } from '@lib/api/proxy';

export const EMPTY_BYPASS: BypassStatus = {
  running: false,
  port: null,
  clients: 0,
  routes: [],
  uploaded: 0,
  downloaded: 0,
  plans: [],
};

export function useBypassStatus(enabled: boolean) {
  const [status, setStatus] = useState<BypassStatus>(EMPTY_BYPASS);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const next = await api.bypassStatus();
      if (!alive.current) return;
      setStatus(next);
      setError(null);
    } catch (e) {
      if (!alive.current) return;
      setError(typeof e === 'string' ? e : 'не удалось получить состояние обхода');
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    load();
    const timer = setInterval(load, 2000);
    return () => clearInterval(timer);
  }, [enabled, load]);

  const refresh = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await api.bypassRefresh();
      if (!alive.current) return;
      setStatus(next);
      setError(null);
    } catch (e) {
      if (!alive.current) return;
      setError(typeof e === 'string' ? e : 'не удалось перепроверить маршруты');
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [busy]);

  return { status, error, busy, refresh };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} б`;
  if (bytes < 1024 * 1024) {
    const value = bytes / 1024;
    return `${Number.isInteger(value) ? value : value.toFixed(1)} кбайт`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} мбайт`;
}
