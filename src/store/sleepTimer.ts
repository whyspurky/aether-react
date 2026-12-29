import { create } from 'zustand';

interface SleepTimerState {
  endsAt: number | null;
  minutes: number | null;
  start: (minutes: number) => void;
  cancel: () => void;
}

// таймер сна живёт только в текущей сессии, переживать перезапуск ему незачем
export const useSleepTimer = create<SleepTimerState>((set) => ({
  endsAt: null,
  minutes: null,
  start: (minutes) => set({ endsAt: Date.now() + minutes * 60_000, minutes }),
  cancel: () => set({ endsAt: null, minutes: null }),
}));
