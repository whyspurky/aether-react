import { useMemo, useState } from 'react';
import { Icon } from '@components/ui/Icon';
import { useStore } from '@store/store';
import { themes } from '@/theme/themes';
import type { AppearanceSettings } from '@store/slices/appearance';
import { SettingsCard, SettingsPill, SettingsRow, SettingsToggle } from '../SettingsUi';
import { MockNote } from './AppearanceMock';

interface BuiltinPreset {
  id: string;
  label: string;
  hint: string;
  from: string;
  to: string;
  themeId: string;
  build: (current: AppearanceSettings) => AppearanceSettings;
}

// встроенные пресеты это полный снимок оформления, а не только тема
const BUILTIN: BuiltinPreset[] = [
  {
    id: 'night',
    label: 'ночь',
    hint: 'midnight, ровно',
    from: '#0A0E1A',
    to: '#60A5FA',
    themeId: 'midnight',
    build: (c) => ({
      ...c,
      theme: { ...c.theme, accentMode: 'theme', light: false },
      shape: { ...c.shape, radius: 16, density: 'normal', separator: 'none' },
      player: { ...c.player, coverShape: 'rounded' },
    }),
  },
  {
    id: 'moss',
    label: 'мох',
    hint: 'aqua, просторно',
    from: '#101A12',
    to: '#86EFAC',
    themeId: 'aqua',
    build: (c) => ({
      ...c,
      theme: { ...c.theme, accentMode: 'theme', light: false },
      shape: { ...c.shape, radius: 20, density: 'wide', separator: 'none' },
      player: { ...c.player, visualizer: 'wave' },
    }),
  },
  {
    id: 'rust',
    label: 'ржавчина',
    hint: 'coffee, компактно',
    from: '#1A1210',
    to: '#FB923C',
    themeId: 'coffee',
    build: (c) => ({
      ...c,
      theme: { ...c.theme, accentMode: 'theme', light: false },
      shape: { ...c.shape, radius: 8, density: 'compact', separator: 'zebra' },
    }),
  },
  {
    id: 'violet',
    label: 'фиалка',
    hint: 'midnight, кольцо',
    from: '#140F1C',
    to: '#C4B5FD',
    themeId: 'midnight',
    build: (c) => ({
      ...c,
      theme: { ...c.theme, accentMode: 'custom', accentHex: '#C4B5FD' },
      player: { ...c.player, visualizer: 'ring' },
    }),
  },
  {
    id: 'paper',
    label: 'бумага',
    hint: 'coffee, светлая',
    from: '#F1EDE6',
    to: '#A88566',
    themeId: 'coffee',
    build: (c) => ({
      ...c,
      theme: { ...c.theme, light: true, accentMode: 'theme' },
      player: { ...c.player, coverShape: 'circle' },
      shape: { ...c.shape, radius: 22, density: 'wide' },
    }),
  },
  {
    id: 'ice',
    label: 'лёд',
    hint: 'amoled, сетка',
    from: '#0B1418',
    to: '#7DD3FC',
    themeId: 'amoled',
    build: (c) => ({
      ...c,
      theme: { ...c.theme, accentMode: 'custom', accentHex: '#7DD3FC', light: false },
      background: { ...c.background, mode: 'cover', blur: 80 },
      shape: { ...c.shape, radius: 4, separator: 'none' },
    }),
  },
];

const WHEEL_SLICES = ['#60A5FA', '#5EEAD4', '#C9A27E', '#F472B6', '#A3E635', '#FB923C'];

const snapshotKey = (value: AppearanceSettings) => JSON.stringify(value);

export function SectionPresets() {
  const appearance = useStore((s) => s.appearance);
  const themeId = useStore((s) => s.themeId);
  const presets = useStore((s) => s.appearancePresets);
  const saveAppearancePreset = useStore((s) => s.saveAppearancePreset);
  const applyAppearancePreset = useStore((s) => s.applyAppearancePreset);
  const deleteAppearancePreset = useStore((s) => s.deleteAppearancePreset);
  const applyAppearanceSnapshot = useStore((s) => s.applyAppearanceSnapshot);
  const resetAppearance = useStore((s) => s.resetAppearance);
  const resetAppearanceSection = useStore((s) => s.resetAppearanceSection);
  const undoAppearance = useStore((s) => s.undoAppearance);
  const appearanceUndo = useStore((s) => s.appearanceUndo);
  const spinAppearance = useStore((s) => s.spinAppearance);
  const updateAppearance = useStore((s) => s.updateAppearance);
  const roulette = appearance.roulette;

  const [name, setName] = useState('');
  const [angle, setAngle] = useState(0);
  const [spinning, setSpinning] = useState(false);

  // снимок считается от текущего вида: так видно, какой пресет уже стоит,
  // и миниатюра показывает реальные радиус, плотность и разделители
  const currentKey = useMemo(() => snapshotKey(appearance), [appearance]);
  const previews = useMemo(
    () => BUILTIN.map((item) => ({ item, snapshot: item.build(appearance) })),
    [appearance]
  );

  const spin = () => {
    setSpinning(true);
    setAngle((prev) => prev + 360 * 3 + Math.floor(Math.random() * 360));
    spinAppearance();
    window.setTimeout(() => setSpinning(false), 800);
  };

  const applyBuiltin = (item: BuiltinPreset) => {
    applyAppearanceSnapshot(item.build(appearance), item.themeId);
  };

  return (
    <div className="flex flex-col gap-4">
      {/* 52: встроенные пресеты */}
      <SettingsCard
        icon="save"
        title="пресеты"
        hint="готовые образы и свои сохранения"
        right={<SettingsPill tone="accent">своих: {presets.length}</SettingsPill>}
        bodyClassName="p-3"
      >
        <div className="grid grid-cols-3 gap-2">
          {previews.map(({ item, snapshot }) => {
            const active = item.themeId === themeId && snapshotKey(snapshot) === currentKey;
            const accent =
              snapshot.theme.accentMode === 'custom' ? snapshot.theme.accentHex : item.to;
            const rowGap =
              snapshot.shape.density === 'compact' ? 1 : snapshot.shape.density === 'wide' ? 4 : 2;

            return (
              <button
                key={item.id}
                type="button"
                onClick={() => applyBuiltin(item)}
                aria-pressed={active}
                aria-label={`пресет ${item.label}`}
                className={`group relative overflow-hidden rounded-xl border text-left transition-ui duration-200 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                  active
                    ? 'border-[var(--accent-primary)]'
                    : 'border-border-subtle hover:border-border-visible'
                }`}
              >
                <div
                  className="relative h-16 w-full"
                  style={{ background: `linear-gradient(150deg, ${item.from}, ${item.to})` }}
                >
                  <div
                    className="absolute inset-x-2 top-2 overflow-hidden bg-black/25 p-1.5"
                    style={{ borderRadius: Math.max(4, snapshot.shape.radius / 2) }}
                  >
                    {[0, 1, 2].map((row) => (
                      <div
                        key={row}
                        style={{
                          height: 5,
                          marginTop: row ? rowGap : 0,
                          borderTop:
                            snapshot.shape.separator === 'lines' && row > 0
                              ? '1px solid rgba(255,255,255,0.18)'
                              : undefined,
                          background:
                            snapshot.shape.separator === 'zebra' && row % 2 === 1
                              ? 'rgba(255,255,255,0.07)'
                              : undefined,
                        }}
                      >
                        <span
                          className="block h-full rounded-full bg-white/[0.28]"
                          style={{ width: row === 0 ? '55%' : row === 1 ? '72%' : '40%' }}
                        />
                      </div>
                    ))}
                  </div>

                  <span
                    className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full ring-1 ring-black/25"
                    style={{ backgroundColor: accent }}
                  />

                  {active && (
                    <span className="absolute bottom-1.5 right-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--accent-primary)]">
                      <Icon name="check" size={10} className="text-[var(--bg-primary)]" />
                    </span>
                  )}
                </div>

                <div className="px-2 py-1.5">
                  <span
                    className={`block truncate text-[11px] ${
                      active ? 'text-[var(--accent-primary)]' : 'text-text-secondary'
                    }`}
                  >
                    {item.label}
                  </span>
                  <span className="block truncate text-[10px] text-text-tertiary">{item.hint}</span>
                </div>
              </button>
            );
          })}
        </div>

        {/* 51: свои пресеты, полный снимок */}
        <div className="mt-3 space-y-2 border-t border-border-subtle pt-3">
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="название пресета"
              aria-label="название пресета"
              maxLength={24}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || !name.trim()) return;
                saveAppearancePreset(name.trim());
                setName('');
              }}
              className="min-w-0 flex-1 rounded-lg border border-border-subtle bg-white/[0.04] px-3 py-2 text-xs text-text-primary outline-none transition-ui duration-200 placeholder:text-text-tertiary hover:border-border-visible focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-muted)]"
            />
            <button
              type="button"
              disabled={!name.trim()}
              onClick={() => {
                saveAppearancePreset(name.trim());
                setName('');
              }}
              className="flex-shrink-0 rounded-xl border border-border-subtle bg-white/[0.04] px-3 py-2 text-xs text-text-primary transition-ui duration-200 hover:border-[var(--accent-primary)] hover:bg-[var(--accent-muted)] hover:text-[var(--accent-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              сохранить
            </button>
          </div>

          {presets.length === 0 && (
            <p className="py-2 text-xs text-text-tertiary">нет сохранённых пресетов</p>
          )}

          {presets.map((preset) => {
            const active = preset.themeId === themeId && snapshotKey(preset.appearance) === currentKey;
            const accent =
              preset.appearance.theme.accentMode === 'custom'
                ? preset.appearance.theme.accentHex
                : (themes[preset.themeId]?.colors.accent.primary ??
                  preset.appearance.theme.accentHex);

            return (
              <div
                key={preset.id}
                className={`group flex items-center gap-2 rounded-xl border px-3 py-2 transition-ui duration-200 ${
                  active
                    ? 'border-[var(--accent-primary)] bg-[var(--accent-muted)]'
                    : 'border-border-subtle bg-white/[0.02] hover:border-border-visible'
                }`}
              >
                <div
                  className="h-6 w-9 flex-shrink-0 rounded"
                  style={{ background: `linear-gradient(150deg, #161616, ${accent})` }}
                />
                <button
                  type="button"
                  onClick={() => applyAppearancePreset(preset.id)}
                  className="min-w-0 flex-1 truncate text-left text-xs text-text-primary transition-colors duration-200 hover:text-[var(--accent-primary)] focus-visible:outline-none focus-visible:text-[var(--accent-primary)]"
                >
                  {preset.name}
                </button>
                {active && (
                  <Icon
                    name="check"
                    size={11}
                    className="flex-shrink-0 text-[var(--accent-primary)]"
                  />
                )}
                <button
                  type="button"
                  onClick={() => deleteAppearancePreset(preset.id)}
                  aria-label={`удалить пресет ${preset.name}`}
                  className="rounded-md p-1 text-text-tertiary opacity-0 transition-ui duration-200 hover:bg-red-500/10 hover:text-red-400 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                >
                  <Icon name="trash-2" size={12} />
                </button>
              </div>
            );
          })}
        </div>
        <MockNote>пресет хранит всё оформление целиком, включая тему, фон, типографику и лейаут</MockNote>
      </SettingsCard>

      {/* 53: рулетка */}
      <SettingsCard
        icon="shuffle"
        title="рулетка"
        hint="случайный образ при запуске"
        right={
          <SettingsToggle
            checked={roulette.onLaunch}
            onChange={(next) => updateAppearance('roulette', { onLaunch: next })}
            label="рулетка при запуске"
          />
        }
      >
        <div className="flex items-center gap-5 px-5 py-4">
          <div className="relative flex-shrink-0">
            <div
              className="h-24 w-24 rounded-full"
              style={{
                background: `conic-gradient(${WHEEL_SLICES.map(
                  (color, index) =>
                    `${color} ${index * (100 / WHEEL_SLICES.length)}% ${
                      (index + 1) * (100 / WHEEL_SLICES.length)
                    }%`
                ).join(', ')})`,
                transform: `rotate(${angle}deg)`,
                transitionProperty: 'transform',
                transitionTimingFunction: 'cubic-bezier(0.2, 0.9, 0.4, 1)',
                transitionDuration: spinning ? '800ms' : '0ms',
              }}
            />
            <div className="absolute inset-3 flex items-center justify-center rounded-full bg-bg-primary">
              <Icon name="sparkles" size={18} className="text-[var(--accent-primary)]" />
            </div>
            <div className="absolute -top-1 left-1/2 h-3 w-2 -translate-x-1/2 rounded-b bg-white/70" />
          </div>

          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  { id: 'theme', label: 'тема' },
                  { id: 'accent', label: 'акцент' },
                  { id: 'background', label: 'фон' },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={roulette[item.id]}
                  onClick={() => updateAppearance('roulette', { [item.id]: !roulette[item.id] })}
                  className={`rounded-lg border px-2.5 py-1 text-[10px] transition-ui duration-200 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                    roulette[item.id]
                      ? 'border-[var(--accent-primary)] bg-[var(--accent-muted)] text-[var(--accent-primary)]'
                      : 'border-border-subtle bg-white/[0.02] text-text-tertiary hover:border-border-visible hover:text-text-secondary'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={spin}
              disabled={!roulette.theme && !roulette.accent && !roulette.background}
              className="w-full rounded-xl border border-border-subtle bg-white/[0.04] px-3 py-2 text-[11px] text-text-primary transition-ui duration-200 hover:border-[var(--accent-primary)] hover:bg-[var(--accent-muted)] hover:text-[var(--accent-primary)] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              крутить сейчас
            </button>
          </div>
        </div>
      </SettingsCard>

      {/* 54: сброс и откат */}
      <SettingsCard
        icon="rotate-ccw"
        title="сброс и откат"
        hint="вернуть как было"
        bodyClassName="divide-y divide-border-subtle"
      >
        <SettingsRow
          icon="rotate-ccw"
          title="сбросить тему и акцент"
          hint="только раздел темы, остальное оформление остаётся"
          onClick={() => resetAppearanceSection('theme')}
          right={<Icon name="rotate-ccw" size={13} className="opacity-50" />}
        />
        <SettingsRow
          icon="trash-2"
          title="сбросить всё оформление"
          hint="тема, фон, типографика, лейаут; свои темы остаются"
          danger
          onClick={resetAppearance}
          right={<Icon name="trash-2" size={13} className="opacity-50" />}
        />
        <SettingsRow
          icon="history"
          title="отменить последнее изменение"
          hint={appearanceUndo ? 'шаг назад доступен' : 'пока нечего отменять'}
          onClick={undoAppearance}
          disabled={!appearanceUndo}
          right={<SettingsPill icon="history">ctrl + z</SettingsPill>}
        />
      </SettingsCard>
    </div>
  );
}
