import { useStore } from '@store/store';
import type { AppearanceSettings } from '@store/slices/appearance';
import { SettingsCard, SettingsRow, SettingsToggle } from '../SettingsUi';
import { MockChip, MockNote, MockSlider } from './AppearanceMock';

const PAGE_TRANSITIONS = [
  { id: 'fade', label: 'фейд' },
  { id: 'slide', label: 'слайд' },
  { id: 'none', label: 'без' },
] as const;


export function SectionMotionWindow() {
  const motion = useStore((s) => s.appearance.motion);
  const layout = useStore((s) => s.appearance.layout);
  const updateAppearance = useStore((s) => s.updateAppearance);

  const update = (patch: Partial<AppearanceSettings['motion']>) =>
    updateAppearance('motion', patch);
  const updateLayout = (patch: Partial<AppearanceSettings['layout']>) =>
    updateAppearance('layout', patch);

  const duration = motion.speed > 0 ? Math.round(240 / motion.speed) : 0;

  return (
    <div className="flex flex-col gap-4">
      {/* 44: скорость анимаций */}
      <SettingsCard
        icon="arrow-big-up-dash"
        title="скорость анимаций"
        hint="множитель ко всем переходам"
        bodyClassName="space-y-4 px-5 py-4"
      >
        <div className="group relative h-16 overflow-hidden rounded-xl border border-border-subtle bg-white/[0.02]">
          <div
            className="absolute left-2 top-1/2 h-8 w-8 -translate-y-1/2 rounded-lg bg-[var(--accent-primary)] opacity-80 transition-[left] ease-out group-hover:left-[calc(100%-2.5rem)]"
            style={{ transitionDuration: `${duration}ms` }}
          />
        </div>

        <div className="flex flex-wrap gap-1.5">
          {[0.5, 1, 1.5, 2].map((value) => (
            <MockChip key={value} active={motion.speed === value} onClick={() => update({ speed: value })}>
              x{value}
            </MockChip>
          ))}
          <MockChip active={motion.speed === 0} onClick={() => update({ speed: 0 })} icon="minus">
            выкл
          </MockChip>
        </div>

        <MockSlider
          label="множитель"
          value={motion.speed}
          min={0}
          max={2}
          step={0.25}
          unit="x"
          onChange={(value) => update({ speed: value })}
          disabled={motion.speed === 0}
          hint="системная настройка уменьшить движение учитывается всегда"
        />
      </SettingsCard>

      {/* 45: переходы страниц */}
      <SettingsCard
        icon="arrow-left-right"
        title="переходы страниц"
        hint="стиль анимации"
        bodyClassName="space-y-4 px-5 py-4"
      >
        <div className="flex flex-wrap gap-1.5">
          {PAGE_TRANSITIONS.map((item) => (
            <MockChip
              key={item.id}
              active={motion.pageTransition === item.id}
              onClick={() => update({ pageTransition: item.id })}
            >
              {item.label}
            </MockChip>
          ))}
        </div>

        <div className="group relative h-20 overflow-hidden rounded-xl border border-border-subtle bg-white/[0.02]">
          <div
            className={`absolute inset-3 rounded-lg bg-white/[0.04] transition-ui ease-out group-hover:opacity-100 ${
              motion.pageTransition === 'slide'
                ? 'group-hover:translate-x-2'
                : motion.pageTransition === 'fade'
                  ? 'group-hover:opacity-60'
                  : ''
            }`}
            style={{ transitionDuration: `${duration}ms` }}
          >
            <div className="p-2">
              <div className="h-1.5 w-1/2 rounded-full bg-white/[0.14]" />
              <div className="mt-1.5 h-1.5 w-2/3 rounded-full bg-white/[0.07]" />
            </div>
          </div>
        </div>
      </SettingsCard>

      {/* 46: микроанимации */}
      <SettingsCard
        icon="circle-bounce"
        title="микроанимации"
        hint="нажатия, ховеры и свечение акцента"
        bodyClassName="space-y-4 px-5 py-4"
      >
        <div className="grid grid-cols-3 gap-2">
          <button
            type="button"
            onClick={() => update({ micro: { ...motion.micro, press: !motion.micro.press } })}
            aria-pressed={motion.micro.press}
            className={`rounded-xl border px-2 py-3 text-[10px] transition-ui duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
              motion.micro.press
                ? 'border-[var(--accent-primary)] bg-[var(--accent-muted)] text-[var(--accent-primary)] active:scale-95'
                : 'border-border-subtle bg-white/[0.02] text-text-tertiary'
            }`}
          >
            нажатие
          </button>
          <button
            type="button"
            onClick={() => update({ micro: { ...motion.micro, hover: !motion.micro.hover } })}
            aria-pressed={motion.micro.hover}
            className={`rounded-xl border px-2 py-3 text-[10px] transition-ui duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
              motion.micro.hover
                ? 'border-[var(--accent-primary)] bg-[var(--accent-muted)] text-[var(--accent-primary)] hover:-translate-y-0.5'
                : 'border-border-subtle bg-white/[0.02] text-text-tertiary'
            }`}
          >
            ховер
          </button>
          <button
            type="button"
            onClick={() => update({ micro: { ...motion.micro, glow: !motion.micro.glow } })}
            aria-pressed={motion.micro.glow}
            className={`rounded-xl border px-2 py-3 text-[10px] transition-ui duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
              motion.micro.glow
                ? 'border-[var(--accent-primary)] bg-[var(--accent-muted)] text-[var(--accent-primary)] ring-1 ring-[var(--accent-primary)]'
                : 'border-border-subtle bg-white/[0.02] text-text-tertiary'
            }`}
          >
            свечение
          </button>
        </div>
        <MockNote>тумблеры живые: выключенный эффект сразу пропадает на плитках выше</MockNote>
      </SettingsCard>

      {/* 47: поверх окон */}
      <SettingsCard
        icon="picture-in-picture-2"
        title="поверх окон"
        hint="окно держится сверху"
        bodyClassName="divide-y divide-border-subtle"
      >
        <SettingsRow
          title="поверх всех окон"
          hint="плеер не прячется за браузером"
          right={
            <SettingsToggle
              checked={motion.onTop}
              onChange={(next) => update({ onTop: next })}
              label="поверх всех окон"
            />
          }
        />
      </SettingsCard>

      {/* 48: окно */}
      <SettingsCard
        icon="app-window"
        title="окно"
        hint="размер и позиция между запусками"
        bodyClassName="divide-y divide-border-subtle"
      >
        <SettingsRow
          title="запоминать размер"
          right={
            <SettingsToggle
              checked={motion.rememberSize}
              onChange={(next) => update({ rememberSize: next })}
              label="запоминать размер окна"
            />
          }
        />
        <SettingsRow
          title="запоминать позицию"
          hint="при выключении окно открывается по центру"
          right={
            <SettingsToggle
              checked={motion.rememberPosition}
              onChange={(next) => update({ rememberPosition: next })}
              label="запоминать позицию окна"
            />
          }
        />
        <SettingsRow
          title="мини-плеер при сворачивании"
          hint="компактная панель поверх окон, пока главное окно свернуто"
          right={
            <SettingsToggle
              checked={layout.miniOnMinimize}
              onChange={(next) => updateLayout({ miniOnMinimize: next })}
              label="показывать мини-плеер при сворачивании окна"
            />
          }
        />
        <SettingsRow
          title="сворачивать в трей"
          hint="крестик прячет окно в трей, музыка продолжает играть"
          right={
            <SettingsToggle
              checked={layout.trayOnClose}
              onChange={(next) => updateLayout({ trayOnClose: next })}
              label="сворачивать в трей при закрытии окна"
            />
          }
        />
      </SettingsCard>
    </div>
  );
}
