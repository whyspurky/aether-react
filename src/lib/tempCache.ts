import { api } from '@lib/api';

// прослушанный трек убираем из temp: кэш нужен только текущему и следующему
// сразу может не выйти, если файл еще держит плеер на кроссфейде
export function dropPlayedTemp(trackId: number, retryAfterMs = 2000): void {
  if (!trackId) return;
  api
    .trackRemoveTemp(trackId)
    .then((removed) => {
      if (removed) return;
      setTimeout(() => {
        api.trackRemoveTemp(trackId).catch(() => {});
      }, Math.max(500, retryAfterMs));
    })
    .catch(() => {});
}
