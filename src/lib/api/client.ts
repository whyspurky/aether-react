import { invoke } from '@tauri-apps/api/core';

// rust отдает { code, message }: код нужен для ветвлений, текст для логов
function normalizeError(e: unknown): Error {
  if (e instanceof Error) return e;
  if (typeof e === 'string') {
    // часть версий tauri отдает сериализованную ошибку строкой
    if (e.trimStart().startsWith('{')) {
      try {
        return normalizeError(JSON.parse(e));
      } catch {}
    }
    return new Error(e);
  }
  if (e && typeof e === 'object') {
    const code = (e as { code?: unknown }).code;
    const message = (e as { message?: unknown }).message;
    const error = new Error(typeof message === 'string' ? message : 'ошибка запроса');
    if (typeof code === 'string') {
      (error as Error & { code?: string }).code = code;
    }
    return error;
  }
  return new Error('ошибка запроса');
}

export function errorCode(error: unknown): string | null {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

export async function invokeCmd<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    if (import.meta.env.DEV) {
      console.warn(`[invoke] ${cmd} failed:`, e);
    }
    return null;
  }
}

export async function invokeCmdStrict<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    if (import.meta.env.DEV) {
      console.warn(`[invoke] ${cmd} failed:`, e);
    }
    throw normalizeError(e);
  }
}