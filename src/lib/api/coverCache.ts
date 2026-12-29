import { invokeCmd } from './client';

// дисковый кэш картинок. ключ это url целиком: размеры обложки это разные url
// и разные файлы, поэтому кэш не смешивает t120 и t500
export const coverCacheApi = {
  // путь к локальной копии, null значит на диске ее нет
  coverCacheGet: (url: string): Promise<string | null> =>
    invokeCmd<string>('cover_cache_get', { url }),

  // прогрев после успешного показа: следующий показ той же картинки пойдет с диска
  coverCacheWarm: (url: string): Promise<string | null> =>
    invokeCmd<string>('cover_cache_warm', { url }),

  // сколько занимает кэш картинок и его очистка: обложки перекачиваются сами
  coverCacheSize: (): Promise<number | null> => invokeCmd<number>('cover_cache_size'),
  coverCacheClear: (): Promise<null> => invokeCmd<null>('cover_cache_clear'),
};
