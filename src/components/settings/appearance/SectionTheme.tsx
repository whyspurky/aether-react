import { useEffect, useRef, useState } from 'react';
import { Icon } from '@components/ui/Icon';
import { useStore } from '@store/store';
import { themes, DEFAULT_THEME_ID, type ThemeColors } from '@/theme/themes';
import type { AppearanceSettings } from '@store/slices/appearance';
import { parseColor, toCss, toHex } from '@lib/appearance/color';
import { SettingsCard, SettingsToggle } from '../SettingsUi';
import { MockNote, MockSlider } from './AppearanceMock';
import { ColorPicker } from './ColorPicker';

const TOKEN_GROUPS = [
  { id: 'background', label: 'фон', keys: ['primary', 'secondary', 'tertiary', 'card', 'elevated'] },
  { id: 'text', label: 'текст', keys: ['primary', 'secondary', 'tertiary', 'inverse'] },
  { id: 'accent', label: 'акцент', keys: ['primary', 'secondary', 'hover', 'active', 'muted'] },
  { id: 'border', label: 'границы', keys: ['subtle', 'visible'] },
  { id: 'glass', label: 'стекло', keys: ['background', 'border'] },
] as const;

const ACCENT_PRESETS = ['#9CA3AF', '#60A5FA', '#5EEAD4', '#C9A27E', '#F472B6', '#A3E635', '#FB923C'];

const EXPORT_PREFIX = 'aether-theme:1:';

export function SectionTheme() {
  const themeId = useStore((s) => s.themeId);
  // на чистом фоне плашки не берут цвет окна
  const cleanBg = useStore((s) => s.appearance.background.mode === 'none');
  const setThemeId = useStore((s) => s.selectTheme);
  const theme = useStore((s) => s.appearance.theme);
  const updateAppearance = useStore((s) => s.updateAppearance);
  const addCustomTheme = useStore((s) => s.addCustomTheme);
  const updateCustomTheme = useStore((s) => s.updateCustomTheme);
  const deleteCustomTheme = useStore((s) => s.deleteCustomTheme);

  const [token, setToken] = useState('background.primary');
  const [copied, setCopied] = useState(false);
  const [importText, setImportText] = useState('');
  const [importError, setImportError] = useState('');
  const [creating, setCreating] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  const update = (patch: Partial<AppearanceSettings['theme']>) => updateAppearance('theme', patch);

  const customTheme = theme.customThemes.find((item) => item.id === themeId);
  const baseColors: ThemeColors = customTheme
    ? customTheme.colors
    : (themes[themeId] ?? themes[DEFAULT_THEME_ID]).colors;
  const baseName = customTheme?.name ?? (themes[themeId] ?? themes[DEFAULT_THEME_ID]).name;

  const accentIndex = ACCENT_PRESETS.findIndex(
    (color) => theme.accentMode === 'custom' && color.toLowerCase() === theme.accentHex.toLowerCase()
  );

  // цвет темы и то, что реально применено: свой цвет перекрывает тему, обложка перекрывает всё
  const themeAccent = baseColors.accent.primary;

  const allThemes = [
    ...Object.values(themes),
    ...theme.customThemes.map((item) => ({
      id: item.id,
      name: item.name,
      colors: item.colors,
    })),
  ];

  // webview2 не листает горизонтальную полосу обычным колесом,
  // поэтому вертикальное колесо переводим в горизонтальный скролл
  useEffect(() => {
    const node = stripRef.current;
    if (!node) return;

    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      const max = node.scrollWidth - node.clientWidth;
      if (max <= 0) return;
      event.preventDefault();
      node.scrollLeft += event.deltaY;
    };

    const updateArrows = () => {
      const max = node.scrollWidth - node.clientWidth;
      setCanLeft(node.scrollLeft > 2);
      setCanRight(node.scrollLeft < max - 2);
    };

    node.addEventListener('wheel', onWheel, { passive: false });
    node.addEventListener('scroll', updateArrows, { passive: true });
    const observer = new ResizeObserver(updateArrows);
    observer.observe(node);
    updateArrows();

    return () => {
      node.removeEventListener('wheel', onWheel);
      node.removeEventListener('scroll', updateArrows);
      observer.disconnect();
    };
  }, [allThemes.length]);

  const scrollStrip = (direction: -1 | 1) => {
    stripRef.current?.scrollBy({ left: direction * 180, behavior: 'smooth' });
  };

  const [tokenGroup, tokenKey] = token.split('.');
  const tokenValue = (baseColors as unknown as Record<string, Record<string, string>>)[tokenGroup]?.[
    tokenKey
  ];

  const copyTheme = (name: string) => {
    const id = addCustomTheme(name, baseColors);
    setThemeId(id);
    return id;
  };

  const createTheme = () => {
    const name = nameDraft.trim();
    if (!name) return;
    copyTheme(name);
    setNameDraft('');
    setCreating(false);
  };

  const editToken = (group: string, key: string, value: string) => {
    const nextColors = {
      ...baseColors,
      [group]: { ...(baseColors as unknown as Record<string, Record<string, string>>)[group], [key]: value },
    } as ThemeColors;

    if (customTheme) {
      updateCustomTheme(customTheme.id, { colors: nextColors });
      return;
    }
    copyTheme(`${baseName} копия`);
    const created = useStore.getState().appearance.theme.customThemes[0];
    if (created) updateCustomTheme(created.id, { colors: nextColors });
  };

  const pickTokenColor = (value: string) => {
    const parsed = parseColor(value);
    if (!parsed) return;
    const original = tokenValue ? parseColor(tokenValue) : null;
    editToken(tokenGroup, tokenKey, toCss({ ...parsed, a: original?.a ?? 1 }));
  };

  const exportTheme = () => {
    const code = `${EXPORT_PREFIX}${JSON.stringify({ name: baseName, colors: baseColors })}`;
    void navigator.clipboard.writeText(code).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const importTheme = () => {
    setImportError('');
    const raw = importText.trim();
    if (!raw.startsWith(EXPORT_PREFIX)) {
      setImportError('не похоже на строку темы aether');
      return;
    }
    try {
      const parsed = JSON.parse(raw.slice(EXPORT_PREFIX.length)) as {
        name?: string;
        colors?: ThemeColors;
      };
      const colors = parsed.colors;
      if (
        !colors ||
        !colors.background ||
        !colors.text ||
        !colors.accent ||
        !colors.border ||
        !colors.glass
      ) {
        setImportError('в теме не хватает токенов');
        return;
      }
      const id = addCustomTheme(parsed.name ?? 'импорт', colors);
      setThemeId(id);
      setImportText('');
    } catch {
      setImportError('строка повреждена');
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* 3 и 4: темы, свои темы и светлая сторона в шапке капсулы */}
      <SettingsCard
        icon="paintbrush-vertical"
        title="тема"
        hint="палитра интерфейса, свои темы живут рядом со встроенными"
        right={
          <>

            {/* переключатель тьмы и света: слева луна, справа солнце */}
            <div
              role="group"
              aria-label="тёмная или светлая сторона"
              className="relative flex items-center rounded-full border border-border-subtle bg-white/[0.03] p-0.5"
            >
              <span
                aria-hidden
                className="pointer-events-none absolute top-0.5 bottom-0.5 w-6 rounded-full bg-[var(--accent-muted)] transition-transform duration-300 ease-out"
                style={{ transform: `translateX(${theme.light ? '100%' : '0%'})` }}
              />
              {[
                { id: false, icon: 'moon', label: 'тёмная тема' },
                { id: true, icon: 'sun', label: 'светлая тема' },
              ].map((item) => (
                <button
                  key={String(item.id)}
                  type="button"
                  onClick={() => update({ light: item.id })}
                  aria-pressed={theme.light === item.id}
                  aria-label={item.label}
                  className={`relative z-10 flex h-6 w-6 items-center justify-center rounded-full transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                    theme.light === item.id
                      ? 'text-[var(--accent-primary)]'
                      : 'text-text-tertiary hover:text-text-secondary'
                  }`}
                >
                  <Icon name={item.icon} size={12} />
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => {
                setNameDraft(`${baseName} копия`);
                setCreating((value) => !value);
              }}
              aria-label="создать свою тему"
              aria-expanded={creating}
              className={`flex h-8 w-8 items-center justify-center rounded-lg transition-ui duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                creating
                  ? 'bg-[var(--accent-muted)] text-[var(--accent-primary)]'
                  : 'bg-white/[0.04] text-text-tertiary hover:bg-white/[0.08] hover:text-text-secondary'
              }`}
            >
              <Icon name="plus" size={13} />
            </button>

            <button
              type="button"
              disabled={!customTheme}
              onClick={() => {
                if (!customTheme) return;
                deleteCustomTheme(customTheme.id);
                setThemeId(DEFAULT_THEME_ID);
              }}
              aria-label="удалить тему"
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/[0.04] text-text-tertiary transition-ui duration-200 hover:bg-red-500/10 hover:text-red-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-30"
            >
              <Icon name="trash-2" size={13} />
            </button>
          </>
        }
        bodyClassName="p-4"
      >
        {/* минималистичное поле имени при создании темы */}
        {creating && (
          <div className="mb-3 flex items-center gap-2 animate-content-fade-in">
            <input
              type="text"
              value={nameDraft}
              onChange={(event) => setNameDraft(event.target.value)}
              placeholder="название темы"
              aria-label="название своей темы"
              maxLength={24}
              autoFocus
              onKeyDown={(event) => {
                if (event.key === 'Enter') createTheme();
                if (event.key === 'Escape') setCreating(false);
              }}
              className="min-w-0 flex-1 rounded-lg border border-border-subtle bg-white/[0.04] px-3 py-1.5 text-xs text-text-primary outline-none transition-ui duration-200 placeholder:text-text-tertiary hover:border-border-visible focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-muted)]"
            />
            <button
              type="button"
              onClick={createTheme}
              disabled={!nameDraft.trim()}
              className="flex-shrink-0 rounded-lg border border-border-subtle bg-white/[0.04] px-2.5 py-1.5 text-[11px] text-text-primary transition-ui duration-200 hover:border-[var(--accent-primary)] hover:bg-[var(--accent-muted)] hover:text-[var(--accent-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              создать
            </button>
          </div>
        )}

        {/* темы листаются по горизонтали: карточка не растёт вниз от количества тем */}
        <div className="relative">
          <div
            ref={stripRef}
            className="flex gap-3 overflow-x-auto scrollbar-hidden pb-1"
          >
          {allThemes.map((item) => {
            // свой акцент или акцент из обложки перекрывают цвет темы, поэтому тема не подсвечивается
            const active = themeId === item.id && theme.accentMode === 'theme';
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setThemeId(item.id)}
                aria-pressed={active}
                aria-label={`тема ${item.name}`}
                className="group flex w-16 flex-shrink-0 snap-start flex-col items-center gap-2 rounded-2xl p-1 transition-ui duration-200 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
              >
                {/* превью вместо кружка: фон, боковая панель, строка текста и акцент */}
                <div
                  className={`relative h-11 w-16 overflow-hidden rounded-lg transition-ui duration-200 ${
                    active
                      ? 'ring-2 ring-[var(--accent-primary)] ring-offset-2 ring-offset-bg-primary scale-105'
                      : 'ring-1 ring-white/[0.06] group-hover:ring-white/[0.12] group-hover:scale-105'
                  }`}
                  style={{ backgroundColor: item.colors.background.primary }}
                >
                  <div
                    className="absolute inset-y-0 left-0 w-2.5"
                    style={{ backgroundColor: item.colors.background.secondary }}
                  />
                  <div className="absolute inset-0 flex flex-col justify-center gap-1 pl-4">
                    <span
                      className="h-1.5 w-6 rounded-full"
                      style={{ backgroundColor: item.colors.text.secondary }}
                    />
                    <span
                      className="h-1.5 w-4 rounded-full"
                      style={{ backgroundColor: item.colors.accent.primary }}
                    />
                  </div>
                </div>
                <span
                  className={`max-w-full truncate text-[10px] capitalize transition-colors duration-200 ${
                    active
                      ? 'font-medium text-[var(--accent-primary)]'
                      : 'text-text-tertiary group-hover:text-text-secondary'
                  }`}
                >
                  {item.name}
                </span>
              </button>
            );
          })}
          </div>

          {/* стрелки нужны там, где колесо и тачпад не листают */}
          {canLeft && (
            <button
              type="button"
              onClick={() => scrollStrip(-1)}
              aria-label="темы назад"
              className={`absolute left-0 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full border border-border-subtle text-text-secondary shadow-md transition-ui duration-200 hover:text-[var(--accent-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                cleanBg ? 'bg-bg-elevated' : 'bg-bg-primary/90'
              }`}
            >
              <Icon name="chevron-left" size={13} />
            </button>
          )}
          {canRight && (
            <button
              type="button"
              onClick={() => scrollStrip(1)}
              aria-label="темы вперёд"
              className={`absolute right-0 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full border border-border-subtle text-text-secondary shadow-md transition-ui duration-200 hover:text-[var(--accent-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                cleanBg ? 'bg-bg-elevated' : 'bg-bg-primary/90'
              }`}
            >
              <Icon name="chevron-right" size={13} />
            </button>
          )}
        </div>
      </SettingsCard>

      {/* 1 и 5: акцент */}
      <SettingsCard
        icon="palette"
        title="акцент"
        hint="один цвет задаёт все акцентные состояния"
        right={
          <>
            {/* акцент из обложки: один тумблер с нотой, текст переехал в подсказку */}
            <div className="flex items-center gap-1.5">
              <Icon
                name="music"
                size={13}
                className={theme.accentMode === 'cover' ? 'text-[var(--accent-primary)]' : 'text-text-tertiary'}
              />
              <SettingsToggle
                checked={theme.accentMode === 'cover'}
                onChange={(next) => update({ accentMode: next ? 'cover' : 'theme' })}
                label="брать акцент из обложки"
              />
            </div>
            {/* пикер показывает то, что применено сейчас: свой цвет или цвет темы */}
            <ColorPicker
              value={theme.accentMode === 'custom' ? theme.accentHex : themeAccent}
              onChange={(hex) => update({ accentMode: 'custom', accentHex: hex })}
              label="свой цвет акцента"
            />
          </>
        }
        bodyClassName="space-y-4 px-5 py-4"
      >
        {/* пресеты одной капсулой: рамка стоит только на выбранном цвете */}
        <div className="relative flex h-9 overflow-hidden rounded-full border border-border-subtle">
          {ACCENT_PRESETS.map((color, index) => (
            <button
              key={color}
              type="button"
              onClick={() => update({ accentMode: 'custom', accentHex: color })}
              aria-label={`акцент ${color}`}
              aria-pressed={accentIndex === index}
              className={`relative flex-1 transition-ui duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white ${
                index === 0
                  ? 'rounded-l-full'
                  : index === ACCENT_PRESETS.length - 1
                    ? 'rounded-r-full'
                    : ''
              }`}
              style={{ backgroundColor: color }}
            >
              {index > 0 && (
                <span aria-hidden className="absolute inset-y-0 left-0 w-px bg-black/25" />
              )}
            </button>
          ))}
          {accentIndex >= 0 && (
            <span
              aria-hidden
              className={`pointer-events-none absolute inset-0 border-4 border-white transition-transform duration-200 ease-out ${
                accentIndex === 0
                  ? 'rounded-l-full'
                  : accentIndex === ACCENT_PRESETS.length - 1
                    ? 'rounded-r-full'
                    : 'rounded-none'
              }`}
              style={{
                width: `${100 / ACCENT_PRESETS.length}%`,
                transform: `translateX(${accentIndex * 100}%)`,
                // чтобы рамка не вылезала за пределы капсулы
                boxSizing: 'border-box',
              }}
            />
          )}
        </div>
      </SettingsCard>

      {/* 2: редактор токенов */}
      <SettingsCard
        icon="paint-bucket"
        title="редактор темы"
        hint="18 токенов, правка создаёт свою тему"
        bodyClassName="space-y-3 px-5 py-4"
      >
        {TOKEN_GROUPS.map((group) => (
          <div key={group.id} className="flex items-center gap-3">
            <span className="w-14 flex-shrink-0 text-[10px] text-text-tertiary">{group.label}</span>
            <div className="flex flex-wrap gap-1.5">
              {group.keys.map((key) => {
                const id = `${group.id}.${key}`;
                const active = token === id;
                const value =
                  (baseColors as unknown as Record<string, Record<string, string>>)[group.id]?.[
                    key
                  ] ?? '#888888';
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setToken(id)}
                    aria-label={`токен ${group.label} ${key}`}
                    aria-pressed={active}
                    className={`relative h-7 w-7 overflow-hidden rounded-lg border transition-ui duration-200 active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                      active
                        ? 'border-[var(--accent-primary)] ring-2 ring-[var(--accent-muted)]'
                        : 'border-white/10 hover:border-white/25'
                    }`}
                    style={{ backgroundColor: value }}
                  />
                );
              })}
            </div>
          </div>
        ))}

        <div className="flex items-center justify-between gap-3 rounded-xl border border-border-subtle bg-white/[0.02] px-3 py-2">
          <span className="font-mono text-[10px] text-text-tertiary">{token}</span>
          <ColorPicker
            value={toHex(parseColor(tokenValue ?? '#888888') ?? { h: 0, s: 0, l: 50, a: 1 })}
            onChange={pickTokenColor}
            label="цвет токена"
          />
        </div>
        <MockNote>
          правка встроенной темы сразу делает копию, оригинал остаётся нетронутым
        </MockNote>
      </SettingsCard>

      {/* 8: контраст и насыщенность */}
      <SettingsCard
        icon="contrast"
        title="контраст и насыщенность"
        hint="правят вычисленные цвета поверх темы"
        bodyClassName="space-y-4 px-5 py-4"
      >
        <div className="flex gap-1 overflow-hidden rounded-xl border border-border-subtle">
          {(
            [
              { key: 'primary', label: 'основной' },
              { key: 'secondary', label: 'светлый' },
              { key: 'hover', label: 'ховер' },
              { key: 'active', label: 'нажатие' },
              { key: 'muted', label: 'заливка' },
            ] as const
          ).map((item) => (
            <div
              key={item.key}
              className="h-12 flex-1"
              style={{
                background: `var(--accent-${item.key})`,
                filter: `saturate(${theme.accentSaturation}%) contrast(${theme.accentContrast}%)`,
              }}
            />
          ))}
        </div>
        <MockSlider
          label="насыщенность"
          value={theme.accentSaturation}
          min={0}
          max={160}
          unit="%"
          onChange={(value) => update({ accentSaturation: value })}
        />
        <MockSlider
          label="контраст"
          value={theme.accentContrast}
          min={80}
          max={140}
          unit="%"
          onChange={(value) => update({ accentContrast: value })}
        />
      </SettingsCard>

      {/* 7: импорт и экспорт */}
      <SettingsCard
        icon="external-link"
        title="импорт и экспорт"
        hint="тема строкой, чтобы делиться"
        bodyClassName="space-y-3 px-5 py-4"
      >
        <div className="relative overflow-hidden rounded-xl border border-border-subtle bg-black/30 p-3">
          <code className="block max-h-24 overflow-auto break-all font-mono text-[10px] leading-relaxed text-text-tertiary scrollbar-hidden">
            {`${EXPORT_PREFIX}${JSON.stringify({ name: baseName, colors: baseColors })}`}
          </code>
          <button
            type="button"
            onClick={exportTheme}
            aria-label="скопировать тему"
            className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-md bg-white/[0.06] text-text-tertiary transition-ui duration-200 hover:bg-white/[0.12] hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
          >
            <Icon name={copied ? 'check' : 'copy'} size={11} />
          </button>
        </div>

        <div className="flex items-center gap-2">
          <input
            type="text"
            value={importText}
            onChange={(event) => setImportText(event.target.value)}
            placeholder="вставить строку темы"
            aria-label="строка темы"
            className="min-w-0 flex-1 rounded-lg border border-border-subtle bg-white/[0.04] px-3 py-2 text-xs text-text-primary outline-none transition-ui duration-200 placeholder:text-text-tertiary hover:border-border-visible focus:border-[var(--accent-primary)] focus:ring-2 focus:ring-[var(--accent-muted)]"
          />
          <button
            type="button"
            onClick={importTheme}
            disabled={!importText.trim()}
            className="flex-shrink-0 rounded-xl border border-border-subtle bg-white/[0.04] px-3 py-2 text-xs text-text-primary transition-ui duration-200 hover:border-[var(--accent-primary)] hover:bg-[var(--accent-muted)] hover:text-[var(--accent-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            применить
          </button>
        </div>
        {importError && <p className="text-[10px] text-red-400">{importError}</p>}
        <MockNote>импорт проверяет префикс и набор токенов, битую строку не примет</MockNote>
      </SettingsCard>
    </div>
  );
}
