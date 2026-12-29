// живая позиция для решений внутри стора: сам стор на каждом тике больше не обновляется,
// иначе persist сериализует и пишет весь стор раз в секунду
let livePosition = 0;
const listeners = new Set<() => void>();

export const setLivePosition = (position: number) => {
  if (position === livePosition) return;
  livePosition = position;
  // полосы на паузе не опрашивают себя таймером: изменение позиции будит их сразу
  listeners.forEach((listener) => listener());
};

export const getLivePosition = () => livePosition;

export const subscribeLivePosition = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

// пока seek летит в движок, старые position-tick не должны откатывать полосу
let seekLockUntil = 0;

export const getSeekLock = () => seekLockUntil;

// отсчет от момента отправки: ответ может прийти дольше фиксированных 400 мс
export const noteSeekSent = (timeoutMs: number) => {
  seekLockUntil = performance.now() + timeoutMs;
};

export const noteSeekSettled = (settleMs: number) => {
  seekLockUntil = performance.now() + settleMs;
};
