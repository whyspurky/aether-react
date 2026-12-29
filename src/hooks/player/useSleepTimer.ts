import { useEffect } from 'react';
import { api } from '@lib/api';
import { useStore } from '@store/store';
import { useSleepTimer as useSleepTimerState } from '@store/sleepTimer';
import { toast } from '@components/ui/Toast';

const FADE_MS = 8000;
const TICK_MS = 100;

// таймер сна: последние 8 секунд плавно опускает громкость, потом ставит паузу
export function useSleepTimer() {
  const endsAt = useSleepTimerState((s) => s.endsAt);
  const cancel = useSleepTimerState((s) => s.cancel);

  useEffect(() => {
    if (endsAt === null) return;

    let done = false;
    let fading = false;
    let lastSent: number | null = null;
    let wakeTimer: number | null = null;
    let fadeTimer: number | null = null;

    const clearTimers = () => {
      if (wakeTimer !== null) {
        window.clearTimeout(wakeTimer);
        wakeTimer = null;
      }
      if (fadeTimer !== null) {
        window.clearInterval(fadeTimer);
        fadeTimer = null;
      }
    };

    const restore = () => {
      if (!fading) return;
      fading = false;
      lastSent = null;
      void api.setVolume(useStore.getState().player.volume).catch(() => {});
    };

    const expire = () => {
      wakeTimer = null;
      const state = useStore.getState().player;
      // трек еще грузится: дождемся, иначе пауза не сработает
      if (state.isLoading) {
        if (fadeTimer !== null) {
          window.clearInterval(fadeTimer);
          fadeTimer = null;
        }
        wakeTimer = window.setTimeout(expire, TICK_MS);
        return;
      }
      done = true;
      clearTimers();
      restore();
      if (state.isPlaying) void useStore.getState().togglePlay();
      cancel();
      toast('таймер сна', state.isPlaying ? 'воспроизведение остановлено' : 'уже на паузе');
    };

    const tick = () => {
      if (done) return;
      const remaining = endsAt - Date.now();
      const state = useStore.getState().player;
      if (remaining <= 0) {
        expire();
        return;
      }
      if (remaining > FADE_MS || !state.isPlaying) {
        restore();
        return;
      }
      fading = true;
      const factor = Math.max(0, remaining / FADE_MS);
      const next = Math.max(0, Math.round(state.volume * factor));
      if (next === lastSent) return;
      lastSent = next;
      void api.setVolume(next).catch(() => {});
    };

    const beginFade = () => {
      wakeTimer = null;
      tick();
      if (!done && wakeTimer === null) fadeTimer = window.setInterval(tick, TICK_MS);
    };

    // до окна затухания не просыпаемся вообще: один timeout вместо 10 пробуждений в секунду
    const remaining = endsAt - Date.now();
    if (remaining > FADE_MS) {
      wakeTimer = window.setTimeout(beginFade, remaining - FADE_MS);
    } else {
      tick();
      if (!done && wakeTimer === null) fadeTimer = window.setInterval(tick, TICK_MS);
    }

    return () => {
      done = true;
      clearTimers();
      restore();
    };
  }, [endsAt, cancel]);
}
