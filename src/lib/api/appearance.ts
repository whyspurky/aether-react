import { invokeCmdStrict } from './client';

// картинка фона копируется в каталог приложения, в сторе остаётся путь
export const appearanceApi = {
  saveWallpaperFile: (src: string) =>
    invokeCmdStrict<string>('save_wallpaper', { source: src }),
  // декодера картинок в rust нет: файл приходит data-адресом, уменьшенный уходит байтами
  readWallpaperData: (path: string) =>
    invokeCmdStrict<string>('read_wallpaper_data', { path }),
  saveWallpaperBytes: (data: number[], ext: string) =>
    invokeCmdStrict<string>('save_wallpaper_bytes', { data, ext }),
  clearWallpaperFile: () => invokeCmdStrict<void>('clear_wallpaper'),
};
