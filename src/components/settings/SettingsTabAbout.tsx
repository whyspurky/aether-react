import { useEffect, useState } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { openUrl } from '@tauri-apps/plugin-opener';
import { Icon } from '@components/ui/Icon';
import { SettingsCard, SettingsRow, SettingsStat } from './SettingsUi';
import { useStore } from '@store/store';

interface LinkItem {
  icon: string;
  label: string;
  desc: string;
  url: string;
}

const LINKS: LinkItem[] = [
  {
    icon: 'github',
    label: 'github',
    desc: 'исходный код и релизы',
    url: 'https://github.com/whyspurky/aether-react',
  },
  {
    icon: 'telegram',
    label: 'telegram',
    desc: 'новости и обновления',
    url: 'https://t.me/aether_player',
  },
  {
    icon: 'soundcloud',
    label: 'soundcloud',
    desc: 'источник треков',
    url: 'https://soundcloud.com/discover',
  },
];

export function SettingsTabAbout() {
  const [version, setVersion] = useState('');
  const [tauriVersion, setTauriVersion] = useState('');
  const [platform, setPlatform] = useState('');
  // чистый фон: карточки живут на своей поверхности, а не на цвете окна
  const cleanBg = useStore((s) => s.appearance.background.mode === 'none');

  useEffect(() => {
    getVersion().then(setVersion).catch(() => {});
    setTauriVersion('2.12.0');
    const p = navigator.userAgent.includes('Windows') ? 'windows'
      : navigator.userAgent.includes('Mac') ? 'macos'
      : 'linux';
    setPlatform(p);
  }, []);

  const handleOpenLink = async (url: string) => {
    try {
      await openUrl(url);
    } catch {}
  };

  return (
    <div className="flex flex-col gap-4">
      {/* шапка */}
      <div
        className={`relative overflow-hidden rounded-2xl border border-border-subtle ${
          cleanBg ? 'bg-bg-card' : 'bg-bg-primary/40'
        }`}
      >
        <div className="relative px-5 py-5">
          <div className="mb-4 flex items-center gap-4">
            <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-white/[0.06] bg-white/[0.05]">
              <span className="text-2xl font-medium leading-none text-text-primary">a</span>
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-lg font-medium tracking-tight text-text-primary">aether</h2>
              <p className="mt-0.5 text-xs text-text-tertiary">десктопный плеер для soundcloud</p>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <SettingsStat
              label="версия"
              value={<span className="font-mono">{version || '—'}</span>}
            />
            <SettingsStat
              label="tauri"
              value={<span className="font-mono">{tauriVersion}</span>}
            />
            <SettingsStat
              label="ос"
              value={<span className="truncate font-mono">{platform}</span>}
            />
          </div>
        </div>
      </div>

      {/* ссылки */}
      <SettingsCard
        icon="globe"
        title="полезные ссылки"
        hint="открываются в браузере"
        bodyClassName="divide-y divide-border-subtle"
      >
        {LINKS.map((link) => (
          <SettingsRow
            key={link.label}
            icon={link.icon}
            title={link.label}
            hint={link.desc}
            onClick={() => handleOpenLink(link.url)}
            right={
              <Icon
                name="arrow-up-right"
                size={14}
                className="text-[var(--text-tertiary)] transition-ui duration-200 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-[var(--accent-primary)]"
              />
            }
          />
        ))}
      </SettingsCard>

      {/* дисклеймер */}
      <div
        className={`relative overflow-hidden rounded-2xl border border-border-subtle px-4 py-4 ${
          cleanBg ? 'bg-bg-card' : 'bg-bg-primary/40'
        }`}
      >
        <div className="flex gap-3">
          <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg bg-white/[0.04]">
            <Icon name="info" size={14} className="text-[var(--text-tertiary)]" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-xs leading-relaxed text-text-secondary">
              aether, неофициальный клиент soundcloud. не связан с soundcloud.
              использует публично доступные данные. использование на свой риск.
            </p>
            <p className="mt-1.5 text-[11px] text-text-tertiary">лицензия: MIT</p>
          </div>
        </div>
      </div>

      <div className="pb-4 pt-1 text-center">
        <p className="text-[11px] text-text-tertiary">
          сделано для тех, кто любит музыку
        </p>
      </div>
    </div>
  );
}
