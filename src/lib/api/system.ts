import { invoke } from '@tauri-apps/api/core';

export const systemApi = {
  setKeepAwake: async (active: boolean): Promise<void> => {
    await invoke('set_keep_awake', { active });
  },
  autostartGet: async (): Promise<boolean> => await invoke<boolean>('autostart_get'),
  autostartSet: async (enabled: boolean): Promise<void> => {
    await invoke('autostart_set', { enabled });
  },
  traySetClose: async (enabled: boolean): Promise<void> => {
    await invoke('tray_set_close', { enabled });
  },
  traySetPlaying: async (playing: boolean): Promise<void> => {
    await invoke('tray_set_playing', { playing });
  },
  miniToggle: async (): Promise<boolean> => await invoke<boolean>('mini_toggle'),
  miniSetAuto: async (enabled: boolean): Promise<void> => {
    await invoke('mini_set_auto', { enabled });
  },
  miniClose: async (): Promise<void> => {
    await invoke('mini_close');
  },
};
