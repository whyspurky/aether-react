import { useStore } from '@store/store';
import type { AppearanceSettings } from '@store/slices/appearance';
import { SettingsCard, SettingsRow, SettingsToggle } from '../SettingsUi';
import { MockChip, MockNote } from './AppearanceMock';

// всё про полосу плеера внизу окна и про большой плеер: положение прогресса,
// бегущая строка, сердечко, кнопка воспроизведения, размер обложки

const PLAYER_BUTTONS = [
  { id: 'cover', label: 'обложка' },
  { id: 'like', label: 'лайк' },
  { id: 'shuffle', label: 'перемешать' },
  { id: 'repeat', label: 'повтор' },
  { id: 'volume', label: 'громкость' },
  { id: 'queue', label: 'очередь' },
] as const;

const PROGRESS_POS = [
  { id: 'bottom', label: 'снизу полосы' },
  { id: 'inline', label: 'вынесенный' },
] as const;

export function SectionMini() {
  const layout = useStore((s) => s.appearance.layout);
  const mini = useStore((s) => s.appearance.mini);
  const updateAppearance = useStore((s) => s.updateAppearance);

  const update = (patch: Partial<AppearanceSettings['mini']>) => updateAppearance('mini', patch);
  const updateLayout = (patch: Partial<AppearanceSettings['layout']>) =>
    updateAppearance('layout', patch);

  const toggleButton = (id: string) => {
    const next = layout.playerButtons.includes(id)
      ? layout.playerButtons.filter((item) => item !== id)
      : [...layout.playerButtons, id];
    updateLayout({ playerButtons: next });
  };

  return (
    <div className="flex flex-col gap-4">
      {/* полоса плеера: набор кнопок */}
      <SettingsCard
        icon="move-right"
        title="полоса плеера"
        hint="набор кнопок"
        bodyClassName="space-y-4 px-5 py-4"
      >
        <div className="space-y-2">
          <p className="text-[10px] uppercase tracking-wide text-text-tertiary">кнопки</p>
          <div className="flex flex-wrap gap-1.5">
            {PLAYER_BUTTONS.map((item) => {
              const on = layout.playerButtons.includes(item.id);
              return (
                <MockChip
                  key={item.id}
                  active={on}
                  onClick={() => toggleButton(item.id)}
                  icon={on ? 'check' : 'minus'}
                >
                  {item.label}
                </MockChip>
              );
            })}
          </div>
        </div>
      </SettingsCard>

      {/* прогресс: снизу полосы или вынесенный строкой под кнопками */}
      <SettingsCard
        icon="square-equal"
        title="прогресс"
        hint="где живёт полоса перемотки"
        bodyClassName="divide-y divide-border-subtle"
      >
        <div className="space-y-3 px-5 py-4">
          <div className="flex flex-wrap gap-1.5">
            {PROGRESS_POS.map((item) => (
              <MockChip
                key={item.id}
                active={mini.progress === item.id}
                onClick={() => update({ progress: item.id })}
              >
                {item.label}
              </MockChip>
            ))}
          </div>
          <MockNote>
            снизу это тонкая полоса по краю, вынесенный это строка под кнопками как у рефов
          </MockNote>
        </div>

        <SettingsRow
          title="время по краям"
          hint="подписи слева и справа, только для вынесенного прогресса"
          right={
            <SettingsToggle
              checked={mini.progressTimes}
              onChange={(next) => update({ progressTimes: next })}
              label="время по краям"
            />
          }
        />
      </SettingsCard>
    </div>
  );
}
