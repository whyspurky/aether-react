import type { RootState } from '@store/slices/root';
import {
  APPEARANCE_TABS,
  AUDIO_TABS,
  TABS,
  type AppearanceSection,
  type AudioSection,
  type SettingsTab,
} from './settingsNav';

// поиск по настройкам: реестр элементов и ранжирование по совпадению
// карточка результата держит живой контрол, поэтому у записи есть get и set

export type SettingsControl =
  | { kind: 'toggle'; get: (s: RootState) => boolean; set: (v: boolean) => void }
  | {
      kind: 'segmented';
      get: (s: RootState) => string;
      set: (v: string) => void;
      options: { value: string; label: string }[];
    }
  | {
      kind: 'slider';
      get: (s: RootState) => number;
      set: (v: number) => void;
      min: number;
      max: number;
      step: number;
      unit?: string;
    }
  | {
      kind: 'text';
      get: (s: RootState) => string;
      set: (v: string) => void;
      placeholder?: string;
      secret?: boolean;
      numeric?: boolean;
    }
  | { kind: 'action' };

export interface SettingsEntry {
  id: string;
  tab: SettingsTab;
  section?: AudioSection | AppearanceSection;
  title: string;
  hint?: string;
  icon?: string;
  keywords?: string[];
  control?: SettingsControl;
}

export interface SettingsHit {
  entry: SettingsEntry;
  score: number;
}

const tabLabel = (id: SettingsTab) => TABS.find((tab) => tab.id === id)?.label ?? id;

const sectionLabel = (id?: AudioSection | AppearanceSection) => {
  if (!id) return '';
  return (
    AUDIO_TABS.find((tab) => tab.id === id)?.label ??
    APPEARANCE_TABS.find((tab) => tab.id === id)?.label ??
    ''
  );
};

export function entryPath(entry: SettingsEntry): string {
  const section = sectionLabel(entry.section);
  return section ? `${tabLabel(entry.tab)} / ${section}` : tabLabel(entry.tab);
}

// ё и регистр не должны решать, найдётся настройка или нет
export function normalizeQuery(value: string): string {
  return value
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/g, ' ')
    .trim();
}

const FIELD_WEIGHTS = { title: 6, keywords: 3.5, path: 2, hint: 1 } as const;

// синонимы разделов: по ним находятся все записи вкладки, даже если слово
// не встречается в заголовке конкретной настройки
const TAB_ALIASES: Partial<Record<SettingsTab, string>> = {
  account: 'профиль логин login profile',
  data: 'данные storage кэш',
  audio: 'звук звука sound audio',
  appearance: 'вид оформление внешний appearance',
  performance: 'перф скорость fps lag лаги',
  binds: 'клавиши hotkeys shortcuts',
  integrations: 'интеграции discord статус presence',
  proxy: 'обход vpn zapret прокси',
  about: 'о приложении version версия',
};

function matchScore(field: string, token: string): number {
  if (!field) return 0;
  if (field === token) return 1;
  if (field.startsWith(token)) return 0.85;
  if (field.includes(` ${token}`)) return 0.7;
  if (field.includes(token)) return 0.4;
  return 0;
}

// все слова запроса обязаны найтись хотя бы в одном поле записи
export function searchSettings(
  query: string,
  entries: SettingsEntry[],
  limit = Number.POSITIVE_INFINITY,
): { hits: SettingsHit[]; total: number } {
  const tokens = normalizeQuery(query).split(' ').filter(Boolean);
  if (tokens.length === 0) return { hits: [], total: 0 };

  const hits: SettingsHit[] = [];

  for (const entry of entries) {
    const fields = {
      title: normalizeQuery(entry.title),
      keywords: (entry.keywords ?? []).map(normalizeQuery).join(' '),
      path: normalizeQuery(`${entryPath(entry)} ${TAB_ALIASES[entry.tab] ?? ''}`),
      hint: normalizeQuery(entry.hint ?? ''),
    };

    let score = 0;
    let matchedAll = true;

    for (const token of tokens) {
      let best = 0;
      for (const [name, weight] of Object.entries(FIELD_WEIGHTS)) {
        const value = fields[name as keyof typeof fields];
        best = Math.max(best, matchScore(value, token) * weight);
      }
      if (best === 0) {
        matchedAll = false;
        break;
      }
      score += best;
    }

    if (matchedAll) hits.push({ entry, score });
  }

  hits.sort(
    (a, b) =>
      b.score - a.score ||
      a.entry.title.length - b.entry.title.length ||
      a.entry.title.localeCompare(b.entry.title),
  );

  return { hits: hits.slice(0, limit), total: hits.length };
}
