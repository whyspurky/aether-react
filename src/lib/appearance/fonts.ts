import { FONT_STACKS } from '@store/slices/appearance';

// шрифты из src/assets/fonts попадают в сборку как файлы, здесь из имён
// собираются семейства и @font-face, чтобы список в настройках рос сам

const modules = import.meta.glob('/src/assets/fonts/*.{ttf,otf,woff,woff2}', {
  query: '?url',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const WEIGHT_RE = /-(100|200|300|400|500|600|700|800|900)$/;

interface FontFile {
  family: string;
  url: string;
  weight: number;
  italic: boolean;
}

// имя файла: family[-weight][-italic].ttf
function parseFile(path: string, url: string): FontFile {
  let base = (path.split('/').pop() ?? '').replace(/\.(ttf|otf|woff2?)$/i, '');
  const italic = /-italic$/i.test(base);
  if (italic) base = base.replace(/-italic$/i, '');

  const weightMatch = base.match(WEIGHT_RE);
  const weight = weightMatch ? Number(weightMatch[1]) : 400;
  if (weightMatch) base = base.slice(0, -weightMatch[0].length);

  return { family: base, url, weight, italic };
}

function cssFormat(url: string): string {
  if (/\.woff2(\?|$)/i.test(url)) return 'woff2';
  if (/\.woff(\?|$)/i.test(url)) return 'woff';
  if (/\.otf(\?|$)/i.test(url)) return 'opentype';
  return 'truetype';
}

const files = Object.entries(modules).map(([path, url]) => parseFile(path, url));

export type FontGroupId = 'system' | 'modern' | 'serif' | 'mono';

export interface FontEntry {
  id: string;
  label: string;
  group: FontGroupId;
}

const GROUP_LABELS: Record<FontGroupId, string> = {
  system: 'система',
  modern: 'модерн',
  serif: 'засечки',
  mono: 'моно',
};

// группа по семейству; незнакомый файл попадает в модерн,
// чтобы отнести его к другой группе, достаточно дописать строку
const GROUP_BY_FAMILY: Record<string, FontGroupId> = {
  arial: 'system',
  calibri: 'system',
  tahoma: 'system',
  verdana: 'system',
  georgia: 'serif',
  'fira-code': 'mono',
  'jet-brains-mono': 'mono',
};

const BUILTIN_FONTS: FontEntry[] = [
  { id: 'system', label: 'стандартный', group: 'system' },
  { id: 'segoe', label: 'segoe ui', group: 'system' },
  { id: 'georgia', label: 'georgia', group: 'serif' },
];

export interface BundledFont extends FontEntry {
  stack: string;
}

// порядок стабильный: по алфавиту, а не по порядку обхода файловой системы
export const BUNDLED_FONTS: BundledFont[] = Array.from(new Set(files.map((file) => file.family)))
  .sort((a, b) => a.localeCompare(b))
  .map((id) => ({
    id,
    label: id.replace(/-/g, ' '),
    stack: `"Aether-${id}", system-ui, sans-serif`,
    group: GROUP_BY_FAMILY[id] ?? 'modern',
  }));

export interface FontGroup {
  id: FontGroupId;
  label: string;
  fonts: FontEntry[];
}

// пустые группы не показываем: у засечек может быть одно семейство, и это нормально
export const FONT_GROUPS: FontGroup[] = (Object.keys(GROUP_LABELS) as FontGroupId[])
  .map((id) => ({
    id,
    label: GROUP_LABELS[id],
    fonts: [...BUILTIN_FONTS, ...BUNDLED_FONTS].filter((font) => font.group === id),
  }))
  .filter((group) => group.fonts.length > 0);

const fontFaces = files
  .map(
    (file) =>
      `@font-face { font-family: "Aether-${file.family}"; src: url("${file.url}") format("${cssFormat(
        file.url
      )}"); font-weight: ${file.weight}; font-style: ${
        file.italic ? 'italic' : 'normal'
      }; font-display: swap; }`
  )
  .join('\n');

let injected = false;

// правила вставляются один раз: семейство доступно и до открытия настроек
export function ensureFontFaces(): void {
  if (injected || typeof document === 'undefined') return;
  injected = true;
  const node = document.createElement('style');
  node.id = 'aether-bundled-fonts';
  node.textContent = fontFaces;
  document.head.appendChild(node);
}

// id встроенного семейства, файла из папки или своего шрифта
export function resolveFontStack(id: string): string {
  const bundled = BUNDLED_FONTS.find((item) => item.id === id);
  if (bundled) return bundled.stack;
  return FONT_STACKS[id] ?? FONT_STACKS.system;
}
