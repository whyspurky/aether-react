import { useEffect } from 'react';
import { listen } from '@tauri-apps/api/event';
import { api } from '@lib/api';
import { useStore } from '@store/store';
import { useStoreHydrated } from '@hooks/app/useStoreHydrated';

// связь с иконкой трея: меню шлет события в окно, настройки и статус уходят в rust
export function useTray() {
  const trayOnClose = useStore((s) => s.appearance.layout.trayOnClose);
  const isPlaying = useStore((s) => s.player.isPlaying);
  const hydrated = useStoreHydrated();

  useEffect(() => {
    if (!hydrated) return;
    api.traySetClose(trayOnClose).catch(() => {});
  }, [hydrated, trayOnClose]);

  useEffect(() => {
    if (!hydrated) return;
    api.traySetPlaying(isPlaying).catch(() => {});
  }, [hydrated, isPlaying]);

  useEffect(() => {
    let disposed = false;
    let unlisten: Array<() => void> = [];

    void (async () => {
      try {
        const offToggle = await listen('tray:toggle-play', () => {
          void useStore.getState().togglePlay();
        });
        const offNext = await listen('tray:next', () => {
          void useStore.getState().nextTrack(true);
        });
        if (disposed) {
          offToggle();
          offNext();
          return;
        }
        unlisten = [offToggle, offNext];
      } catch {}
    })();

    return () => {
      disposed = true;
      for (const off of unlisten) off();
      unlisten = [];
    };
  }, []);
}
