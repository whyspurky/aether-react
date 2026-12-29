import { api } from '@lib/api';
import type { LibrarySnapshot } from '@/features/library/model';

const DEBOUNCE_MS = 500;

let timer: number | null = null;
let pending: LibrarySnapshot | null = null;
let savedBaseline: LibrarySnapshot | null = null;

// снимок только что прочитан с диска или уже записан миграцией: это не повод писать его снова
export function markLibraryPersisted(snapshot: LibrarySnapshot): void {
  savedBaseline = snapshot;
}

export function takeLibrarySavedBaseline(): LibrarySnapshot | null {
  const value = savedBaseline;
  savedBaseline = null;
  return value;
}

export function scheduleLibrarySave(snapshot: LibrarySnapshot): void {
  pending = snapshot;

  if (timer !== null) {
    window.clearTimeout(timer);
  }

  timer = window.setTimeout(() => {
    timer = null;
    void flushLibrarySave();
  }, DEBOUNCE_MS);
}

export async function flushLibrarySave(): Promise<void> {
  if (timer !== null) {
    window.clearTimeout(timer);
    timer = null;
  }
  if (!pending) return;

  const snapshot = pending;
  pending = null;

  try {
    await api.librarySave(snapshot);
  } catch (error) {
    // не теряем последнюю версию, следующий тик попробует снова
    if (!pending) pending = snapshot;
    console.warn('[library] save failed', error);
  }
}
