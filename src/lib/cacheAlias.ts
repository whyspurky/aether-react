// копия играет под видом оригинала: кэш и индикатор показываем на оригинале
const originalByAlt = new Map<number, number>();
const altByOriginal = new Map<number, number>();
const MAX = 200;

export function setCacheAlias(originalId: number, altId: number): void {
  if (!originalId || !altId || originalId === altId) return;
  if (altByOriginal.size >= MAX) {
    altByOriginal.clear();
    originalByAlt.clear();
  }
  altByOriginal.set(originalId, altId);
  originalByAlt.set(altId, originalId);
}

// по файлу копии находим оригинал, под которым показываем кэш
export function originalOfAlt(altId: number): number | undefined {
  return originalByAlt.get(altId);
}

export function altOfOriginal(originalId: number): number | undefined {
  return altByOriginal.get(originalId);
}

// копию забыли: алиас обязан умереть вместе с ней, иначе прогрев и следующий
// запуск снова возьмут отклоненную копию
export function clearCacheAlias(originalId: number): void {
  const altId = altByOriginal.get(originalId);
  if (altId === undefined) return;
  altByOriginal.delete(originalId);
  if (originalByAlt.get(altId) === originalId) originalByAlt.delete(altId);
}

export function clearCacheAliasByAlt(altId: number): void {
  const originalId = originalByAlt.get(altId);
  if (originalId === undefined) return;
  originalByAlt.delete(altId);
  if (altByOriginal.get(originalId) === altId) altByOriginal.delete(originalId);
}
