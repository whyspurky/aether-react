import { useEffect, useState } from "react";
import { Icon } from "@components/ui/Icon";
import { ConfirmModal } from "@components/ui/ConfirmModal";
import { PrecisionSlider } from "@components/ui/PrecisionSlider";
import { useStore } from "@store/store";
import { api } from "@lib/api";
import type { AudioQuality } from "@store/types";
import type { AudioSection } from "../SettingsSidebar";
import { EqSpectrumSection } from "@/components/settings/audio/EqSpectrumSection";
import { EQ_PRESETS } from "@lib/eqPresets";
import {
  SettingsCard,
  SettingsExpand,
  SettingsPill,
  SettingsRow,
  SettingsSegmented,
  SettingsStat,
  SettingsToggle,
  settingsInputClass,
} from "../SettingsUi";

const QUALITY_OPTIONS: { id: AudioQuality; label: string; hint: string }[] = [
  { id: "best", label: "максимальное", hint: "выбирается лучший битрейт" },
  { id: "high", label: "высокое", hint: "256 кбит/с" },
  { id: "medium", label: "среднее", hint: "160 кбит/с" },
  { id: "low", label: "низкое", hint: "96 кбит/с" },
];

const TRANSITION_OPTIONS = [
  { id: "off" as const, label: "выкл" },
  { id: "gapless" as const, label: "бесшовно" },
  { id: "crossfade" as const, label: "кроссфейд" },
];

// сила бесшовности 1..5: чем выше, тем смелее режется тишина по краям
const GAPLESS_STRENGTH_LABELS = [
  "слабо",
  "ниже среднего",
  "средне",
  "выше среднего",
  "сильно",
];

const EQ_KIND_OPTIONS = [
  { id: "peaking" as const, label: "пиковый" },
  { id: "lowShelf" as const, label: "низкая полка" },
  { id: "highShelf" as const, label: "высокая полка" },
  { id: "lowPass" as const, label: "низкие частоты" },
  { id: "highPass" as const, label: "высокие частоты" },
  { id: "notch" as const, label: "вырез" },
  { id: "bandPass" as const, label: "полосовой" },
];

// лимит кэша: тот же язык инпута, но узкое поле с выравниванием вправо
const cacheLimitInputClass = `${settingsInputClass.replace(
  "w-full",
  "w-20 text-right tabular-nums",
)} disabled:cursor-not-allowed disabled:opacity-40`;

function formatSize(bytes: number): string {
  if (!bytes) return "0 мб";
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} мб`;
}

function DeviceGrid({
  devices,
  value,
  onChange,
}: {
  devices: { id: string; name: string; detail: string; isDefault: boolean }[];
  value: string;
  onChange: (id: string) => void;
}) {
  const options = [
    {
      id: "",
      label: "По умолчанию",
      subtitle: "Системное устройство",
      isDefault: true,
    },
    ...devices.map((device) => ({
      id: device.id,
      label: device.name,
      subtitle: device.detail || "Устройство вывода",
      isDefault: device.isDefault,
    })),
  ];

  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {options.map((device, index) => {
        const active = device.id === value;
        return (
          <button
            key={`${device.id}-${index}`}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(device.id)}
            className={`group relative flex cursor-pointer flex-col gap-2.5 rounded-xl border p-3.5 text-left transition-ui duration-200 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
              active
                ? "border-[var(--accent-primary)] bg-white/[0.04]"
                : "border-border-subtle bg-white/[0.02] hover:-translate-y-0.5 hover:border-border-visible hover:bg-white/[0.05]"
            }`}
          >
            <span className="flex w-full items-start justify-between">
              <span
                className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors duration-200 ${
                  active
                    ? "bg-[var(--accent-primary)]"
                    : "bg-white/[0.05] group-hover:bg-white/[0.08]"
                }`}
              >
                <Icon
                  name="speaker"
                  size={15}
                  className={active ? "text-bg-primary" : "opacity-70"}
                />
              </span>

              {active ? (
                <span className="flex h-4 w-4 items-center justify-center rounded-full bg-[var(--accent-primary)]">
                  <Icon name="check" size={10} className="text-bg-primary" />
                </span>
              ) : device.isDefault ? (
                <span className="rounded-md bg-white/[0.06] px-2 py-0.5 text-[10px] text-text-tertiary">
                  системное
                </span>
              ) : null}
            </span>

            <span className="min-w-0">
              <span className="line-clamp-2 break-words text-[13px] font-medium leading-snug text-text-primary">
                {device.label}
              </span>
              <span className="mt-1 block truncate text-[11px] text-text-tertiary">
                {device.subtitle}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function EqNumberField({
  value,
  min,
  max,
  suffix,
  ariaLabel,
  onCommit,
}: {
  value: number;
  min: number;
  max: number;
  suffix: string;
  ariaLabel: string;
  onCommit: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setText(String(value));
  }, [focused, value]);

  const commit = (raw: string) => {
    const parsed = Number(raw.replace(",", "."));
    if (!Number.isFinite(parsed)) {
      setText(String(value));
      return;
    }
    const clamped = Math.max(min, Math.min(max, parsed));
    onCommit(clamped);
    setText(String(clamped));
  };

  return (
    <label className="relative">
      <input
        type="text"
        inputMode="decimal"
        value={text}
        aria-label={ariaLabel}
        onFocus={() => setFocused(true)}
        onChange={(event) => {
          const raw = event.target.value;
          setText(raw);
          const parsed = Number(raw.replace(",", "."));
          if (raw.trim() !== "" && Number.isFinite(parsed)) {
            onCommit(Math.max(min, Math.min(max, parsed)));
          }
        }}
        onBlur={() => {
          setFocused(false);
          commit(text);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape") {
            setText(String(value));
            event.currentTarget.blur();
          }
        }}
        className="w-full rounded-lg border border-border-subtle bg-white/[0.03] py-1 pl-1.5 pr-5 text-right text-[10px] tabular-nums text-text-secondary outline-none transition-colors duration-200 hover:border-border-visible focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-muted)]"
      />
      <span className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-[8px] leading-none text-text-tertiary">
        {suffix}
      </span>
    </label>
  );
}

type ClearScope = "temp" | "offline" | "all" | null;

export function SettingsTabAudio({ section }: { section: AudioSection }) {
  // подписка на конкретные поля: тик прогресса загрузки не перерисовывает весь таб
  const entriesMap = useStore((s) => s.offline.entries);
  const sizes = useStore((s) => s.offline.sizes);
  const cacheEnabled = useStore((s) => s.offline.cacheEnabled);
  const cacheLimitMb = useStore((s) => s.offline.cacheLimitMb);
  const cacheMaxAgeDays = useStore((s) => s.offline.cacheMaxAgeDays);
  const quality = useStore((s) => s.offline.quality);
  const autoSave = useStore((s) => s.offline.autoSave);
  const setCacheEnabled = useStore((s) => s.setCacheEnabled);
  const setAudioQuality = useStore((s) => s.setAudioQuality);
  const setAutoSave = useStore((s) => s.setAutoSave);
  const setCacheLimit = useStore((s) => s.setCacheLimit);
  const setCacheMaxAgeDays = useStore((s) => s.setCacheMaxAgeDays);
  const playAltUploads = useStore((s) => s.offline.playAltUploads);
  const setPlayAltUploads = useStore((s) => s.setPlayAltUploads);
  const altUploadsCrossSource = useStore((s) => s.offline.altUploadsCrossSource);
  const setAltUploadsCrossSource = useStore((s) => s.setAltUploadsCrossSource);
  const refreshCache = useStore((s) => s.refreshCache);
  const outputDevice = useStore((s) => s.audio.outputDevice);
  const setOutputDevice = useStore((s) => s.setOutputDevice);
  const normalization = useStore((s) => s.audio.normalization);
  const setNormalization = useStore((s) => s.setNormalization);
  const normalizationTargetLufs = useStore(
    (s) => s.audio.normalizationTargetLufs,
  );
  const setNormalizationTargetLufs = useStore(
    (s) => s.setNormalizationTargetLufs,
  );
  const normalizationMode = useStore((s) => s.audio.normalizationMode);
  const setNormalizationMode = useStore((s) => s.setNormalizationMode);
  const eqEnabled = useStore((s) => s.audio.eqEnabled);
  const setEqEnabled = useStore((s) => s.setEqEnabled);
  const eqPreampDb = useStore((s) => s.audio.eqPreampDb);
  const setEqPreamp = useStore((s) => s.setEqPreamp);
  const eqBands = useStore((s) => s.audio.eqBands);
  const eqPreset = useStore((s) => s.audio.eqPreset);
  const setEqPreset = useStore((s) => s.setEqPreset);
  const setEqBand = useStore((s) => s.setEqBand);
  const addEqBand = useStore((s) => s.addEqBand);
  const removeEqBand = useStore((s) => s.removeEqBand);
  const resetEq = useStore((s) => s.resetEq);
  const transition = useStore((s) => s.audio.transition);
  const setTransition = useStore((s) => s.setTransition);
  const crossfadeSecs = useStore((s) => s.audio.crossfadeSecs);
  const setCrossfadeSecs = useStore((s) => s.setCrossfadeSecs);
  const gaplessStrength = useStore((s) => s.audio.gaplessStrength);
  const setGaplessStrength = useStore((s) => s.setGaplessStrength);
  const autoplaySimilar = useStore((s) => s.player.autoplaySimilar);
  const setAutoplaySimilar = useStore((s) => s.setAutoplaySimilar);
  // временно не используется: настройка лирики убрана из ui, стор и бекенд сохранены
  const [devices, setDevices] = useState<
    { id: string; name: string; detail: string; isDefault: boolean }[]
  >([]);
  const [clearScope, setClearScope] = useState<ClearScope>(null);
  const [coverBytes, setCoverBytes] = useState(0);
  const [limitDraft, setLimitDraft] = useState(String(cacheLimitMb));
  const [ageDraft, setAgeDraft] = useState(String(cacheMaxAgeDays));
  const entries = Object.values(entriesMap);
  const tempCount = entries.filter((entry) => !entry.offline).length;
  const offlineCount = entries.filter((entry) => entry.offline).length;
  const totalSize = sizes.temp + sizes.offline;
  const enabled = cacheEnabled;

  useEffect(() => {
    refreshCache();
    api
      .listOutputDevices()
      .then((list) => setDevices(list))
      .catch(() => {});
    // кэш обложек живет отдельно от аудио, размер спрашиваем один раз при входе
    api
      .coverCacheSize()
      .then((size) => setCoverBytes(size ?? 0))
      .catch(() => {});
  }, [refreshCache]);

  useEffect(() => {
    setLimitDraft(String(cacheLimitMb));
  }, [cacheLimitMb]);

  useEffect(() => {
    setAgeDraft(String(cacheMaxAgeDays));
  }, [cacheMaxAgeDays]);

  const applyLimit = async () => {
    const value = Math.max(128, Number(limitDraft) || 2048);
    setCacheLimit(value);
    setLimitDraft(String(value));
    await api.trackEnforceLimit(value, cacheMaxAgeDays);
    await refreshCache();
  };

  const applyAge = async () => {
    const raw = Math.max(0, Math.floor(Number(ageDraft) || 0));
    const value = Math.min(365, raw);
    setCacheMaxAgeDays(value);
    setAgeDraft(String(value));
    await api.trackEnforceLimit(cacheLimitMb, value);
    await refreshCache();
  };

  const toggleCache = async (next: boolean) => {
    if (next === cacheEnabled) return;
    setCacheEnabled(next);
    if (!next) {
      await api.stopAudio();
      useStore.setState((s: any) => ({
        player: {
          ...s.player,
          isPlaying: false,
          isAudioReady: false,
          position: 0,
        },
      }));
      await api.trackClearCache("temp");
      await refreshCache();
    }
  };

  const chooseOutputDevice = async (id: string) => {
    if (id === outputDevice) return;
    setOutputDevice(id);
    try {
      await api.setOutputDevice(id || null);
      await api.stopAudio();
      useStore.setState((s: any) => ({
        player: {
          ...s.player,
          isPlaying: false,
          isAudioReady: false,
          position: 0,
        },
      }));
    } catch {
      setOutputDevice("");
      await api.setOutputDevice(null).catch(() => {});
    }
  };

  const confirmClear = async () => {
    if (!clearScope) return;
    await api.trackClearCache(clearScope);
    setClearScope(null);
    await refreshCache();
  };

  return (
    <div key={section} className="flex flex-col gap-4 animate-settings-in">
      {/* режим прослушивания */}
      <SettingsCard
        icon={enabled ? "database" : "waves-horizontal"}
        title="режим прослушивания"
        hint={
          enabled
            ? "треки сохраняются для дальнейшего использования"
            : "треки сразу удаляются из кэша после прослушивания"
        }
        accent={enabled}
        right={
          <SettingsPill tone={enabled ? "accent" : "muted"}>
            {enabled ? "кэш" : "поток"}
          </SettingsPill>
        }
        className={`${section === "cache" ? "order-1" : "hidden"}`}
        bodyClassName="space-y-3 p-4"
      >
        <div className="flex flex-wrap items-center gap-2">
          <SettingsPill icon="database">{formatSize(totalSize)}</SettingsPill>
          <SettingsPill>{tempCount + offlineCount} треков</SettingsPill>
          {offlineCount > 0 && (
            <SettingsPill icon="download-cloud" tone="accent">
              {offlineCount} в офлайн
            </SettingsPill>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            aria-pressed={!enabled}
            onClick={() => toggleCache(false)}
            className={`group flex items-center gap-3 rounded-xl border px-3.5 py-3 text-left transition-ui duration-200 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
              !enabled
                ? "border-[var(--accent-primary)] bg-white/[0.04]"
                : "border-border-subtle bg-white/[0.02] hover:border-border-visible hover:bg-white/[0.04]"
            }`}
          >
            <span
              className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg transition-colors duration-200 ${
                !enabled
                  ? "bg-[var(--accent-primary)]"
                  : "bg-white/[0.05] group-hover:bg-white/[0.08]"
              }`}
            >
              <Icon
                name="waves-horizontal"
                size={14}
                filled
                className={!enabled ? "text-bg-primary" : "opacity-70"}
              />
            </span>
            <span className="min-w-0">
              <span className="block text-sm text-text-primary">поток</span>
              <span className="mt-0.5 block text-[11px] leading-snug text-text-tertiary">
                без загрузки
              </span>
            </span>
          </button>

          <button
            type="button"
            aria-pressed={enabled}
            onClick={() => toggleCache(true)}
            className={`group flex items-center gap-3 rounded-xl border px-3.5 py-3 text-left transition-ui duration-200 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
              enabled
                ? "border-[var(--accent-primary)] bg-white/[0.04]"
                : "border-border-subtle bg-white/[0.02] hover:border-border-visible hover:bg-white/[0.04]"
            }`}
          >
            <span
              className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg transition-colors duration-200 ${
                enabled
                  ? "bg-[var(--accent-primary)]"
                  : "bg-white/[0.05] group-hover:bg-white/[0.08]"
              }`}
            >
              <Icon
                name="database"
                size={14}
                className={enabled ? "text-bg-primary" : "opacity-70"}
              />
            </span>
            <span className="min-w-0">
              <span className="block text-sm text-text-primary">
                кэширование
              </span>
              <span className="mt-0.5 block text-[11px] leading-snug text-text-tertiary">
                сохранение на диск
              </span>
            </span>
          </button>
        </div>
      </SettingsCard>

      {/* устройство вывода */}
      <SettingsCard
        icon="earbuds"
        title="устройство вывода"
        hint="активный девайс для воспроизведения звука"
        className={`${section === "playback" ? "order-1" : "hidden"}`}
        bodyClassName="px-5 py-4"
      >
        <DeviceGrid
          devices={devices}
          value={outputDevice}
          onChange={chooseOutputDevice}
        />
        {devices.length === 0 && (
          <p className="mt-3 text-[11px] leading-snug text-text-tertiary">
            список устройств недоступен, используется системное
          </p>
        )}
      </SettingsCard>

      {/* воспроизведение */}
      <SettingsCard
        icon="audio-lines"
        title="воспроизведение"
        hint="привычные функции музыкальных плееров"
        className={`${section === "playback" ? "order-3" : "hidden"}`}
        bodyClassName="divide-y divide-border-subtle"
      >
        <div>
          <SettingsRow
            icon="square-equal"
            title="нормализация громкости"
            hint="выравнивает громкость между треками, возможны скачки громкости в первые секунды"
            right={
              <SettingsToggle
                checked={normalization}
                onChange={setNormalization}
                label={
                  normalization
                    ? "выключить нормализацию"
                    : "включить нормализацию"
                }
              />
            }
          />
          <SettingsExpand open={normalization}>
            <div className="px-5 pb-4">
              <div className="rounded-xl border border-border-subtle bg-white/[0.02] px-4 py-3">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-text-tertiary">целевая громкость</span>
                  <span className="tabular-nums text-text-secondary">
                    {normalizationTargetLufs.toFixed(0)} LUFS
                  </span>
                </div>
                <div className="mt-1">
                  <PrecisionSlider
                    value={normalizationTargetLufs}
                    min={-18}
                    max={-9}
                    step={1}
                    ariaLabel="целевая громкость в LUFS"
                    onChange={setNormalizationTargetLufs}
                  />
                </div>
                <p className="mt-2.5 text-[11px] leading-snug text-text-tertiary">
                  -14 как в стриминге, -16 тише, -9 громче
                </p>
                <div className="mt-3 flex items-center justify-between gap-3 border-t border-border-subtle pt-3">
                  <span className="text-[11px] text-text-tertiary">
                    тип замера
                  </span>
                  <SettingsSegmented
                    value={normalizationMode}
                    options={[
                      { value: "accurate" as const, label: "точный" },
                      { value: "fast" as const, label: "быстрый" },
                    ]}
                    onChange={setNormalizationMode}
                    label="точность замера громкости"
                  />
                </div>
              </div>
            </div>
          </SettingsExpand>
        </div>

        <div>
          <SettingsRow
            icon="audio-waveform"
            title="похожие треки после очереди"
            hint="альбом и плейлист продолжатся похожими; волна и радио продолжаются всегда"
            right={
              <SettingsToggle
                checked={autoplaySimilar}
                onChange={() => setAutoplaySimilar(!autoplaySimilar)}
                label={
                  autoplaySimilar
                    ? "выключить автодополнение"
                    : "включить автодополнение"
                }
              />
            }
          />
        </div>

        {/* временно не используется: тумблер текста песни убран из ui, lyricsEnabled остаётся в сторе */}
        <div>
          <SettingsRow
            icon="copy"
            title="копия вместо недоступного трека"
            hint="если трек невозможен для воспроизведения то ищется копия"
            right={
              <SettingsToggle
                checked={playAltUploads}
                onChange={() => setPlayAltUploads(!playAltUploads)}
                label={
                  playAltUploads
                    ? "выключить копии"
                    : "включить копии"
                }
              />
            }
          />
        </div>

        <div>
          <SettingsRow
            icon="globe"
            title="копия с другой платформы"
            hint="если копии нет на той же платформе берутся треки с других"
            right={
              <SettingsToggle
                checked={altUploadsCrossSource}
                onChange={() => setAltUploadsCrossSource(!altUploadsCrossSource)}
                label={
                  altUploadsCrossSource
                    ? "выключить копии с другой платформы"
                    : "включить копии с другой платформы"
                }
              />
            }
          />
        </div>

        <div>
          <SettingsRow
            icon="repeat"
            title="переход между треками"
            hint={
              transition === "off"
                ? "классика"
                : transition === "gapless"
                  ? "убирает тишину по краям треков"
                  : "плавный переход между треками"
            }
          />

          <div className="px-5 pb-4">
            <SettingsSegmented
              value={transition}
              options={TRANSITION_OPTIONS.map((option) => ({
                value: option.id,
                label: option.label,
              }))}
              onChange={setTransition}
              label="переход между треками"
              className="w-full"
            />
          </div>

          <SettingsExpand open={transition === "crossfade"}>
            <div className="px-5 pb-4">
              <div className="rounded-xl border border-border-subtle bg-white/[0.02] px-4 py-3">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-text-tertiary">длина кроссфейда</span>
                  <span className="tabular-nums text-text-secondary">
                    {crossfadeSecs.toFixed(1)} с
                  </span>
                </div>
                <div className="mt-1">
                  <PrecisionSlider
                    value={crossfadeSecs}
                    min={1}
                    max={12}
                    step={0.5}
                    ariaLabel="длина кроссфейда"
                    onChange={setCrossfadeSecs}
                  />
                </div>
              </div>
            </div>
          </SettingsExpand>

          <SettingsExpand open={transition === "gapless"}>
            <div className="px-5 pb-4">
              <div className="rounded-xl border border-border-subtle bg-white/[0.02] px-4 py-3">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-text-tertiary">сила бесшовности</span>
                  <span className="tabular-nums text-text-secondary">
                    {GAPLESS_STRENGTH_LABELS[gaplessStrength - 1] ?? "средне"}
                  </span>
                </div>
                <div className="mt-1">
                  <PrecisionSlider
                    value={gaplessStrength}
                    min={1}
                    max={5}
                    step={1}
                    ariaLabel="сила бесшовности"
                    onChange={setGaplessStrength}
                  />
                </div>
                <p className="mt-2.5 text-[11px] leading-snug text-text-tertiary">
                  сильнее значит смелее режется тишина и тихие затухания по
                  краям
                </p>
              </div>
            </div>
          </SettingsExpand>
        </div>
      </SettingsCard>

      {/* эквалайзер */}
      <SettingsCard
        icon="audio-lines"
        title="эквалайзер"
        hint="спектр трека и 10 полос"
        accent={eqEnabled}
        right={
          <>
            <SettingsPill tone={eqEnabled ? "accent" : "muted"}>
              {eqEnabled ? "включен" : "выключен"}
            </SettingsPill>
            <SettingsToggle
              checked={eqEnabled}
              onChange={setEqEnabled}
              label={eqEnabled ? "выключить эквалайзер" : "включить эквалайзер"}
            />
          </>
        }
        className={`${section === "eq" ? "order-1" : "hidden"}`}
      >
        <SettingsExpand open={eqEnabled}>
          <div className="px-5 pb-4 pt-4">
            <div className="flex flex-wrap items-center gap-1.5 pb-2.5">
              {[{ id: "custom", label: "своя" }, ...EQ_PRESETS].map(
                (preset) => {
                  const active = eqPreset === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setEqPreset(preset.id)}
                      className={`rounded-lg border px-2.5 py-1.5 text-[10px] transition-ui duration-200 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                        active
                          ? "border-[var(--accent-primary)] bg-[var(--accent-muted)] text-[var(--accent-primary)]"
                          : "border-border-subtle bg-white/[0.02] text-text-tertiary hover:border-border-visible hover:text-text-secondary"
                      }`}
                    >
                      {preset.label}
                    </button>
                  );
                },
              )}
            </div>

            <EqSpectrumSection
              bands={eqBands}
              preampDb={eqPreampDb}
              onBandChange={(id, gainDb, freq) =>
                setEqBand(id, { gainDb, freq })
              }
            />

            <div className="mt-3 flex items-center gap-3">
              <span className="w-14 flex-shrink-0 text-[10px] text-text-tertiary">
                усиление
              </span>
              <PrecisionSlider
                value={eqPreampDb}
                min={-12}
                max={6}
                step={0.5}
                ariaLabel="общий уровень эквалайзера"
                onChange={setEqPreamp}
              />
              <span className="w-12 flex-shrink-0 text-right text-[10px] tabular-nums text-text-secondary">
                {eqPreampDb > 0 ? "+" : ""}
                {eqPreampDb.toFixed(1)} дБ
              </span>
            </div>

            <div className="mt-2.5 flex justify-end">
              <button
                type="button"
                disabled={!eqEnabled}
                onClick={resetEq}
                className="rounded-lg border border-border-subtle px-2.5 py-1.5 text-[10px] text-text-tertiary transition-ui duration-200 hover:border-border-visible hover:text-text-secondary active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                сбросить
              </button>
            </div>

            <div className="mt-4 border-t border-border-subtle pt-3.5">
              <div className="flex items-center justify-between">
                <p className="text-[11px] text-text-secondary">фильтры</p>
                <button
                  type="button"
                  disabled={eqBands.length >= 24}
                  onClick={addEqBand}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle px-2.5 py-1.5 text-[10px] text-text-tertiary transition-ui duration-200 hover:border-border-visible hover:text-text-secondary active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Icon name="plus" size={11} />
                  добавить фильтр
                </button>
              </div>

              <div className="mt-2 space-y-1">
                {[...eqBands]
                  .sort((a, b) => a.freq - b.freq || a.id - b.id)
                  .map((band) => (
                    <div
                      key={band.id}
                      className={`grid grid-cols-[auto_minmax(0,1fr)_64px_54px_54px_20px] items-center gap-2 rounded-lg px-2 py-1.5 transition-colors duration-200 hover:bg-white/[0.03] ${
                        band.enabled ? "" : "opacity-45"
                      }`}
                    >
                      <button
                        type="button"
                        role="switch"
                        aria-checked={band.enabled}
                        aria-label={
                          band.enabled ? "выключить фильтр" : "включить фильтр"
                        }
                        onClick={() =>
                          setEqBand(band.id, { enabled: !band.enabled })
                        }
                        className={`relative h-4 w-7 flex-shrink-0 rounded-full transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] focus-visible:ring-offset-1 focus-visible:ring-offset-bg-primary ${
                          band.enabled
                            ? "bg-[var(--accent-primary)]"
                            : "bg-white/[0.14]"
                        }`}
                      >
                        <span
                          className={`absolute top-0.5 h-3 w-3 rounded-full bg-white transition-ui duration-200 ${
                            band.enabled ? "left-3.5" : "left-0.5"
                          }`}
                        />
                      </button>

                      <select
                        value={band.kind}
                        onChange={(e) =>
                          setEqBand(band.id, {
                            kind: e.target
                              .value as (typeof EQ_KIND_OPTIONS)[number]["id"],
                          })
                        }
                        aria-label="тип фильтра"
                        className="min-w-0 rounded-lg border border-border-subtle bg-white/[0.03] px-2 py-1 text-[10px] text-text-secondary outline-none transition-colors duration-200 hover:border-border-visible focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-muted)]"
                      >
                        {EQ_KIND_OPTIONS.map((option) => (
                          <option key={option.id} value={option.id}>
                            {option.label}
                          </option>
                        ))}
                      </select>

                      <EqNumberField
                        value={band.freq}
                        min={20}
                        max={20000}
                        suffix="гц"
                        ariaLabel="частота фильтра"
                        onCommit={(freq) => setEqBand(band.id, { freq })}
                      />

                      <EqNumberField
                        value={band.gainDb}
                        min={-18}
                        max={18}
                        suffix="дб"
                        ariaLabel="усиление фильтра"
                        onCommit={(gainDb) => setEqBand(band.id, { gainDb })}
                      />

                      <EqNumberField
                        value={band.q}
                        min={0.1}
                        max={10}
                        suffix="q"
                        ariaLabel="добротность фильтра"
                        onCommit={(q) => setEqBand(band.id, { q })}
                      />

                      <button
                        type="button"
                        onClick={() => removeEqBand(band.id)}
                        aria-label="удалить фильтр"
                        className="flex h-5 w-5 items-center justify-center rounded-md text-text-tertiary transition-colors duration-200 hover:bg-white/[0.06] hover:text-text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
                      >
                        <Icon name="x" size={11} />
                      </button>
                    </div>
                  ))}
              </div>
            </div>
          </div>
        </SettingsExpand>
      </SettingsCard>

      {/* качество */}
      <SettingsCard
        icon="audio-waveform"
        title="качество"
        hint="применяется и к потоку, и к загрузке в кэш"
        className={`${section === "playback" ? "order-2" : "hidden"}`}
        bodyClassName="grid grid-cols-1 gap-2 p-4 sm:grid-cols-2"
      >
        {QUALITY_OPTIONS.map((option) => {
          const active = quality === option.id;
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={active}
              onClick={() => setAudioQuality(option.id)}
              className={`group relative flex min-h-[68px] items-start justify-between gap-2 rounded-xl border px-3.5 py-3 text-left transition-ui duration-200 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                active
                  ? "border-[var(--accent-primary)] bg-white/[0.04]"
                  : "border-border-subtle bg-white/[0.02] hover:-translate-y-0.5 hover:border-border-visible hover:bg-white/[0.05]"
              }`}
            >
              <span className="min-w-0">
                <span className="block text-sm text-text-primary">
                  {option.label}
                </span>
                <span className="mt-0.5 block text-[11px] leading-snug text-text-tertiary">
                  {option.hint}
                </span>
              </span>
              <span
                className={`mt-0.5 flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full border transition-colors duration-200 ${
                  active
                    ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]"
                    : "border-white/[0.18]"
                }`}
              >
                <Icon
                  name="check"
                  size={10}
                  className={active ? "text-bg-primary" : "opacity-0"}
                />
              </span>
            </button>
          );
        })}
      </SettingsCard>

      {/* сохранять прослушанное */}
      <SettingsCard
        icon="download-cloud"
        title="сохранять прослушанное"
        hint="каждый запущенный трек остаётся в постоянном хранилище"
        className={`${section === "cache" ? "order-2" : "hidden"}`}
        right={
          <SettingsToggle
            checked={autoSave}
            onChange={setAutoSave}
            disabled={!enabled}
            label={
              autoSave
                ? "выключить автосохранение"
                : "включить автосохранение"
            }
          />
        }
      >
        <SettingsRow
          icon="infinity"
          title="лимит кэша воспроизведения"
          hint="временные файлы удаляются со временем"
          right={
            <div className="flex items-center gap-2">
              <input
                value={limitDraft}
                disabled={!enabled}
                onChange={(e) =>
                  setLimitDraft(e.target.value.replace(/[^0-9]/g, ""))
                }
                onBlur={applyLimit}
                onKeyDown={(e) => {
                  if (e.key === "Enter") applyLimit();
                }}
                className={cacheLimitInputClass}
                aria-label="лимит кэша в мегабайтах"
              />
              <span className="text-xs text-text-tertiary">мб</span>
            </div>
          }
        />
        <SettingsRow
          icon="clock"
          title="срок хранения кэша"
          hint="временные файлы старше срока удаляются сами, 0 значит без ограничения; офлайн не трогается"
          right={
            <div className="flex items-center gap-2">
              <input
                value={ageDraft}
                disabled={!enabled}
                onChange={(e) => setAgeDraft(e.target.value.replace(/[^0-9]/g, ""))}
                onBlur={applyAge}
                onKeyDown={(e) => {
                  if (e.key === "Enter") applyAge();
                }}
                className={cacheLimitInputClass}
                aria-label="срок хранения кэша в днях"
              />
              <span className="text-xs text-text-tertiary">дн.</span>
            </div>
          }
        />
      </SettingsCard>

      {/* хранилище */}
      <SettingsCard
        icon="package"
        title="хранилище"
        hint="файлы удаляются только вручную"
        className={`${section === "cache" ? "order-3" : "hidden"}`}
      >
        <div className="grid grid-cols-2 gap-2 p-4">
          <SettingsStat
            icon="database"
            label="временный кэш"
            value={formatSize(sizes.temp)}
            hint={`${tempCount} треков`}
          />
          <SettingsStat
            icon="download-cloud"
            label="офлайн"
            value={formatSize(sizes.offline)}
            hint={`${offlineCount} треков`}
            accent={offlineCount > 0}
          />
          <SettingsStat
            icon="image"
            label="обложки"
            value={formatSize(coverBytes)}
            hint="картинки списков и плеера"
          />
        </div>

        <div className="divide-y divide-border-subtle border-t border-border-subtle">
          <SettingsRow
            icon="image"
            title="очистить кэш обложек"
            hint="картинки перекачаются сами"
            onClick={async () => {
              await api.coverCacheClear();
              setCoverBytes(0);
            }}
            right={
              <Icon
                name="trash-2"
                size={15}
                className="opacity-50 transition-opacity duration-200 group-hover:opacity-100"
              />
            }
          />

          <SettingsRow
            icon="database"
            title="очистить временный кэш"
            hint="файлы потока, удаляются сами"
            onClick={() => setClearScope("temp")}
            right={
              <Icon
                name="trash-2"
                size={15}
                className="opacity-50 transition-opacity duration-200 group-hover:opacity-100"
              />
            }
          />

          <SettingsRow
            icon="download-cloud"
            title="очистить офлайн"
            hint="скачанные треки"
            danger
            onClick={() => setClearScope("offline")}
            right={
              <Icon
                name="trash-2"
                size={15}
                className="opacity-50 transition-opacity duration-200 group-hover:opacity-100"
              />
            }
          />

          <SettingsRow
            icon="trash-2"
            title="очистить весь кэш"
            hint="временные и офлайн файлы"
            danger
            onClick={() => setClearScope("all")}
            right={
              <Icon
                name="trash-2"
                size={15}
                className="opacity-50 transition-opacity duration-200 group-hover:opacity-100"
              />
            }
          />
        </div>
      </SettingsCard>

      <ConfirmModal
        isOpen={clearScope !== null}
        title="очистка кэша"
        message={
          clearScope === "offline"
            ? "удалить все сохраненные офлайн-треки?"
            : clearScope === "temp"
              ? "удалить временный кэш воспроизведения?"
              : "удалить весь кэш, включая офлайн-треки?"
        }
        confirmText="удалить"
        onConfirm={confirmClear}
        onCancel={() => setClearScope(null)}
      />
    </div>
  );
}
