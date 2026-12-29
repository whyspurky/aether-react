import type { ReactNode } from 'react';
import { useStore } from '@store/store';
import {
  PERSIST_SECS_OPTIONS,
  PERF_IMPACTS,
  PERF_PRESETS,
  PERF_RESOURCES,
  POSITION_TICK_OPTIONS,
  perfSavings,
  type CoverQuality,
  type PerfFlags,
  type PerfPresetId,
  type PerfResource,
  type PerfRowId,
  type PotatoTrigger,
} from '@store/slices/ui';
import {
  SettingsCard,
  SettingsExpand,
  SettingsPill,
  SettingsRow,
  SettingsSegmented,
  SettingsStat,
  SettingsToggle,
} from './SettingsUi';

interface PerfRowConfig {
  id: PerfRowId;
  icon: string;
  title: string;
  hint: string;
  dimmed?: boolean;
  control: ReactNode;
}

export function SettingsTabPerformance() {
  const perf = useStore((s) => s.perf);
  const potato = useStore((s) => s.potato);
  const setPotatoEnabled = useStore((s) => s.setPotatoEnabled);
  const setPotatoTrigger = useStore((s) => s.setPotatoTrigger);
  const coverEnabled = useStore((s) => s.coverBackground.enabled);
  const setCoverEnabled = useStore((s) => s.setCoverEnabled);
  const setPerfFlag = useStore((s) => s.setPerfFlag);
  const applyPerfPreset = useStore((s) => s.applyPerfPreset);

  const activePreset =
    (Object.keys(PERF_PRESETS) as PerfPresetId[]).find((id) => {
      const preset = PERF_PRESETS[id];
      const sameFlags = (Object.keys(preset.values) as (keyof PerfFlags)[]).every(
        (key) => perf[key] === preset.values[key]
      );
      return sameFlags && coverEnabled === preset.coverEnabled;
    }) ?? null;

  const savings = perfSavings(perf, coverEnabled);

  const rows: Record<PerfResource, PerfRowConfig[]> = {
    gpu: [
      {
        id: 'panelsBlur',
        icon: 'opacity',
        title: 'размытие панелей',
        hint: 'плеер, тайтлбар, сайдбар, меню и модалки',
        control: (
          <SettingsToggle
            checked={perf.panelsBlur}
            label="переключить размытие панелей"
            onChange={() => setPerfFlag('panelsBlur', !perf.panelsBlur)}
          />
        ),
      },
      {
        id: 'noise',
        icon: 'sparkles',
        title: 'шум и зерно',
        hint: 'текстурный слой',
        control: (
          <SettingsToggle
            checked={perf.noise}
            label="переключить шум"
            onChange={() => setPerfFlag('noise', !perf.noise)}
          />
        ),
      },
      {
        id: 'motionTransitions',
        icon: 'repeat',
        title: 'переходы',
        hint: 'ховеры, смена цветов, нажатия кнопок',
        control: (
          <SettingsToggle
            checked={perf.motionTransitions}
            label="переключить переходы"
            onChange={() => setPerfFlag('motionTransitions', !perf.motionTransitions)}
          />
        ),
      },
      {
        id: 'coverBackground',
        icon: 'palette',
        title: 'фоновая обложка',
        hint: 'полноэкранный блюр',
        control: (
          <SettingsToggle
            checked={coverEnabled}
            label="переключить фоновую обложку"
            onChange={() => setCoverEnabled(!coverEnabled)}
          />
        ),
      },
    ],
    cpu: [
      {
        id: 'positionTickMs',
        icon: 'clock',
        title: 'частота прогресса',
        hint: 'как часто приходит позиция',
        control: (
          <SettingsSegmented<number>
            value={perf.positionTickMs}
            onChange={(value) => setPerfFlag('positionTickMs', value)}
            options={POSITION_TICK_OPTIONS.map((ms) => ({ value: ms, label: `${ms} мс` }))}
            label="частота прогресса"
          />
        ),
      },
      {
        id: 'spectrum',
        icon: 'audio-lines',
        title: 'спектр в эквалайзере',
        hint: 'живая кривая на вкладке звука',
        control: (
          <SettingsToggle
            checked={perf.spectrum}
            label="переключить спектр"
            onChange={() => setPerfFlag('spectrum', !perf.spectrum)}
          />
        ),
      },
      {
        id: 'persistSecs',
        icon: 'history',
        title: 'сохранение позиции',
        hint: 'как часто пишется позиция',
        control: (
          <SettingsSegmented<number>
            value={perf.persistSecs}
            onChange={(value) => setPerfFlag('persistSecs', value)}
            options={PERSIST_SECS_OPTIONS.map((sec) => ({ value: sec, label: `${sec} с` }))}
            label="сохранение позиции"
          />
        ),
      },
    ],
    ram: [
      {
        id: 'coverQuality',
        icon: 'music',
        title: 'качество обложек',
        hint: 'потолок размера',
        control: (
          <SettingsSegmented<CoverQuality>
            value={perf.coverQuality}
            onChange={(value) => setPerfFlag('coverQuality', value)}
            options={[
              { value: 't500x500', label: '500px' },
              { value: 't300x300', label: '300px' },
              { value: 't200x200', label: '200px' },
            ]}
            label="качество обложек"
          />
        ),
      },
      {
        id: 'prefetchQueue',
        icon: 'download-cloud',
        title: 'догрузка очереди',
        hint: 'похожие треки и популярное в фоне',
        control: (
          <SettingsToggle
            checked={perf.prefetchQueue}
            label="переключить догрузку очереди"
            onChange={() => setPerfFlag('prefetchQueue', !perf.prefetchQueue)}
          />
        ),
      },
    ],
  };

  return (
    <div className="flex flex-col gap-4">
      <SettingsCard
        icon="flame"
        title="режим экономии"
        hint="максимально упрощает визуал, когда окно не нужно"
        accent={potato.enabled}
        divider={potato.enabled}
        right={
          <SettingsToggle
            checked={potato.enabled}
            label="переключить режим экономии"
            onChange={() => setPotatoEnabled(!potato.enabled)}
          />
        }
      >
        <SettingsExpand open={potato.enabled}>
          <SettingsRow
            icon="clock"
            title="когда включать"
            hint="визуал вернётся сам, настройки не меняются"
            right={
              <SettingsSegmented<PotatoTrigger>
                value={potato.trigger}
                onChange={setPotatoTrigger}
                options={[
                  { value: 'blur', label: 'не в фокусе' },
                  { value: 'minimized', label: 'свернуто' },
                ]}
                label="когда включать"
              />
            }
          />
        </SettingsExpand>
      </SettingsCard>

      <SettingsCard
        icon="gauge"
        title="производительность"
        hint={activePreset ? PERF_PRESETS[activePreset].hint : 'свои настройки'}
        bodyClassName="space-y-3 px-5 py-4"
      >
        <div className="grid grid-cols-3 gap-2">
          {(Object.keys(PERF_PRESETS) as PerfPresetId[]).map((id) => {
            const active = activePreset === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => applyPerfPreset(id)}
                aria-pressed={active}
                className={`rounded-lg border px-3 py-2.5 text-xs transition-ui duration-200 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                  active
                    ? 'border-[var(--accent-primary)] bg-[var(--accent-muted)] text-[var(--accent-primary)]'
                    : 'border-border-subtle bg-white/[0.02] text-text-tertiary hover:border-border-visible hover:text-text-secondary'
                }`}
              >
                {PERF_PRESETS[id].label}
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-3 gap-2">
          {PERF_RESOURCES.map((resource) => (
            <SettingsStat
              key={resource.id}
              label={resource.title}
              value={savings[resource.id] > 0 ? `-${savings[resource.id]}%` : '0%'}
              accent={savings[resource.id] > 0}
            />
          ))}
        </div>
      </SettingsCard>

      {PERF_RESOURCES.map((resource) => (
        <SettingsCard
          key={resource.id}
          icon={resource.icon}
          title={resource.title}
          hint={resource.hint}
          right={
            <SettingsPill tone={savings[resource.id] > 0 ? 'accent' : 'muted'}>
              {savings[resource.id] > 0 ? `-${savings[resource.id]}%` : '0%'}
            </SettingsPill>
          }
          bodyClassName="divide-y divide-border-subtle"
        >
          {rows[resource.id].map((row) => {
            const saving = PERF_IMPACTS[row.id].saving(perf, coverEnabled);
            return (
              <SettingsRow
                key={row.id}
                icon={row.icon}
                title={row.title}
                hint={row.hint}
                disabled={row.dimmed}
                right={
                  <>
                    {saving > 0 && <SettingsPill tone="accent">-{saving}%</SettingsPill>}
                    {row.control}
                  </>
                }
              />
            );
          })}
        </SettingsCard>
      ))}
    </div>
  );
}
