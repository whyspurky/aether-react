import { useEffect, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { api } from '@lib/api';

// что уже спросили у rust: списки монтируют одну и ту же обложку десятки раз,
// ipc на каждый показ не нужен. null значит на диске нет, это тоже ответ
const known = new Map<string, string | null>();
const probing = new Map<string, Promise<string | null>>();
const warmed = new Set<string>();
// asset.localhost это уже локальный файл tauri, его не надо греть через прокси
const isRemote = (url: string): boolean =>
  /^https?:\/\//i.test(url) && !/^https?:\/\/asset\.localhost\//i.test(url);
type CoverWatcher = (local: string | null) => void;
const watchers = new Map<string, Set<CoverWatcher>>();

const localSrc = (path: string | null): string | null =>
  path ? convertFileSrc(path) : null;

// локальная копия картинки, если она уже лежит в дисковом кэше.
// при промахе ничего не качаем: Artwork сам покажет remote и прогреет после onLoad
export function useCachedCover(url: string | null | undefined): string | null {
  const [local, setLocal] = useState<string | null>(() => {
    if (!url) return null;
    return localSrc(known.get(url) ?? null);
  });

  useEffect(() => {
    if (!url || !isRemote(url)) {
      setLocal(null);
      return;
    }
    if (known.has(url)) {
      setLocal(localSrc(known.get(url) ?? null));
      return;
    }
    const watch: CoverWatcher = (next) => setLocal(next);
    let set = watchers.get(url);
    if (!set) {
      set = new Set();
      watchers.set(url, set);
    }
    set.add(watch);
    void probeCover(url);
    return () => {
      set.delete(watch);
      if (!set.size) watchers.delete(url);
    };
  }, [url]);

  return local;
}

// только проверка диска, без скачивания: одинаковые url ждут один ipc
function probeCover(url: string): Promise<string | null> {
  const running = probing.get(url);
  if (running) return running;
  const task = api
    .coverCacheGet(url)
    .then((path) => path ?? null)
    .catch(() => null)
    .then((path) => {
      probing.delete(url);
      if (path) {
        rememberCoverPath(url, path);
      } else if (!known.has(url)) {
        known.set(url, null);
        watchers.get(url)?.forEach((notify) => notify(null));
      }
      return path;
    });
  probing.set(url, task);
  return task;
}

// прогрев после успешного показа: следующий показ пойдет с диска.
// повторный прогрев одного url не нужен, отсюда warmed
export function warmCover(url: string | null | undefined): void {
  if (!url || !isRemote(url) || warmed.has(url)) return;
  warmed.add(url);
  api.coverCacheWarm(url).then((path) => {
    if (path) rememberCoverPath(url, path);
  });
}

// прогрев уже скачал файл: Artwork должен узнать об этом до монтирования,
// иначе первый показ снова пойдет в сеть
export function rememberCoverPath(url: string, path: string): void {
  known.set(url, path);
  probing.delete(url);
  const local = localSrc(path);
  watchers.get(url)?.forEach((notify) => notify(local));
}
