import { useStore } from '@store/store';
import type { AppearanceSettings } from '@store/slices/appearance';
import { SettingsCard, SettingsSegmented } from '../SettingsUi';
import { MockSlider, MockTile } from './AppearanceMock';

const DENSITY = [
  { id: 'compact', label: 'компактно', row: 32 },
  { id: 'normal', label: 'обычно', row: 44 },
  { id: 'wide', label: 'просторно', row: 56 },
] as const;

const SEPARATORS = [
  { value: 'lines', label: 'линии' },
  { value: 'zebra', label: 'зебра' },
  { value: 'none', label: 'ничего' },
];

export function SectionShape() {
  const shape = useStore((s) => s.appearance.shape);
  const updateAppearance = useStore((s) => s.updateAppearance);

  const update = (patch: Partial<AppearanceSettings['shape']>) => updateAppearance('shape', patch);


  return (
    <div className="flex flex-col gap-4">
      {/* 23: радиус */}
      <SettingsCard
        icon="square-round-corner"
        title="радиус углов"
        hint="один ползунок на все скругления"
        bodyClassName="space-y-4 px-5 py-4"
      >
        <div className="flex items-end gap-2">
          {[4, 8, 12, 16, 20, 24].map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => update({ radius: value })}
              aria-label={`радиус ${value}`}
              aria-pressed={shape.radius === value}
              className={`flex-1 border transition-ui duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                shape.radius === value
                  ? 'border-[var(--accent-primary)] bg-[var(--accent-muted)]'
                  : 'border-border-subtle bg-white/[0.02] hover:border-border-visible'
              }`}
              style={{ height: 44, borderRadius: value }}
            />
          ))}
        </div>
      </SettingsCard>

      {/* 24: плотность */}
      <SettingsCard
        icon="gap-vertical"
        title="плотность"
        hint="сколько воздуха в блоках и списках"
        bodyClassName="p-3"
      >
        <div className="grid grid-cols-3 gap-2">
          {DENSITY.map((item) => (
            <MockTile
              key={item.id}
              active={shape.density === item.id}
              onClick={() => update({ density: item.id })}
              label={item.label}
            >
              <div className="flex h-16 flex-col justify-center gap-1 px-2">
                {[0, 1, 2].map((row) => (
                  <div
                    key={row}
                    className="rounded bg-white/[0.08]"
                    style={{ height: Math.max(3, item.row / 8), width: `${70 - row * 12}%` }}
                  />
                ))}
              </div>
            </MockTile>
          ))}
        </div>
      </SettingsCard>

      {/* 25: границы */}
      <SettingsCard
        icon="minus"
        title="границы"
        hint="видимость обводок и разделителей"
        bodyClassName="space-y-4 px-5 py-4"
      >
        <MockSlider
          label="видимость"
          value={Math.round(shape.borderAlpha * 100)}
          min={0}
          max={24}
          unit="%"
          onChange={(value) => update({ borderAlpha: value / 100 })}
        />
      </SettingsCard>

      {/* 26: иконки */}
      <SettingsCard
        icon="settings-2"
        title="иконки"
        hint="размер и толщина обводки"
        bodyClassName="space-y-4 px-5 py-4"
      >
        <MockSlider
          label="размер"
          value={Math.round(shape.iconScale * 100)}
          min={90}
          max={125}
          unit="%"
          onChange={(value) => update({ iconScale: value / 100 })}
        />
        <MockSlider
          label="толщина"
          value={shape.iconStroke}
          min={1}
          max={3}
          step={0.25}
          onChange={(value) => update({ iconStroke: value })}
        />
      </SettingsCard>

      {/* 27: разделители */}
      <SettingsCard
        icon="list"
        title="разделители в списках"
        hint="как отделяются строки"
        bodyClassName="space-y-4 px-5 py-4"
      >
        <SettingsSegmented
          value={shape.separator}
          options={SEPARATORS}
          onChange={(value) => update({ separator: value as typeof shape.separator })}
          label="разделители в списках"
          className="w-full"
        />
      </SettingsCard>
    </div>
  );
}
