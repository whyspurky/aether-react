import { invoke } from '@tauri-apps/api/core';
import type { PersistStorage, StorageValue } from 'zustand/middleware';

let pendingKey: string | null = null;
// держим объект, а не готовую строку: стрингифаим один раз на запись,
// иначе весь стор сериализуется на каждый set
let pendingValue: unknown = null;
let debounceTimer: number | null = null;

const DEBOUNCE_MS = 500;

async function flush() {
  if (pendingKey === null || pendingValue === null) return;
  const key = pendingKey;
  const raw = pendingValue;
  pendingKey = null;
  pendingValue = null;
  try {
    await invoke('save_store', { key, value: JSON.stringify(raw) });
  } catch (err) {
    // тихая потеря настроек хуже шума в консоли
    console.warn('[store] save failed', err);
  }
}

export async function saveNow(): Promise<void> {
  if (debounceTimer !== null) {
    window.clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  await flush();
}

export function createTauriPersistStorage<S>(): PersistStorage<S> {
  return {
    getItem: async (name) => {
      try {
        const val = await invoke<string | null>('load_store', { key: name });
        return val ? (JSON.parse(val) as StorageValue<S>) : null;
      } catch {
        return null;
      }
    },
    setItem: async (name, value) => {
      pendingKey = name;
      pendingValue = value;

      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer);
      }
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        flush();
      }, DEBOUNCE_MS);
    },
    removeItem: async (name) => {
      try {
        await invoke('save_store', { key: name, value: '' });
      } catch (err) {
        console.warn('[store] remove failed', err);
      }
    },
  };
}

export async function clearTauriStorage(): Promise<void> {
  pendingKey = null;
  pendingValue = null;
  if (debounceTimer !== null) {
    window.clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  await invoke('clear_store');
}
