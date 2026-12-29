import type {
  AppearanceSectionId,
  AudioSectionId,
  SettingsTabId,
} from '@store/slices/ui';

// разделы настроек и подписи: по ним строятся сайдбар и поиск
// вынесены из компонента, чтобы поиск не тянул сайдбар и не ловил цикл

export type SettingsTab = SettingsTabId;
export type AudioSection = AudioSectionId;
export type AppearanceSection = AppearanceSectionId;

export const TABS: { id: SettingsTab; label: string; icon: string }[] = [
  { id: 'account', label: 'аккаунт', icon: 'circle-user-round' },
  { id: 'data', label: 'данные', icon: 'package' },
  { id: 'audio', label: 'аудио', icon: 'audio-lines' },
  { id: 'appearance', label: 'внешний вид', icon: 'paintbrush' },
  { id: 'performance', label: 'быстродействие', icon: 'gauge' },
  { id: 'binds', label: 'бинды', icon: 'command' },
  { id: 'integrations', label: 'интеграции', icon: 'globe' },
  { id: 'proxy', label: 'прокси', icon: 'shield' },
  { id: 'about', label: 'о приложении', icon: 'info' },
];

export const AUDIO_TABS: { id: AudioSection; label: string }[] = [
  { id: 'playback', label: 'звук' },
  { id: 'eq', label: 'эквалайзер' },
  { id: 'cache', label: 'кэш' },
];

// разделы внешнего вида: порядок повторяет план в md/APPEARANCE.md
export const APPEARANCE_TABS: { id: AppearanceSection; label: string }[] = [
  { id: 'theme', label: 'тема' },
  { id: 'background', label: 'фон' },
  { id: 'type', label: 'текст' },
  { id: 'shape', label: 'форма' },
  { id: 'layout', label: 'лейаут' },
  { id: 'player', label: 'плеер' },
  { id: 'mini', label: 'мини плеер' },
  { id: 'motion', label: 'движение и окно' },
  { id: 'presets', label: 'пресеты' },
];
