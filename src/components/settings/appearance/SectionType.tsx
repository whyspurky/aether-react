import { useEffect, useState } from 'react';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { Icon } from '@components/ui/Icon';
import { useStore } from '@store/store';
import { APPEARANCE_DEFAULTS, type AppearanceSettings } from '@store/slices/appearance';
import { FONT_GROUPS, resolveFontStack, type FontGroupId } from '@lib/appearance/fonts';
import { SettingsCard, SettingsSegmented } from '../SettingsUi';
import { MockNote, MockSlider } from './AppearanceMock';

type TypeKey = keyof AppearanceSettings['type'];

const TYPE_DEFAULTS = APPEARANCE_DEFAULTS.type;

const SIZE_KEYS: TypeKey[] = ['headingSize', 'baseSize', 'smallSize'];
const TRACKING_KEYS: TypeKey[] = ['tracking', 'weight'];
const LINE_KEYS: TypeKey[] = ['lineHeight'];

function ResetButton({
  label,
  dirty,
  onClick,
}: {
  label: string;
  dirty: boolean;
  onClick: () => void;
}) {
  if (!dirty) return null;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className="animate-settings-fade rounded-lg bg-white/[0.06] px-2.5 py-1 text-[11px] text-text-secondary transition-ui duration-200 hover:bg-white/[0.1] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
    >
      сбросить
    </button>
  );
}

// плитка шрифта: образец набран самим шрифтом, подпись под ним
function FontTile({
  id,
  label,
  active,
  onClick,
}: {
  id: string;
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      aria-label={`шрифт ${label}`}
      className={`flex h-24 w-24 flex-shrink-0 flex-col items-center justify-center gap-2 rounded-xl border transition-ui duration-200 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
        active
          ? 'border-[var(--accent-primary)] bg-white/[0.04]'
          : 'border-border-subtle bg-white/[0.02] hover:border-border-visible hover:bg-white/[0.04]'
      }`}
    >
      <span
        className="text-2xl leading-none text-text-primary"
        style={{ fontFamily: resolveFontStack(id) }}
      >
        Aa
      </span>
      <span
        className={`w-full truncate px-2 text-center text-[11px] ${
          active ? 'text-[var(--accent-primary)]' : 'text-text-secondary'
        }`}
      >
        {label}
      </span>
    </button>
  );
}

export function SectionType() {
  const type = useStore((s) => s.appearance.type);
  const updateAppearance = useStore((s) => s.updateAppearance);
  const [fontError, setFontError] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  // открываем ту группу, в которой стоит текущий шрифт
  const [group, setGroup] = useState<FontGroupId>(
    () => FONT_GROUPS.find((item) => item.fonts.some((font) => font.id === type.fontId))?.id ?? 'system'
  );
  const activeGroup = FONT_GROUPS.find((item) => item.id === group) ?? FONT_GROUPS[0];

  const update = (patch: Partial<AppearanceSettings['type']>) => updateAppearance('type', patch);

  const isDirty = (keys: TypeKey[]) => keys.some((key) => type[key] !== TYPE_DEFAULTS[key]);

  const resetKeys = (keys: TypeKey[]) => {
    const patch: Partial<AppearanceSettings['type']> = {};
    for (const key of keys) Object.assign(patch, { [key]: TYPE_DEFAULTS[key] });
    update(patch);
  };

  // свой шрифт подключаем как @font-face через asset protocol:
  // файл уже лежит в appdata, сеть не нужна
  // свой шрифт подключаем как @font-face через asset protocol: файл уже
  // лежит в appdata, а правило нужно и для превью плитки, не только для выбора
  useEffect(() => {
    if (!type.customFontPath) {
      setCustomUrl('');
      return;
    }
    const url = convertFileSrc(type.customFontPath);
    setCustomUrl(url);
    const id = 'aether-custom-font';
    let node = document.getElementById(id) as HTMLStyleElement | null;
    if (!node) {
      node = document.createElement('style');
      node.id = id;
      document.head.appendChild(node);
    }
    node.textContent = `@font-face { font-family: "AetherCustom"; src: url("${url}"); font-display: swap; }`;
  }, [type.fontId, type.customFontPath]);

  const pickFont = async () => {
    setFontError('');
    try {
      const selected = await open({
        multiple: false,
        filters: [{ name: 'шрифт', extensions: ['ttf', 'otf', 'woff', 'woff2'] }],
      });
      if (typeof selected !== 'string') return;
      const saved = await invoke<string>('save_custom_font', { source: selected });
      update({
        fontId: 'custom',
        customFontPath: saved,
        customFontName: saved.split(/[\\/]/).pop() ?? 'свой шрифт',
      });
    } catch {
      setFontError('не удалось загрузить шрифт');
    }
  };

  const stack =
    type.fontId === 'custom' && customUrl
      ? '"AetherCustom", system-ui, sans-serif'
      : resolveFontStack(type.fontId);

  return (
    <div className="flex flex-col gap-4">
      {/* 17: шрифт */}
      <SettingsCard
        icon="book-type"
        title="шрифт"
        hint="группы семейств и свой файл"
        bodyClassName="p-3"
      >
        <SettingsSegmented
          value={group}
          options={FONT_GROUPS.map((item) => ({ value: item.id, label: item.label }))}
          onChange={setGroup}
          label="группа шрифтов"
          className="w-full"
        />

        {/* строка группы листается вбок, свой шрифт добавляется в её конце */}
        <div
          role="group"
          aria-label={`шрифты: ${activeGroup.label}`}
          className="mt-3 flex gap-2 overflow-x-auto pb-1 scrollbar-hidden"
        >
          {activeGroup.fonts.map((item) => (
            <FontTile
              key={item.id}
              id={item.id}
              label={item.label}
              active={type.fontId === item.id}
              onClick={() => update({ fontId: item.id })}
            />
          ))}

          {type.customFontName && (
            <FontTile
              id="custom"
              label={type.customFontName}
              active={type.fontId === 'custom'}
              onClick={() => update({ fontId: 'custom' })}
            />
          )}

          <button
            type="button"
            onClick={pickFont}
            aria-label="добавить свой шрифт"
            className="flex h-24 w-24 flex-shrink-0 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border-visible text-text-tertiary transition-ui duration-200 hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
          >
            <Icon name="plus" size={16} />
            <span className="text-[11px]">свой</span>
          </button>
        </div>

        {fontError && <p className="mt-2 text-[10px] text-red-400">{fontError}</p>}

        <div className="mt-3 rounded-xl border border-border-subtle bg-white/[0.02] px-4 py-3">
          <p
            className="truncate text-sm text-text-primary"
            style={{
              fontFamily: stack,
              letterSpacing: `${type.tracking}px`,
              fontWeight: type.weight,
            }}
          >
            Съешь ещё этих мягких француских булок, да выпей чаю. 1234567890
          </p>
          <p className="mt-1 truncate text-[11px] text-text-tertiary" style={{ fontFamily: stack }}>
            Повседневная практика показывает, что курс на социально-ориентированный национальный проект в значительной степени обусловливает важность благоприятных перспектив. Мы вынуждены отталкиваться от того, что понимание сути ресурсосберегающих технологий выявляет срочную потребность вывода текущих активов. Ясность нашей позиции очевидна: современная методология разработки предоставляет широкие возможности для поставленных обществом задач.
          </p>
        </div>
      </SettingsCard>

      {/* 18: размеры */}
      <SettingsCard
        icon="a-arrow-up"
        title="размеры шрифта"
        hint="отдельно от масштаба интерфейса"
        right={
          <ResetButton
            label="сбросить размеры шрифта"
            dirty={isDirty(SIZE_KEYS)}
            onClick={() => resetKeys(SIZE_KEYS)}
          />
        }
        bodyClassName="space-y-4 px-5 py-4"
      >
        <div className="space-y-1 rounded-xl border border-border-subtle bg-white/[0.02] px-4 py-3">
          <p className="text-text-primary" style={{ fontSize: type.headingSize, fontWeight: 500 }}>
            заголовок страницы
          </p>
          <p className="text-text-secondary" style={{ fontSize: type.baseSize }}>
            основной текст, названия треков и кнопки
          </p>
          <p className="text-text-tertiary" style={{ fontSize: type.smallSize }}>
            подписи, счётчики и вспомогательный текст
          </p>
        </div>
        <MockSlider
          label="заголовки"
          value={type.headingSize}
          min={13}
          max={24}
          unit="px"
          onChange={(value) => update({ headingSize: value })}
        />
        <MockSlider
          label="базовый"
          value={type.baseSize}
          min={11}
          max={18}
          unit="px"
          onChange={(value) => update({ baseSize: value })}
        />
        <MockSlider
          label="мелкий"
          value={type.smallSize}
          min={9}
          max={14}
          unit="px"
          onChange={(value) => update({ smallSize: value })}
        />

      </SettingsCard>

      {/* 19: трекинг и насыщенность */}
      <SettingsCard
        icon="gap-horizontal"
        title="трекинг и насыщенность"
        hint="плотность букв во всём интерфейсе"
        right={
          <ResetButton
            label="сбросить трекинг и насыщенность"
            dirty={isDirty(TRACKING_KEYS)}
            onClick={() => resetKeys(TRACKING_KEYS)}
          />
        }
        bodyClassName="space-y-4 px-5 py-4"
      >
        <div className="rounded-xl border border-border-subtle bg-white/[0.02] px-4 py-3">
          <p
            className="truncate text-base text-text-primary"
            style={{ letterSpacing: `${type.tracking}px`, fontWeight: type.weight }}
          >
            Ешь больше тех воздушных испанских пирожных и, пожалуйста, испей кофе! 09878654321
          </p>
        </div>
        <MockSlider
          label="межбуквенный интервал"
          value={type.tracking}
          min={-1}
          max={2}
          step={0.1}
          unit="px"
          onChange={(value) => update({ tracking: value })}
        />
        <MockSlider
          label="насыщенность"
          value={type.weight}
          min={300}
          max={700}
          step={100}
          onChange={(value) => update({ weight: value })}
        />
      </SettingsCard>

      {/* 20: межстрочный интервал */}
      <SettingsCard
        icon="gap-vertical"
        title="межстрочный интервал"
        hint="плотность текста отдельно от плотности блоков"
        right={
          <ResetButton
            label="сбросить межстрочный интервал"
            dirty={isDirty(LINE_KEYS)}
            onClick={() => resetKeys(LINE_KEYS)}
          />
        }
        bodyClassName="space-y-4 px-5 py-4"
      >
        <p
          className="rounded-xl border border-border-subtle bg-white/[0.02] px-4 py-3 text-xs text-text-secondary"
          style={{ lineHeight: type.lineHeight }}
        >
          Для современного мира консультация с широким активом не оставляет шанса для стандартных подходов. Не следует, однако, забывать, что семантический разбор внешних противодействий обеспечивает актуальность системы обучения кадров, соответствующей насущным потребностям. Каждый из нас понимает очевидную вещь: перспективное планирование предполагает независимые способы реализации первоочередных требований.
        </p>
        <MockSlider
          label="интервал"
          value={type.lineHeight}
          min={1.2}
          max={2}
          step={0.1}
          onChange={(value) => update({ lineHeight: value })}
        />
      </SettingsCard>

      {/* 21: цифры */}
      <SettingsCard
        icon="clock"
        title="цифры"
        hint="время, счётчики, номера"
        bodyClassName="space-y-4 px-5 py-4"
      >
        <div className="grid grid-cols-2 gap-2">
          {[
            { id: true, label: 'табличные' },
            { id: false, label: 'пропорциональные' },
          ].map((item) => (
            <button
              key={String(item.id)}
              type="button"
              onClick={() => update({ tabular: item.id })}
              aria-pressed={type.tabular === item.id}
              className={`flex flex-col items-center gap-1 rounded-xl border px-3 py-3 transition-ui duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                type.tabular === item.id
                  ? 'border-[var(--accent-primary)] bg-white/[0.04]'
                  : 'border-border-subtle bg-white/[0.02] hover:border-border-visible'
              }`}
            >
              <span
                className="text-lg text-text-primary"
                style={{ fontVariantNumeric: item.id ? 'tabular-nums' : 'normal' }}
              >
                03:42 / 11:11
              </span>
              <span className="text-[10px] text-text-tertiary">{item.label}</span>
            </button>
          ))}
        </div>
        <MockNote>табличные цифры не дёргают строку при смене секунд</MockNote>
      </SettingsCard>

      {/* 22: заголовки */}
      <SettingsCard
        icon="square-text"
        title="стиль заголовков"
        hint="регистр и трекинг заголовков"
        bodyClassName="space-y-4 px-5 py-4"
      >
        <SettingsSegmented
          value={type.headingsCaps ? 'caps' : 'normal'}
          options={[
            { value: 'normal', label: 'обычный' },
            { value: 'caps', label: 'капсом' },
          ]}
          onChange={(value) => update({ headingsCaps: value === 'caps' })}
          label="стиль заголовков"
          className="w-full"
        />
        <div className="rounded-xl border border-border-subtle bg-white/[0.02] px-4 py-3">
          <p
            className="truncate text-text-primary"
            style={{
              textTransform: type.headingsCaps ? 'uppercase' : 'none',
              letterSpacing: type.headingsCaps ? '0.08em' : '0',
              fontSize: type.headingsCaps ? 11 : 14,
            }}
          >
            новые релизы
          </p>
        </div>
      </SettingsCard>
    </div>
  );
}
