import { useStore } from '@store/store';
import type { RootState } from '@store/slices/root';
import type { AppearanceSettings } from '@store/slices/appearance';
import type { CustomProxyType } from '@store/types';
import type { SettingsControl, SettingsEntry } from './settingsSearch';

// реестр настроек для поиска: каждая запись знает свой раздел и живой контрол
// контролы пишут в стор теми же сеттерами, что и обычные карточки настроек

const apSet = <K extends keyof AppearanceSettings>(
  section: K,
  patch: Partial<AppearanceSettings[K]>,
) => useStore.getState().updateAppearance(section, patch);

const asRecord = (value: unknown) => value as unknown as Record<string, unknown>;

function apSlider<K extends keyof AppearanceSettings>(
  section: K,
  key: keyof AppearanceSettings[K] & string,
  title: string,
  hint: string,
  icon: string,
  keywords: string[],
  range: { min: number; max: number; step: number; unit?: string; scale?: number },
): SettingsEntry {
  const scale = range.scale ?? 1;
  return {
    id: `appearance.${section}.${key}`,
    tab: 'appearance',
    section: section as SettingsEntry['section'],
    title,
    hint,
    icon,
    keywords,
    control: {
      kind: 'slider',
      get: (s) => Number(asRecord(s.appearance[section])[key]) * scale,
      set: (v) => apSet(section, { [key]: v / scale } as Partial<AppearanceSettings[K]>),
      min: range.min,
      max: range.max,
      step: range.step,
      unit: range.unit,
    },
  };
}

function apToggle<K extends keyof AppearanceSettings>(
  section: K,
  key: keyof AppearanceSettings[K] & string,
  title: string,
  hint: string,
  icon: string,
  keywords: string[],
): SettingsEntry {
  return {
    id: `appearance.${section}.${key}`,
    tab: 'appearance',
    section: section as SettingsEntry['section'],
    title,
    hint,
    icon,
    keywords,
    control: {
      kind: 'toggle',
      get: (s) => Boolean(asRecord(s.appearance[section])[key]),
      set: (v) => apSet(section, { [key]: v } as Partial<AppearanceSettings[K]>),
    },
  };
}

function apSegmented<K extends keyof AppearanceSettings>(
  section: K,
  key: keyof AppearanceSettings[K] & string,
  title: string,
  hint: string,
  icon: string,
  keywords: string[],
  options: { value: string; label: string }[],
  convert?: {
    toStore?: (value: string) => unknown;
    fromStore?: (value: unknown) => string;
    // раздел настроек, куда ведёт поиск: поле может лежать в layout, а жить в мини плеере
    nav?: SettingsEntry['section'];
  },
): SettingsEntry {
  const fromStore = convert?.fromStore ?? ((value: unknown) => String(value));
  const toStore = convert?.toStore ?? ((value: string) => value);
  return {
    id: `appearance.${section}.${key}`,
    tab: 'appearance',
    section: convert?.nav ?? (section as SettingsEntry['section']),
    title,
    hint,
    icon,
    keywords,
    control: {
      kind: 'segmented',
      get: (s) => fromStore(asRecord(s.appearance[section])[key]),
      set: (v) => apSet(section, { [key]: toStore(v) } as Partial<AppearanceSettings[K]>),
      options,
    },
  };
}

const action = (
  id: string,
  tab: SettingsEntry['tab'],
  section: SettingsEntry['section'],
  title: string,
  hint: string,
  icon: string,
  keywords: string[],
): SettingsEntry => ({ id, tab, section, title, hint, icon, keywords, control: { kind: 'action' } });

const toggle = (
  get: (s: RootState) => boolean,
  set: (v: boolean) => void,
): SettingsControl => ({ kind: 'toggle', get, set });

const slider = (
  get: (s: RootState) => number,
  set: (v: number) => void,
  min: number,
  max: number,
  step: number,
  unit?: string,
): SettingsControl => ({ kind: 'slider', get, set, min, max, step, unit });

const segmented = (
  get: (s: RootState) => string,
  set: (v: string) => void,
  options: { value: string; label: string }[],
): SettingsControl => ({ kind: 'segmented', get, set, options });

// пункты навигации: в сторе хранится список скрытых страниц
function hiddenPageToggle(page: string, title: string, icon: string): SettingsEntry {
  return {
    id: `appearance.layout.hiddenPages.${page}`,
    tab: 'appearance',
    section: 'layout',
    title: `пункт меню: ${title}`,
    hint: 'какие разделы видны в навигации',
    icon,
    keywords: [title, 'пункт', 'меню', 'навигация', 'pages'],
    control: toggle(
      (s) => !s.appearance.layout.hiddenPages.includes(page),
      (v) => {
        const s = useStore.getState();
        const hiddenPages = v
          ? s.appearance.layout.hiddenPages.filter((id) => id !== page)
          : [...s.appearance.layout.hiddenPages, page];
        apSet('layout', { hiddenPages });
      },
    ),
  };
}

const appearanceEntries: SettingsEntry[] = [
  // тема
  action('appearance.theme.pick', 'appearance', 'theme', 'тема', 'палитра интерфейса и свои темы', 'paintbrush', ['тема', 'темы', 'палитра', 'theme', 'palette']),
  apSegmented('theme', 'light', 'тёмная или светлая сторона', 'основной режим темы', 'moon', ['светлая', 'тёмная', 'тема', 'light', 'dark'], [
    { value: 'dark', label: 'тёмная' },
    { value: 'light', label: 'светлая' },
  ], { fromStore: (v) => (v ? 'light' : 'dark'), toStore: (v) => v === 'light' }),
  {
    id: 'appearance.theme.accentMode',
    tab: 'appearance',
    section: 'theme',
    title: 'брать акцент из обложки',
    hint: 'цвет акцента подстраивается под текущий трек',
    icon: 'music',
    keywords: ['акцент', 'обложка', 'cover', 'accent'],
    control: toggle(
      (s) => s.appearance.theme.accentMode === 'cover',
      (v) => apSet('theme', { accentMode: v ? 'cover' : 'theme' }),
    ),
  },
  apSlider('theme', 'accentSaturation', 'насыщенность акцента', 'насколько яркий акцентный цвет', 'contrast', ['насыщенность', 'акцент', 'saturation'], { min: 0, max: 160, step: 1, unit: '%' }),
  apSlider('theme', 'accentContrast', 'контраст акцента', 'разница между акцентом и фоном', 'contrast', ['контраст', 'акцент', 'contrast'], { min: 80, max: 140, step: 1, unit: '%' }),
  action('appearance.theme.accentHex', 'appearance', 'theme', 'свой цвет акцента', 'палитра готовых цветов и пикер', 'palette', ['цвет', 'акцент', 'color', 'accent']),
  action('appearance.theme.editor', 'appearance', 'theme', 'редактор темы', '18 токенов, правка создаёт свою тему', 'paint-bucket', ['токены', 'редактор', 'цвет', 'tokens', 'editor']),
  action('appearance.theme.share', 'appearance', 'theme', 'импорт и экспорт темы', 'тема строкой, чтобы делиться', 'copy', ['экспорт', 'импорт', 'тема', 'export', 'import']),
  action('appearance.theme.custom', 'appearance', 'theme', 'свои темы', 'создать, переименовать, удалить', 'plus', ['своя тема', 'создать', 'custom', 'new']),

  // фон
  apSegmented('background', 'mode', 'фон', 'задняя композиция приложения', 'image', ['фон', 'background', 'обложка', 'картинка'], [
    { value: 'cover', label: 'обложка' },
    { value: 'image', label: 'картинка' },
    { value: 'none', label: 'без фона' },
  ]),
  {
    id: 'appearance.background.opacity',
    tab: 'appearance',
    section: 'background',
    title: 'видимость обложки',
    hint: 'насколько обложка проявляется под интерфейсом',
    icon: 'image',
    keywords: ['видимость', 'прозрачность', 'opacity', 'обложка'],
    control: slider(
      (s) => s.coverBackground.opacity * 100,
      (v) => useStore.getState().setCoverOpacity(v / 100),
      0,
      50,
      1,
      '%',
    ),
  },
  apSlider('background', 'blur', 'сила размытия фона', 'размытие фоновой картинки', 'image', ['размытие', 'blur', 'фон'], { min: 0, max: 120, step: 1, unit: 'px' }),
  apSegmented('background', 'blurType', 'тип размытия', 'мягкое, стекло или туман', 'image', ['размытие', 'тип', 'blur', 'стекло', 'туман'], [
    { value: 'soft', label: 'мягкое' },
    { value: 'glass', label: 'стекло' },
    { value: 'fog', label: 'туман' },
  ]),
  apSlider('background', 'dim', 'затемнение фона', 'насколько фон приглушён', 'image', ['затемнение', 'dim', 'тень'], { min: 0, max: 90, step: 1, unit: '%' }),
  apSlider('background', 'vignette', 'виньетка', 'затемнение по краям', 'image', ['виньетка', 'vignette', 'края'], { min: 0, max: 100, step: 1, unit: '%' }),
  apSegmented('background', 'crop', 'кадрирование картинки', 'как вписывать картинку фона', 'image', ['положение', 'кадрирование', 'crop', 'картинка'], [
    { value: 'fill', label: 'заполнить' },
    { value: 'fit', label: 'вписать' },
    { value: 'center', label: 'по центру' },
  ]),
  action('appearance.background.image', 'appearance', 'background', 'выбрать картинку фона', 'файл или ссылка', 'folder', ['картинка', 'файл', 'загрузить', 'image', 'upload']),
  apSlider('background', 'elementBlur', 'размытие элементов', 'сайдбар, заголовок, рабочая область и плеер', 'opacity', ['размытие', 'элементы', 'blur', 'сайдбар', 'плеер'], { min: 0, max: 48, step: 1, unit: 'px' }),

  // текст
  action('appearance.type.fontId', 'appearance', 'type', 'шрифт', 'семейства и свой файл', 'book-type', ['шрифт', 'семейство', 'font', 'типографика']),
  apSlider('type', 'baseSize', 'базовый размер текста', 'основной текст интерфейса', 'a-arrow-up', ['базовый', 'текст', 'размер', 'base', 'size'], { min: 11, max: 18, step: 1, unit: 'px' }),
  apSlider('type', 'smallSize', 'мелкий размер текста', 'подписи и сноски', 'a-arrow-up', ['мелкий', 'подписи', 'размер', 'small', 'size'], { min: 9, max: 14, step: 1, unit: 'px' }),
  apSlider('type', 'headingSize', 'размер заголовков', 'заголовки разделов и страниц', 'a-arrow-up', ['заголовки', 'размер', 'heading', 'size'], { min: 13, max: 24, step: 1, unit: 'px' }),
  apSlider('type', 'tracking', 'межбуквенный интервал', 'трекинг текста', 'gap-horizontal', ['трекинг', 'интервал', 'tracking', 'буквы'], { min: -1, max: 2, step: 0.1, unit: 'px' }),
  apSlider('type', 'weight', 'насыщенность шрифта', 'толщина начертания', 'gap-horizontal', ['насыщенность', 'вес', 'weight', 'жирность'], { min: 300, max: 700, step: 100 }),
  apSlider('type', 'lineHeight', 'межстрочный интервал', 'высота строки текста', 'gap-vertical', ['межстрочный', 'интервал', 'line', 'height'], { min: 1.2, max: 2, step: 0.1 }),
  apSegmented('type', 'tabular', 'цифры', 'время, счётчики, номера', 'clock', ['цифры', 'tabular', 'числа', 'счётчики'], [
    { value: 'tabular', label: 'табличные' },
    { value: 'proportional', label: 'пропорциональные' },
  ], { fromStore: (v) => (v ? 'tabular' : 'proportional'), toStore: (v) => v === 'tabular' }),
  apSegmented('type', 'headingsCaps', 'стиль заголовков', 'регистр заголовков', 'square-text', ['заголовки', 'капс', 'caps', 'стиль'], [
    { value: 'normal', label: 'обычный' },
    { value: 'caps', label: 'капсом' },
  ], { fromStore: (v) => (v ? 'caps' : 'normal'), toStore: (v) => v === 'caps' }),

  // форма
  apSegmented('shape', 'radius', 'радиус углов', 'один ползунок на все скругления', 'square-round-corner', ['радиус', 'скругление', 'radius', 'углы'], [
    { value: '4', label: '4' },
    { value: '8', label: '8' },
    { value: '12', label: '12' },
    { value: '16', label: '16' },
    { value: '20', label: '20' },
    { value: '24', label: '24' },
  ], { fromStore: (v) => String(v), toStore: (v) => Number(v) }),
  apSegmented('shape', 'density', 'плотность', 'сколько воздуха в блоках и списках', 'gap-vertical', ['плотность', 'density', 'компактно', 'просторно'], [
    { value: 'compact', label: 'компактно' },
    { value: 'normal', label: 'обычно' },
    { value: 'wide', label: 'просторно' },
  ]),
  apSlider('shape', 'borderAlpha', 'видимость границ', 'обводки и разделители', 'minus', ['границы', 'обводки', 'border', 'видимость'], { min: 0, max: 24, step: 1, unit: '%', scale: 100 }),
  apSlider('shape', 'iconScale', 'размер иконок', 'масштаб всех иконок', 'settings-2', ['иконки', 'размер', 'icon', 'size'], { min: 90, max: 125, step: 1, unit: '%', scale: 100 }),
  apSlider('shape', 'iconStroke', 'толщина иконок', 'обводка иконок', 'settings-2', ['иконки', 'толщина', 'stroke', 'обводка'], { min: 1, max: 3, step: 0.25 }),
  apSegmented('shape', 'separator', 'разделители в списках', 'как отделяются строки', 'list', ['разделители', 'списки', 'separator', 'зебра'], [
    { value: 'lines', label: 'линии' },
    { value: 'zebra', label: 'зебра' },
    { value: 'none', label: 'ничего' },
  ]),

  // лейаут
  apSegmented('layout', 'nav', 'положение навигации', 'где стоит панель разделов', 'ratio', ['навигация', 'положение', 'nav', 'панель'], [
    { value: 'left', label: 'слева' },
    { value: 'top', label: 'сверху' },
  ]),
  apSegmented('layout', 'sidebarMode', 'сайдбар', 'обычный или выдвигающийся', 'panel-left', ['сайдбар', 'выдвигающийся', 'автоскрытие', 'sidebar'], [
    { value: 'normal', label: 'обычный' },
    { value: 'push', label: 'выдвигающийся' },
  ], { fromStore: (v) => String(v), toStore: (v) => v, nav: 'layout' }),
apToggle('layout', 'sidebarPlaylists', 'плейлисты в сайдбаре', 'обложки верхних плейлистов прямо в рельсе', 'list', ['плейлисты', 'сайдбар', 'рельс', 'обложки', 'playlists', 'sidebar']),
  apToggle('layout', 'controlsAutoHide', 'кнопки по наведению', 'скрытый заголовок проявляется у угла, полоса выезжает от верхней кромки', 'app-window', ['кнопки окна', 'управление окном', 'скрыть', 'наведение', 'controls']),
  apToggle('layout', 'trayOnClose', 'сворачивать в трей', 'крестик прячет окно в трей, музыка продолжает играть', 'app-window', ['трей', 'свернуть', 'закрытие', 'tray']),
  apToggle('layout', 'miniOnMinimize', 'мини-плеер при сворачивании', 'компактная панель поверх окон, пока окно свернуто', 'picture-in-picture-2', ['мини', 'плеер', 'свернуть', 'overlay', 'mini']),
  apSegmented('layout', 'titleBar', 'заголовок окна', 'скрытый угол или отдельная полоса сверху', 'app-window', ['заголовок', 'тайтлбар', 'titlebar', 'полоса', 'кнопки окна'], [
    { value: 'hidden', label: 'скрытый' },
    { value: 'normal', label: 'полосой' },
  ]),
  action('appearance.layout.playerButtons', 'appearance', 'mini', 'кнопки плеера', 'набор кнопок в полосе плеера', 'move-right', ['кнопки', 'плеер', 'buttons', 'набор']),

  // мини плеер
  apSegmented('mini', 'progress', 'положение прогресса', 'снизу полосы или вынесенный под кнопками', 'square-equal', ['прогресс', 'перемотка', 'progress', 'вынесенный'], [
    { value: 'bottom', label: 'снизу полосы' },
    { value: 'inline', label: 'вынесенный' },
  ]),
  apToggle('mini', 'progressTimes', 'время по краям прогресса', 'подписи слева и справа у вынесенной полосы', 'square-equal', ['время', 'прогресс', 'таймкод', 'time']),

  // плеер и списки
  apSegmented('player', 'visualizer', 'визуализатор в обложке', 'стиль отрисовки звука', 'audio-lines', ['визуализатор', 'бары', 'волна', 'visualizer'], [
    { value: 'bars', label: 'бары' },
    { value: 'wave', label: 'волна' },
    { value: 'ring', label: 'кольцо' },
  ]),
  apSlider('player', 'visualizerSensitivity', 'чувствительность визуализатора', 'насколько сильно реагирует на звук', 'audio-lines', ['чувствительность', 'визуализатор', 'sensitivity'], { min: 0, max: 100, step: 1, unit: '%' }),
  apSegmented('player', 'trackAnim', 'смена трека', 'анимация перехода в плеере', 'repeat', ['смена трека', 'анимация', 'track', 'anim'], [
    { value: 'slide', label: 'слайд' },
    { value: 'fade', label: 'фейд' },
    { value: 'none', label: 'без' },
  ]),
  apSlider('player', 'trackAnimSpeed', 'скорость смены трека', 'длительность анимации', 'repeat', ['скорость', 'анимация', 'speed', 'переход'], { min: 100, max: 600, step: 50, unit: 'мс' }),
  apSegmented('player', 'coverShape', 'форма обложек', 'во всех списках и карточках', 'square', ['обложка', 'форма', 'cover', 'shape'], [
    { value: 'square', label: 'квадрат' },
    { value: 'rounded', label: 'скругление' },
    { value: 'circle', label: 'круг' },
    { value: 'frame', label: 'рамка' },
  ]),
  action('appearance.player.rowFields', 'appearance', 'player', 'строки треков', 'что видно в строке трека', 'library', ['строки', 'треки', 'rowFields', 'список']),
  apSlider('player', 'rowHeight', 'высота строки трека', 'высота строк в списках', 'library', ['высота', 'строка', 'row', 'height'], { min: 40, max: 80, step: 1, unit: 'px' }),
  apSegmented('player', 'scrollbar', 'скроллбары', 'когда показывать полосы прокрутки', 'sliders-horizontal', ['скроллбар', 'scrollbar', 'полоса', 'прокрутка'], [
    { value: 'auto', label: 'авто' },
    { value: 'always', label: 'всегда' },
    { value: 'hidden', label: 'скрыты' },
  ]),
  apSlider('player', 'scrollbarWidth', 'ширина скроллбара', 'толщина полосы прокрутки', 'sliders-horizontal', ['ширина', 'скроллбар', 'width', 'scrollbar'], { min: 3, max: 14, step: 1, unit: 'px' }),

  // движение и окно
  apSegmented('motion', 'speed', 'скорость анимаций', 'множитель ко всем переходам', 'arrow-big-up-dash', ['скорость', 'анимации', 'speed', 'множитель'], [
    { value: '0.5', label: 'x0.5' },
    { value: '1', label: 'x1' },
    { value: '1.5', label: 'x1.5' },
    { value: '2', label: 'x2' },
    { value: '0', label: 'выкл' },
  ], { fromStore: (v) => String(v), toStore: (v) => Number(v) }),
  apSegmented('motion', 'pageTransition', 'переходы страниц', 'стиль анимации между страницами', 'arrow-left-right', ['переходы', 'страницы', 'transition', 'анимация'], [
    { value: 'fade', label: 'фейд' },
    { value: 'slide', label: 'слайд' },
    { value: 'none', label: 'без' },
  ]),
  {
    id: 'appearance.motion.micro.press',
    tab: 'appearance',
    section: 'motion',
    title: 'микроанимация нажатия',
    hint: 'кнопки слегка сжимаются при клике',
    icon: 'circle-bounce',
    keywords: ['нажатие', 'микроанимации', 'press', 'клик'],
    control: toggle(
      (s) => s.appearance.motion.micro.press,
      (v) => apSet('motion', { micro: { ...useStore.getState().appearance.motion.micro, press: v } }),
    ),
  },
  {
    id: 'appearance.motion.micro.hover',
    tab: 'appearance',
    section: 'motion',
    title: 'микроанимация наведения',
    hint: 'реакция элементов на курсор',
    icon: 'circle-bounce',
    keywords: ['ховер', 'наведение', 'hover', 'микроанимации'],
    control: toggle(
      (s) => s.appearance.motion.micro.hover,
      (v) => apSet('motion', { micro: { ...useStore.getState().appearance.motion.micro, hover: v } }),
    ),
  },
  {
    id: 'appearance.motion.micro.glow',
    tab: 'appearance',
    section: 'motion',
    title: 'свечение акцента',
    hint: 'мягкое свечение вокруг активных элементов',
    icon: 'circle-bounce',
    keywords: ['свечение', 'glow', 'акцент', 'микроанимации'],
    control: toggle(
      (s) => s.appearance.motion.micro.glow,
      (v) => apSet('motion', { micro: { ...useStore.getState().appearance.motion.micro, glow: v } }),
    ),
  },
  apToggle('motion', 'onTop', 'поверх всех окон', 'плеер не прячется за другими окнами', 'picture-in-picture-2', ['поверх', 'окна', 'ontop', 'always']),
  apToggle('motion', 'rememberSize', 'запоминать размер окна', 'окно открывается того же размера', 'app-window', ['запоминать', 'размер', 'size', 'окно']),
  apToggle('motion', 'rememberPosition', 'запоминать позицию окна', 'при выключении окно открывается по центру', 'app-window', ['запоминать', 'позиция', 'position', 'окно']),

  // меню и пункты
  ...([
    ['home', 'главная', 'home'],
    ['search', 'поиск', 'search'],
    ['library', 'библиотека', 'library'],
    ['player', 'плеер', 'play'],
  ] as const).map(([page, title, icon]) => hiddenPageToggle(page, title, icon)),
];

const generalEntries: SettingsEntry[] = [
  // аккаунт
  action('account.login', 'account', undefined, 'войти в аккаунт', 'подключите аккаунт, чтобы видеть лайки и подписки', 'circle-user-round', ['вход', 'логин', 'авторизация', 'soundcloud', 'login']),
  action('account.import', 'account', undefined, 'импорт из soundcloud', 'переносит лайки и плейлисты в приложение', 'cloud-download', ['импорт', 'лайки', 'плейлисты', 'import']),
  action('account.clientId', 'account', undefined, 'client id', 'ключ для запросов к саундклауду', 'scan-eye', ['client id', 'ключ', 'api', 'soundcloud']),

  // данные
  action('data.history', 'data', undefined, 'очистить историю', 'удаляет историю прослушиваний', 'history', ['история', 'очистить', 'history', 'прослушивания']),
  action('data.likes', 'data', undefined, 'очистить избранное', 'удаляет лайки из библиотеки', 'heart', ['избранное', 'лайки', 'favorites', 'очистить']),
  action('data.clear', 'data', undefined, 'полная очистка кеша', 'история, избранное, плейлисты', 'trash-2', ['кеш', 'очистка', 'cache', 'сброс', 'данные']),
  action('data.storage', 'data', undefined, 'хранилище данных', 'где лежат настройки и кэш', 'package', ['хранилище', 'папка', 'storage', 'folder']),

  // звук
  action('audio.output', 'audio', 'playback', 'устройство вывода', 'активный девайс для воспроизведения', 'earbuds', ['устройство', 'вывод', 'динамики', 'output', 'device']),
  {
    id: 'audio.normalization',
    tab: 'audio',
    section: 'playback',
    title: 'нормализация громкости',
    hint: 'выравнивает громкость между треками',
    icon: 'square-equal',
    keywords: ['нормализация', 'громкость', 'normalization', 'loudness', 'lufs'],
    control: toggle(
      (s) => s.audio.normalization,
      (v) => useStore.getState().setNormalization(v),
    ),
  },
  {
    id: 'audio.normalizationTarget',
    tab: 'audio',
    section: 'playback',
    title: 'целевая громкость',
    hint: '-14 как в стриминге, -16 тише, -9 громче',
    icon: 'square-equal',
    keywords: ['громкость', 'lufs', 'цель', 'target', 'нормализация'],
    control: slider(
      (s) => s.audio.normalizationTargetLufs,
      (v) => useStore.getState().setNormalizationTargetLufs(v),
      -18,
      -9,
      1,
      'LUFS',
    ),
  },
  {
    id: 'audio.normalizationMode',
    tab: 'audio',
    section: 'playback',
    title: 'тип замера громкости',
    hint: 'точный или быстрый',
    icon: 'square-equal',
    keywords: ['замер', 'точность', 'mode', 'normalization', 'быстрый'],
    control: segmented(
      (s) => s.audio.normalizationMode,
      (v) => useStore.getState().setNormalizationMode(v as 'accurate' | 'fast'),
      [
        { value: 'accurate', label: 'точный' },
        { value: 'fast', label: 'быстрый' },
      ],
    ),
  },
  {
    id: 'audio.autoplaySimilar',
    tab: 'audio',
    section: 'playback',
    title: 'похожие треки после очереди',
    hint: 'альбом и плейлист продолжатся похожими',
    icon: 'audio-waveform',
    keywords: ['похожие', 'автодополнение', 'autoplay', 'similar', 'очередь'],
    control: toggle(
      (s) => s.player.autoplaySimilar,
      (v) => useStore.getState().setAutoplaySimilar(v),
    ),
  },
  {
    id: 'audio.transition',
    tab: 'audio',
    section: 'playback',
    title: 'переход между треками',
    hint: 'выкл, бесшовно или кроссфейд',
    icon: 'repeat',
    keywords: ['переход', 'кроссфейд', 'бесшовно', 'transition', 'gapless'],
    control: segmented(
      (s) => s.audio.transition,
      (v) => useStore.getState().setTransition(v as 'off' | 'gapless' | 'crossfade'),
      [
        { value: 'off', label: 'выкл' },
        { value: 'gapless', label: 'бесшовно' },
        { value: 'crossfade', label: 'кроссфейд' },
      ],
    ),
  },
  {
    id: 'audio.altUploads',
    tab: 'audio',
    section: 'playback',
    title: 'копия вместо недоступного трека',
    hint: 'если трек не отдается, играет другая загрузка того же трека',
    icon: 'copy',
    keywords: ['копия', 'недоступен', 'альтернатива', 'alt', 'copy', 'другая загрузка'],
    control: toggle(
      (s) => s.offline.playAltUploads,
      (v) => useStore.getState().setPlayAltUploads(v),
    ),
  },
  {
    id: 'audio.altUploadsCross',
    tab: 'audio',
    section: 'playback',
    title: 'копия с другой платформы',
    hint: 'искать ту же песню на youtube music, если копии нет на soundcloud',
    icon: 'globe',
    keywords: ['youtube', 'ютуб', 'другая платформа', 'копия', 'cross', 'источник'],
    control: toggle(
      (s) => s.offline.altUploadsCrossSource,
      (v) => useStore.getState().setAltUploadsCrossSource(v),
    ),
  },
  {
    id: 'audio.crossfadeSecs',
    tab: 'audio',
    section: 'playback',
    title: 'длина кроссфейда',
    hint: 'сколько секунд треки накладываются',
    icon: 'repeat',
    keywords: ['кроссфейд', 'crossfade', 'переход', 'секунды'],
    control: slider(
      (s) => s.audio.crossfadeSecs,
      (v) => useStore.getState().setCrossfadeSecs(v),
      1,
      12,
      0.5,
      'с',
    ),
  },
  {
    id: 'audio.gaplessStrength',
    tab: 'audio',
    section: 'playback',
    title: 'сила бесшовности',
    hint: 'сильнее значит смелее режется тишина по краям',
    icon: 'repeat',
    keywords: ['бесшовно', 'gapless', 'тишина', 'обрезка', 'сила'],
    control: slider(
      (s) => s.audio.gaplessStrength,
      (v) => useStore.getState().setGaplessStrength(v),
      1,
      5,
      1,
    ),
  },
  {
    id: 'audio.quality',
    tab: 'audio',
    section: 'playback',
    title: 'качество звука',
    hint: 'применяется и к потоку, и к загрузке в кэш',
    icon: 'audio-waveform',
    keywords: ['качество', 'битрейт', 'quality', 'bitrate', 'звук'],
    control: segmented(
      (s) => s.offline.quality,
      (v) => useStore.getState().setAudioQuality(v as 'best' | 'high' | 'medium' | 'low'),
      [
        { value: 'best', label: 'макс' },
        { value: 'high', label: 'высокое' },
        { value: 'medium', label: 'среднее' },
        { value: 'low', label: 'низкое' },
      ],
    ),
  },
  {
    id: 'audio.eqEnabled',
    tab: 'audio',
    section: 'eq',
    title: 'эквалайзер',
    hint: 'спектр трека и 10 полос',
    icon: 'audio-lines',
    keywords: ['эквалайзер', 'eq', 'equalizer', 'спектр', 'полосы'],
    control: toggle(
      (s) => s.audio.eqEnabled,
      (v) => useStore.getState().setEqEnabled(v),
    ),
  },
  action('audio.eqPreset', 'audio', 'eq', 'пресеты эквалайзера', 'ровная, басы, вокал, рок и другие', 'audio-lines', ['пресет', 'preset', 'бас', 'вокал', 'эквалайзер']),
  {
    id: 'audio.eqPreamp',
    tab: 'audio',
    section: 'eq',
    title: 'усиление эквалайзера',
    hint: 'общий уровень после полос',
    icon: 'audio-lines',
    keywords: ['усиление', 'preamp', 'гейн', 'gain', 'эквалайзер'],
    control: slider(
      (s) => s.audio.eqPreampDb,
      (v) => useStore.getState().setEqPreamp(v),
      -12,
      6,
      0.5,
      'дБ',
    ),
  },
  action('audio.cacheMode', 'audio', 'cache', 'режим прослушивания', 'поток или кэширование на диск', 'database', ['режим', 'кэш', 'поток', 'cache', 'stream']),
  action('audio.autosave', 'audio', 'cache', 'сохранять прослушанное', 'каждый запущенный трек остаётся офлайн', 'download-cloud', ['автосохранение', 'autosave', 'офлайн', 'сохранять']),
  action('audio.cacheLimit', 'audio', 'cache', 'лимит кэша воспроизведения', 'временные файлы удаляются со временем', 'infinity', ['лимит', 'кэш', 'limit', 'мб']),
  action('audio.cacheAge', 'audio', 'cache', 'срок хранения кэша', 'временные файлы старше срока удаляются сами', 'clock', ['срок', 'хранение', 'кэш', 'дни', 'ttl', 'age']),
  action('audio.clearTemp', 'audio', 'cache', 'очистить временный кэш', 'файлы потока, удаляются сами', 'database', ['очистить', 'кеш', 'temp', 'временный']),
  action('audio.clearOffline', 'audio', 'cache', 'очистить офлайн', 'скачанные треки', 'download-cloud', ['офлайн', 'offline', 'очистить', 'скачанные']),
  action('audio.clearAll', 'audio', 'cache', 'очистить весь кэш', 'временные и офлайн файлы', 'trash-2', ['кеш', 'cache', 'очистить', 'всё']),

  // быстродействие
  {
    id: 'perf.potato',
    tab: 'performance',
    section: undefined,
    title: 'режим экономии',
    hint: 'упрощает визуал, когда окно не нужно',
    icon: 'flame',
    keywords: ['экономия', 'potato', 'режим', 'упрощение', 'battery'],
    control: toggle(
      (s) => s.potato.enabled,
      (v) => useStore.getState().setPotatoEnabled(v),
    ),
  },
  {
    id: 'perf.potatoTrigger',
    tab: 'performance',
    section: undefined,
    title: 'когда включать экономию',
    hint: 'визуал вернётся сам, настройки не меняются',
    icon: 'clock',
    keywords: ['когда', 'триггер', 'фокус', 'свернуто', 'trigger'],
    control: segmented(
      (s) => s.potato.trigger,
      (v) => useStore.getState().setPotatoTrigger(v as 'blur' | 'minimized'),
      [
        { value: 'blur', label: 'не в фокусе' },
        { value: 'minimized', label: 'свернуто' },
      ],
    ),
  },
  action('perf.preset', 'performance', undefined, 'пресет производительности', 'сбалансированный, всё включено, максимум экономии', 'gauge', ['производительность', 'пресет', 'preset', 'perf']),
  {
    id: 'perf.panelsBlur',
    tab: 'performance',
    section: undefined,
    title: 'размытие панелей',
    hint: 'плеер, тайтлбар, сайдбар, меню и модалки',
    icon: 'opacity',
    keywords: ['размытие', 'blur', 'панели', 'gpu', 'блюр'],
    control: toggle(
      (s) => s.perf.panelsBlur,
      (v) => useStore.getState().setPerfFlag('panelsBlur', v),
    ),
  },
  {
    id: 'perf.noise',
    tab: 'performance',
    section: undefined,
    title: 'шум и зерно',
    hint: 'текстурный слой поверх интерфейса',
    icon: 'sparkles',
    keywords: ['шум', 'зерно', 'noise', 'текстура', 'gpu'],
    control: toggle(
      (s) => s.perf.noise,
      (v) => useStore.getState().setPerfFlag('noise', v),
    ),
  },
  {
    id: 'perf.motionTransitions',
    tab: 'performance',
    section: undefined,
    title: 'переходы',
    hint: 'ховеры, смена цветов, нажатия кнопок',
    icon: 'repeat',
    keywords: ['переходы', 'анимации', 'transitions', 'motion', 'ховер'],
    control: toggle(
      (s) => s.perf.motionTransitions,
      (v) => useStore.getState().setPerfFlag('motionTransitions', v),
    ),
  },
  {
    id: 'perf.coverBackground',
    tab: 'performance',
    section: undefined,
    title: 'фоновая обложка',
    hint: 'полноэкранный блюр обложки',
    icon: 'palette',
    keywords: ['обложка', 'фон', 'cover', 'background', 'блюр'],
    control: toggle(
      (s) => s.coverBackground.enabled,
      (v) => useStore.getState().setCoverEnabled(v),
    ),
  },
  {
    id: 'perf.positionTickMs',
    tab: 'performance',
    section: undefined,
    title: 'частота прогресса',
    hint: 'как часто приходит позиция воспроизведения',
    icon: 'clock',
    keywords: ['прогресс', 'тик', 'position', 'tick', 'частота'],
    control: segmented(
      (s) => String(s.perf.positionTickMs),
      (v) => useStore.getState().setPerfFlag('positionTickMs', Number(v)),
      [
        { value: '100', label: '100 мс' },
        { value: '250', label: '250 мс' },
      ],
    ),
  },
  {
    id: 'perf.spectrum',
    tab: 'performance',
    section: undefined,
    title: 'спектр в эквалайзере',
    hint: 'живая кривая на вкладке звука',
    icon: 'audio-lines',
    keywords: ['спектр', 'spectrum', 'кривая', 'эквалайзер', 'визуализация'],
    control: toggle(
      (s) => s.perf.spectrum,
      (v) => useStore.getState().setPerfFlag('spectrum', v),
    ),
  },
  {
    id: 'perf.persistSecs',
    tab: 'performance',
    section: undefined,
    title: 'сохранение позиции',
    hint: 'как часто пишется позиция в файл',
    icon: 'history',
    keywords: ['позиция', 'persist', 'сохранение', 'секунды', 'запись'],
    control: segmented(
      (s) => String(s.perf.persistSecs),
      (v) => useStore.getState().setPerfFlag('persistSecs', Number(v)),
      [
        { value: '1', label: '1 с' },
        { value: '5', label: '5 с' },
      ],
    ),
  },
  {
    id: 'perf.coverQuality',
    tab: 'performance',
    section: undefined,
    title: 'качество обложек',
    hint: 'потолок размера картинок',
    icon: 'music',
    keywords: ['обложки', 'качество', 'covers', 'quality', 'размер'],
    control: segmented(
      (s) => s.perf.coverQuality,
      (v) => useStore.getState().setPerfFlag('coverQuality', v as 't500x500' | 't300x300' | 't200x200'),
      [
        { value: 't500x500', label: '500px' },
        { value: 't300x300', label: '300px' },
        { value: 't200x200', label: '200px' },
      ],
    ),
  },
  {
    id: 'perf.prefetchQueue',
    tab: 'performance',
    section: undefined,
    title: 'догрузка очереди',
    hint: 'похожие треки и популярное в фоне',
    icon: 'download-cloud',
    keywords: ['догрузка', 'prefetch', 'очередь', 'queue', 'фон'],
    control: toggle(
      (s) => s.perf.prefetchQueue,
      (v) => useStore.getState().setPerfFlag('prefetchQueue', v),
    ),
  },

  // бинды и прокси
  action('binds.global', 'binds', undefined, 'глобальные бинды', 'работают даже при свёрнутом окне', 'command', ['бинды', 'горячие', 'клавиши', 'binds', 'hotkeys']),
  action('proxy.test', 'proxy', undefined, 'диагностика подключения', 'проверка dns, прокси, api, client_id и потока', 'globe', ['проверка', 'тест', 'диагностика', 'connection', 'подключение', 'dns', 'прокси', 'поток']),
  {
    id: 'proxy.mode',
    tab: 'proxy',
    section: undefined,
    title: 'режим прокси',
    hint: 'как маршрутизировать запросы к soundcloud',
    icon: 'shield',
    keywords: ['режим', 'прокси', 'proxy', 'mode', 'маршрут'],
    control: segmented(
      (s) => s.proxy.mode,
      (v) => useStore.getState().setProxyMode(v as 'off' | 'builtin' | 'custom' | 'zapret'),
      [
        { value: 'off', label: 'напрямую' },
        { value: 'builtin', label: 'встроенный' },
        { value: 'custom', label: 'свой прокси' },
        { value: 'zapret', label: 'zapret' },
      ],
    ),
  },
  {
    id: 'proxy.custom.host',
    tab: 'proxy',
    section: undefined,
    title: 'хост своего прокси',
    hint: 'адрес socks5 или http прокси',
    icon: 'settings-2',
    keywords: ['хост', 'адрес', 'прокси', 'host', 'socks5', 'http'],
    control: {
      kind: 'text',
      get: (s) => s.proxy.custom.host,
      set: (v) => useStore.getState().setCustomProxy({ host: v }),
      placeholder: '127.0.0.1',
    },
  },
  {
    id: 'proxy.custom.port',
    tab: 'proxy',
    section: undefined,
    title: 'порт своего прокси',
    hint: 'обычно 1080 для socks5',
    icon: 'settings-2',
    keywords: ['порт', 'port', 'прокси', '1080'],
    control: {
      kind: 'text',
      get: (s) => String(s.proxy.custom.port),
      set: (v) => useStore.getState().setCustomProxy({ port: Number(v) || 0 }),
      placeholder: '1080',
      numeric: true,
    },
  },
  {
    id: 'proxy.custom.username',
    tab: 'proxy',
    section: undefined,
    title: 'логин своего прокси',
    hint: 'опционально',
    icon: 'settings-2',
    keywords: ['логин', 'пользователь', 'username', 'прокси', 'login'],
    control: {
      kind: 'text',
      get: (s) => s.proxy.custom.username,
      set: (v) => useStore.getState().setCustomProxy({ username: v }),
    },
  },
  {
    id: 'proxy.custom.password',
    tab: 'proxy',
    section: undefined,
    title: 'пароль своего прокси',
    hint: 'опционально',
    icon: 'settings-2',
    keywords: ['пароль', 'password', 'прокси', 'секрет'],
    control: {
      kind: 'text',
      get: (s) => s.proxy.custom.password,
      set: (v) => useStore.getState().setCustomProxy({ password: v }),
      secret: true,
    },
  },
  {
    id: 'proxy.customType',
    tab: 'proxy',
    section: undefined,
    title: 'тип своего прокси',
    hint: 'socks5, http или https',
    icon: 'settings-2',
    keywords: ['тип', 'прокси', 'socks5', 'http', 'https'],
    control: segmented(
      (s) => s.proxy.custom.type,
      (v) => useStore.getState().setCustomProxy({ type: v as CustomProxyType }),
      [
        { value: 'socks5', label: 'SOCKS5' },
        { value: 'http', label: 'HTTP' },
        { value: 'https', label: 'HTTPS' },
      ],
    ),
  },
  action('proxy.zapretFolder', 'proxy', undefined, 'папка zapret', 'путь к установленному zapret', 'folder', ['zapret', 'папка', 'folder', 'install']),
  action('proxy.zapretStrategies', 'proxy', undefined, 'стратегии zapret', 'выберите general.bat для запуска', 'settings-2', ['стратегии', 'strategy', 'bat', 'zapret']),
  action('proxy.zapretLists', 'proxy', undefined, 'списки доменов zapret', 'домены soundcloud в списках zapret', 'shield', ['домены', 'списки', 'zapret', 'lists']),
  {
    id: 'integrations.discord',
    tab: 'integrations',
    section: undefined,
    title: 'discord rich presence',
    hint: 'показывать текущий трек в профиле discord',
    icon: 'globe',
    keywords: ['discord', 'статус', 'presence', 'rich', 'интеграции'],
    control: toggle(
      (s) => s.discord.enabled,
      (v) => useStore.getState().setDiscord({ enabled: v }),
    ),
  },
  {
    id: 'integrations.discord.showPaused',
    tab: 'integrations',
    section: undefined,
    title: 'статус discord на паузе',
    hint: 'оставлять трек в статусе, когда он на паузе',
    icon: 'pause',
    keywords: ['discord', 'пауза', 'pause', 'статус'],
    control: toggle(
      (s) => s.discord.showPaused,
      (v) => useStore.getState().setDiscord({ showPaused: v }),
    ),
  },
  {
    id: 'integrations.discord.showButton',
    tab: 'integrations',
    section: undefined,
    title: 'кнопка трека в discord',
    hint: 'ссылка «слушать в soundcloud» в статусе',
    icon: 'external-link',
    keywords: ['discord', 'кнопка', 'ссылка', 'button', 'soundcloud'],
    control: toggle(
      (s) => s.discord.showButton,
      (v) => useStore.getState().setDiscord({ showButton: v }),
    ),
  },
  {
    id: 'integrations.scrobble',
    tab: 'integrations',
    section: undefined,
    title: 'listenbrainz',
    hint: 'отправлять прослушивания в listenbrainz',
    icon: 'audio-lines',
    keywords: ['скробблинг', 'scrobble', 'listenbrainz', 'прослушивания'],
    control: toggle(
      (s) => s.scrobble.listenbrainz.enabled,
      (v) => useStore.getState().setListenbrainz({ enabled: v }),
    ),
  },
  {
    id: 'integrations.lastfm',
    tab: 'integrations',
    section: undefined,
    title: 'last.fm',
    hint: 'скробблим через ваш собственный API-аккаунт last.fm',
    icon: 'music',
    keywords: ['скробблинг', 'scrobble', 'last.fm', 'lastfm', 'прослушивания'],
    control: toggle(
      (s) => s.scrobble.lastfm.enabled,
      (v) => useStore.getState().setLastfm({ enabled: v }),
    ),
  },
  {
    id: 'integrations.librefm',
    tab: 'integrations',
    section: undefined,
    title: 'скробблинг libre.fm',
    hint: 'отправлять прослушивания в libre.fm',
    icon: 'audio-waveform',
    keywords: ['скробблинг', 'scrobble', 'libre.fm', 'librefm', 'прослушивания'],
    control: toggle(
      (s) => s.scrobble.librefm.enabled,
      (v) => useStore.getState().setLibrefm({ enabled: v }),
    ),
  },
  {
    id: 'integrations.maloja',
    tab: 'integrations',
    section: undefined,
    title: 'скробблинг maloja',
    hint: 'отправлять прослушивания на свой сервер maloja',
    icon: 'database',
    keywords: ['скробблинг', 'scrobble', 'maloja', 'сервер', 'прослушивания'],
    control: toggle(
      (s) => s.scrobble.maloja.enabled,
      (v) => useStore.getState().setMaloja({ enabled: v }),
    ),
  },
  action(
    'integrations.scrobble.token',
    'integrations',
    undefined,
    'токен listenbrainz',
    'проверить и сохранить токен сервиса',
    'keyboard',
    ['скробблинг', 'токен', 'token', 'listenbrainz'],
  ),
  action(
    'integrations.lastfm.credentials',
    'integrations',
    undefined,
    'api key last.fm',
    'подключить приложение last.fm',
    'external-link',
    ['скробблинг', 'last.fm', 'api', 'key', 'secret'],
  ),
];

export const SETTINGS_ENTRIES: SettingsEntry[] = [...appearanceEntries, ...generalEntries];
