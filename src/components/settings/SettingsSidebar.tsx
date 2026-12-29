import { useEffect, useState } from 'react';
import { Icon } from '@components/ui/Icon';
import { getVersion } from '@tauri-apps/api/app';
import {
  APPEARANCE_TABS,
  AUDIO_TABS,
  TABS,
  type AppearanceSection,
  type AudioSection,
  type SettingsTab,
} from '@lib/settingsNav';
import { SettingsSearchBar } from './SettingsSearch';
import { useStore } from '@store/store';

export type { AppearanceSection, AudioSection, SettingsTab };

interface Props {
  activeTab: SettingsTab;
  audioSection: AudioSection;
  onAudioSectionChange: (section: AudioSection) => void;
  appearanceSection: AppearanceSection;
  onAppearanceSectionChange: (section: AppearanceSection) => void;
  zapretRunning: boolean;
  onChange: (tab: SettingsTab) => void;
  searchQuery: string;
  onSearchChange: (value: string) => void;
  onSearchOpenFirst: () => void;
}

// подменю показываем сразу, без анимации высоты: grid-rows и height
// дёргаются в webview2, а fade успевает дать ощущение перехода
function SubTabs<T extends string>({
  items,
  active,
  onSelect,
}: {
  items: { id: T; label: string }[];
  active: T;
  onSelect: (id: T) => void;
}) {
  return (
    <div className="animate-settings-fade ml-[18px] space-y-0.5 border-l border-border-subtle pb-1 pl-1.5 pt-1">
      {items.map((sub) => {
        const subActive = sub.id === active;
        return (
          <button
            key={sub.id}
            onClick={() => onSelect(sub.id)}
            aria-current={subActive ? 'page' : undefined}
            className={`group flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[11px] transition-ui duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-primary)] ${
              subActive
                ? 'bg-[var(--accent-muted)] text-[var(--accent-primary)]'
                : 'text-text-tertiary hover:bg-white/[0.04] hover:text-text-secondary'
            }`}
          >
            <span
              className={`h-1 w-1 flex-shrink-0 rounded-full transition-ui duration-200 ${
                subActive
                  ? 'bg-[var(--accent-primary)]'
                  : 'bg-white/[0.14] group-hover:bg-white/[0.28]'
              }`}
            />
            <span className="truncate">{sub.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function SettingsSidebar({
  activeTab,
  audioSection,
  onAudioSectionChange,
  appearanceSection,
  onAppearanceSectionChange,
  zapretRunning,
  onChange,
  searchQuery,
  onSearchChange,
  onSearchOpenFirst,
}: Props) {
  const [audioOpen, setAudioOpen] = useState(activeTab === 'audio');
  const [appearanceOpen, setAppearanceOpen] = useState(activeTab === 'appearance');
  const [version, setVersion] = useState('');
  const background = useStore((s) => s.appearance.background);
  // без картинки рельс сплошной, с картинкой он прозрачный и размывает фон как панель
  const backgroundOff = background.mode === 'none';

  useEffect(() => {
    getVersion().then(setVersion).catch(() => {});
  }, []);

  // синхронизируем открытие при смене таба снаружи (например, программно)
  // и сворачиваем подменю у разделов, которые перестали быть активными
  useEffect(() => {
    setAudioOpen(activeTab === 'audio');
    setAppearanceOpen(activeTab === 'appearance');
  }, [activeTab]);

  return (
    <aside
      data-scroll-fade
      style={{ ['--panel-blur' as string]: `${background.elementBlur}px` }}
      className={`relative z-10 flex w-48 flex-shrink-0 flex-col overflow-y-auto p-3 scrollbar-hidden ${
        backgroundOff ? 'bg-bg-tertiary' : 'bg-bg-secondary/40'
      } ${
        !backgroundOff && background.elementBlur > 0 ? 'panel-blur' : ''
      }`}
    >
      <p className="px-2.5 pb-1.5 text-[11px] text-text-tertiary">настройки</p>

      <div className="px-0.5 pb-2">
        <SettingsSearchBar
          value={searchQuery}
          onChange={onSearchChange}
          onOpenFirst={onSearchOpenFirst}
        />
      </div>

      <div className="space-y-0.5">
        {TABS.map((tab) => {
          const isActive = activeTab === tab.id;
          const isAudio = tab.id === 'audio';
          const isAppearance = tab.id === 'appearance';
          const isGroup = isAudio || isAppearance;
          const groupOpen = isAudio ? audioOpen : appearanceOpen;
          const showIndicator = tab.id === 'proxy' && zapretRunning;

          return (
            <div key={tab.id}>
              <button
                onClick={() => {
                  if (isGroup) {
                    // уже на этом разделе значит сворачиваем подменю,
                    // иначе переходим в раздел и раскрываем его
                    if (isActive) {
                      if (isAudio) setAudioOpen((open) => !open);
                      else setAppearanceOpen((open) => !open);
                    } else {
                      onChange(tab.id);
                      if (isAudio) setAudioOpen(true);
                      else setAppearanceOpen(true);
                    }
                    return;
                  }
                  onChange(tab.id);
                }}
                aria-expanded={isGroup ? groupOpen : undefined}
                aria-current={isActive ? 'page' : undefined}
                className={`group relative flex w-full items-center gap-2.5 overflow-hidden rounded-xl px-2.5 py-2 text-[13px] transition-ui duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-primary)] active:scale-[0.98] ${
                  isActive
                    ? 'text-[var(--accent-primary)]'
                    : 'text-text-tertiary hover:text-text-primary'
                }`}
              >
                <span
                  className={`absolute inset-0 origin-bottom rounded-xl bg-[var(--accent-muted)] transition-transform duration-300 ease-out ${
                    isActive ? 'scale-y-100' : 'scale-y-0 group-hover:scale-y-100'
                  }`}
                />

                <span
                  className={`absolute left-0 top-1/2 w-[3px] -translate-y-1/2 rounded-r-full bg-[var(--accent-primary)] transition-ui duration-300 ${
                    isActive ? 'h-6 opacity-100' : 'h-0 opacity-0'
                  }`}
                />

                <span className="relative z-10 flex h-4 w-4 flex-shrink-0 items-center justify-center">
                  <Icon
                    name={tab.icon}
                    size={16}
                    className={`transition-transform duration-150 group-active:scale-90 ${
                      isActive ? '' : 'text-[var(--text-tertiary)] group-hover:text-[var(--accent-primary)]'
                    }`}
                  />
                </span>

                <span className="relative z-10 flex-1 truncate text-left leading-normal">
                  {tab.label}
                </span>

                {isGroup && (
                  <Icon
                    name="chevron-right"
                    size={14}
                    className={`relative z-10 flex-shrink-0 transition-transform duration-300 ${
                      groupOpen ? 'rotate-90' : ''
                    }`}
                  />
                )}

                {showIndicator && (
                  <span className="relative z-10 flex-shrink-0">
                    <span className="absolute inset-0 rounded-full bg-green-500 animate-ping opacity-60" />
                    <span className="relative block h-1.5 w-1.5 rounded-full bg-green-500" />
                  </span>
                )}
              </button>

              {isAudio && audioOpen && (
                <SubTabs
                  items={AUDIO_TABS}
                  active={audioSection}
                  onSelect={(id) => {
                    onChange('audio');
                    onAudioSectionChange(id);
                  }}
                />
              )}

              {isAppearance && appearanceOpen && (
                <SubTabs
                  items={APPEARANCE_TABS}
                  active={appearanceSection}
                  onSelect={(id) => {
                    onChange('appearance');
                    onAppearanceSectionChange(id);
                  }}
                />
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-auto border-t border-border-subtle pt-3">
        <p className="px-2.5 text-[10px] leading-relaxed tabular-nums text-text-tertiary">
          aether {version || '—'}
        </p>
      </div>
    </aside>
  );
}
