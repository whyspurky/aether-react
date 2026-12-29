import { useStore } from '@store/store';
import type { AppearanceSettings } from '@store/slices/appearance';
import { SettingsCard, SettingsRow, SettingsSegmented, SettingsToggle } from '../SettingsUi';
import { MockTile, MockTitleBar, MockWindow } from './AppearanceMock';

const NAV = [
  { id: 'left', label: 'слева' },
  { id: 'top', label: 'сверху' },
] as const;

const PAGES = [
  { id: 'home', label: 'главная', icon: 'home' },
  { id: 'search', label: 'поиск', icon: 'search' },
  { id: 'library', label: 'библиотека', icon: 'library' },
  { id: 'player', label: 'плеер', icon: 'play'},
];

const SIDEBAR_MODES = [
  { id: 'normal', label: 'обычный' },
  { id: 'push', label: 'выдвигающийся' },
] as const;

const TITLE_BARS = [
  { id: 'hidden', label: 'наложение', hint: 'кнопки в углу области' },
  { id: 'normal', label: 'виджет', hint: 'тонкая панель сверху' },
] as const;

export function SectionLayout() {
  const layout = useStore((s) => s.appearance.layout);
  const updateAppearance = useStore((s) => s.updateAppearance);

  const update = (patch: Partial<AppearanceSettings['layout']>) => updateAppearance('layout', patch);

  return (
    <div className="flex flex-col gap-4">
      {/* 28: положение навигации */}
      <SettingsCard
        icon="ratio"
        title="положение навигации"
        hint="регулировка полюса"
        bodyClassName="p-3"
      >
        <div className="grid grid-cols-2 gap-2">
          {NAV.map((item) => (
            <MockTile
              key={item.id}
              active={layout.nav === item.id}
              onClick={() => update({ nav: item.id })}
              label={item.label}
            >
              <MockWindow nav={item.id} />
            </MockTile>
          ))}
        </div>
      </SettingsCard>

      {/* 29: сайдбар */}
      <SettingsCard
        icon="panel-left"
        title="сайдбар"
        hint="поведение панели навигации"
        bodyClassName="divide-y divide-border-subtle"
      >
        <SettingsRow
          icon="panel-left"
          title="режим сайдбара"
          hint={
            layout.nav === 'top'
              ? 'режим действует на рельс слева'
              : layout.sidebarMode === 'normal'
                ? 'рельс всегда на месте'
                : 'выезжает по наведению и поджимает область'
          }
        />

        <div className="px-5 pb-4 pt-2">
          <SettingsSegmented
            value={layout.sidebarMode}
            options={SIDEBAR_MODES.map((item) => ({ value: item.id, label: item.label }))}
            onChange={(next) => update({ sidebarMode: next })}
            label="режим сайдбара"
            className="w-full"
          />
        </div>
        <SettingsRow
          title="плейлисты в сайдбаре"
          hint="обложки верхних плейлистов прямо в рельсе"
          right={
            <SettingsToggle
              checked={layout.sidebarPlaylists}
              onChange={(next) => update({ sidebarPlaylists: next })}
              label="плейлисты в сайдбаре"
            />
          }
        />
      </SettingsCard>

      {/* заголовок окна: скрытый угол или отдельная полоса над областью */}
      <SettingsCard
        icon="app-window"
        title="заголовок окна"
        hint="где живут кнопки управления"
        bodyClassName="p-3"
      >
        <div className="grid grid-cols-2 gap-2">
          {TITLE_BARS.map((item) => (
            <MockTile
              key={item.id}
              active={layout.titleBar === item.id}
              onClick={() => update({ titleBar: item.id })}
              label={item.label}
              hint={item.hint}
            >
              <MockTitleBar mode={item.id} />
            </MockTile>
          ))}
        </div>

        <SettingsRow
          title="кнопки по наведению"
          hint={
            layout.titleBar === 'normal'
              ? 'полоса выезжает от верхней кромки окна'
              : 'кнопки проявляются при подводе курсора к верхнему углу'
          }
          right={
            <SettingsToggle
              checked={layout.controlsAutoHide}
              onChange={(next) => update({ controlsAutoHide: next })}
              label="кнопки по наведению"
            />
          }
        />
      </SettingsCard>

      {/* 30: пункты меню */}
      <SettingsCard
        icon="list"
        title="пункты меню"
        hint="ненужные страницы можно спрятать"
        bodyClassName="divide-y divide-border-subtle"
      >
        {PAGES.map((page) => {
          const hidden = layout.hiddenPages.includes(page.id);
          return (
            <SettingsRow
              key={page.id}
              icon={page.icon}
              title={page.label}
              right={
                  <SettingsToggle
                    checked={!hidden}
                    onChange={(next) =>
                      update({
                        hiddenPages: next
                          ? layout.hiddenPages.filter((id) => id !== page.id)
                          : [...layout.hiddenPages, page.id],
                      })
                    }
                    label={`показывать: ${page.label}`}
                  />
              }
            />
          );
        })}
      </SettingsCard>
    </div>
  );
}
