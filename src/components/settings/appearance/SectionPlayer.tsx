import { useStore } from '@store/store';
import type { AppearanceSettings } from '@store/slices/appearance';
import { SettingsCard, SettingsSegmented } from '../SettingsUi';
import { MockChip, MockNote, MockSlider } from './AppearanceMock';

const VISUAL = [
  { id: 'bars', label: 'бары' },
  { id: 'wave', label: 'волна' },
  { id: 'ring', label: 'кольцо' },
] as const;

const TRACK_ANIM = [
  { id: 'slide', label: 'слайд' },
  { id: 'fade', label: 'фейд' },
  { id: 'none', label: 'без' },
] as const;

const COVER_SHAPE = [
  { id: 'square', label: 'квадрат' },
  { id: 'rounded', label: 'скругление' },
  { id: 'circle', label: 'круг' },
  { id: 'frame', label: 'рамка' },
] as const;

const ROW_FIELDS = [
  { id: 'album', label: 'альбом' },
  { id: 'year', label: 'год' },
  { id: 'like', label: 'лайк' },
  { id: 'duration', label: 'длительность' },
  { id: 'source', label: 'источник' },
] as const;


export function SectionPlayer() {
  const player = useStore((s) => s.appearance.player);
  const updateAppearance = useStore((s) => s.updateAppearance);

  const update = (patch: Partial<AppearanceSettings['player']>) =>
    updateAppearance('player', patch);

    player.coverShape === 'circle'
      ? 'rounded-full'
      : player.coverShape === 'square'
        ? 'rounded-none'
        : 'rounded-lg';

  return (
    <div className="flex flex-col gap-4">

      {/* 36: визуализатор в обложке */}
      <SettingsCard
        icon="audio-lines"
        title="визуализатор в обложке"
        hint="только внутри обложки, пока без отдельного окна"
        bodyClassName="space-y-4 px-5 py-4"
      >
        <div className="flex items-center gap-4">

          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap gap-1.5">
              {VISUAL.map((item) => (
                <MockChip
                  key={item.id}
                  active={player.visualizer === item.id}
                  onClick={() => update({ visualizer: item.id })}
                >
                  {item.label}
                </MockChip>
              ))}
            </div>
            <MockSlider
              label="чувствительность"
              value={player.visualizerSensitivity}
              min={0}
              max={100}
              unit="%"
              onChange={(value) => update({ visualizerSensitivity: value })}
            />
          </div>
        </div>
      </SettingsCard>

      {/* 37: смена трека */}
      <SettingsCard
        icon="repeat"
        title="смена трека"
        hint="анимация перехода в плеере"
        bodyClassName="space-y-4 px-5 py-4"
      >
        <div className="flex flex-wrap gap-1.5">
          {TRACK_ANIM.map((item) => (
            <MockChip
              key={item.id}
              active={player.trackAnim === item.id}
              onClick={() => update({ trackAnim: item.id })}
            >
              {item.label}
            </MockChip>
          ))}
        </div>
        <MockSlider
          label="скорость"
          value={player.trackAnimSpeed}
          min={100}
          max={600}
          step={50}
          unit="мс"
          onChange={(value) => update({ trackAnimSpeed: value })}
          hint={player.trackAnim === 'none' ? 'без анимации скорость ни на что не влияет' : undefined}
        />
      </SettingsCard>

      {/* 40: форма обложек */}
      <SettingsCard
        icon="square"
        title="форма обложек"
        hint="во всех списках и карточках"
        bodyClassName="grid grid-cols-4 gap-2 p-3"
      >
        {COVER_SHAPE.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => update({ coverShape: item.id })}
            className={`group flex flex-col gap-2 rounded-xl border p-2 text-left transition-ui duration-200 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]`}
          >
            <p
              className={`truncate text-[11px] ${
                player.coverShape === item.id
                  ? 'text-[var(--accent-primary)]'
                  : 'text-text-secondary'
              }`}
            >
              {item.label}
            </p>
          </button>
        ))}
      </SettingsCard>

      {/* 42: строки треков */}
      <SettingsCard
        icon="library"
        title="строки треков"
        hint="что видно в строке и какая она высокая"
        bodyClassName="space-y-4 px-5 py-4"
      >

        <div className="flex flex-wrap gap-1.5">
          {ROW_FIELDS.map((field) => {
            const on = player.rowFields[field.id];
            return (
              <MockChip
                key={field.id}
                active={on}
                onClick={() =>
                  update({ rowFields: { ...player.rowFields, [field.id]: !on } })
                }
                icon={on ? 'check' : 'minus'}
              >
                {field.label}
              </MockChip>
            );
          })}
        </div>

        <MockSlider
          label="высота строки"
          value={player.rowHeight}
          min={40}
          max={80}
          unit="px"
          onChange={(value) => update({ rowHeight: value })}
        />
      </SettingsCard>

      {/* 43: скроллбары */}
      <SettingsCard
        icon="sliders-horizontal"
        title="скроллбары"
        hint="когда и как показывать"
        bodyClassName="space-y-4 px-5 py-4"
      >
        <SettingsSegmented
          value={player.scrollbar}
          options={[
            { value: 'auto', label: 'авто' },
            { value: 'always', label: 'всегда' },
            { value: 'hidden', label: 'скрыты' },
          ]}
          onChange={(value) => update({ scrollbar: value as typeof player.scrollbar })}
          label="поведение скроллбаров"
          className="w-full"
        />

        <div className="flex items-center gap-3">
          <div
            className="h-20 rounded-full bg-white/[0.06]"
            style={{ width: player.scrollbarWidth }}
          >
            <div className="h-8 w-full rounded-full bg-white/[0.2]" />
          </div>
          <div className="min-w-0 flex-1">
            <MockSlider
              label="ширина"
              value={player.scrollbarWidth}
              min={3}
              max={14}
              unit="px"
              onChange={(value) => update({ scrollbarWidth: value })}
            />
          </div>
        </div>
        <MockNote>авто прячет полосу, пока не идёт скролл и курсор не рядом</MockNote>
      </SettingsCard>
    </div>
  );
}
