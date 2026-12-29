import { create } from 'zustand';

interface QueueDrawerState {
  open: boolean;
  toggle: () => void;
  close: () => void;
}

// отдельный стор: очередь доступна с любой страницы, в persist не пишется
export const useQueueDrawer = create<QueueDrawerState>((set) => ({
  open: false,
  toggle: () => set((s) => ({ open: !s.open })),
  close: () => set({ open: false }),
}));
