import type { CoverQuality } from '@store/slices/ui';
import { isLocalCover, localCoverSrc } from '@lib/format';

// обложки приходят ссылками, в которых размер уже внутри: google держит его
// в query (=w544-h544-l90-rj, =s88-c-k-...), sndcdn в имени файла (-t500x500),
// ytimg в имени варианта (hqdefault). модуль знает все три формы и отдаёт url
// ровно того размера, который просят, но никогда больше исходного: апскейл
// google отдаёт мылом, а maxres у старых видео просто нет.

// ступени, на которые округляется запрошенный размер: шаг не больше двойного,
// поэтому webview берёт ближайшую под свой dpr, а сервер и кэш держат
// несколько копий обложки вместо одной на каждый размер отрисовки
export const ARTWORK_LADDER = [120, 240, 480, 960, 1440];

// потолок качества из настроек быстродействия, в px
const CAP_PX: Record<CoverQuality, number> = {
  t500x500: 500,
  t300x300: 300,
  t200x200: 200,
};

export const coverCapPx = (quality: CoverQuality): number => CAP_PX[quality] ?? 500;

const GOOGLE_RE =
  /^(https?:\/\/(?:lh\d+\.googleusercontent\.com|yt\d+\.(?:ggpht\.com|googleusercontent\.com))\/)/i;
const YTIMG_RE =
  /^(https?:\/\/(?:i\.ytimg\.com|img\.youtube\.com)\/vi(?:_webp)?\/[^/]+\/)(default|mqdefault|hqdefault|sddefault|hq720|maxresdefault)\.(jpe?g|webp)(\?[^#]*)?$/i;
const SNDCDN_RE =
  /^(https?:\/\/[a-z]\d+\.sndcdn\.com\/.+-)(large|original|crop|mini|tiny|small|badge|t\d+x\d+)(\.[a-z]+)$/i;

// варианты 16:9 без черных полос: hqdefault и sddefault это 4:3 с полосами,
// в квадратной обложке они видны. просим выше исходного варианта, потому что
// hq720 есть почти у всех, а 404 ловит onError в Artwork и откатывается на raw
const YTIMG_SIDES: Record<string, number> = {
  default: 120,
  mqdefault: 320,
  hq720: 1280,
  maxresdefault: 1280,
};
const YTIMG_ORDER = ['default', 'mqdefault', 'hq720', 'maxresdefault'];

const SNDCDN_SIDES: Record<string, number> = {
  t120x120: 120,
  t200x200: 200,
  t300x300: 300,
  t500x500: 500,
  crop: 400,
  large: 100,
  small: 100,
  mini: 16,
  tiny: 20,
  badge: 20,
};
const SNDCDN_ORDER = ['t120x120', 't200x200', 't300x300', 't500x500'];

const ladderStep = (px: number): number =>
  ARTWORK_LADDER.find((side) => side >= px) ?? ARTWORK_LADDER[ARTWORK_LADDER.length - 1];

// ступень лестницы, но не выше потолка: если округление вверх перескочило
// потолок, берём сам потолок, иначе настройка качества ничего не значит
const boundedStep = (px: number, cap: number): number => {
  const step = ladderStep(px);
  return step <= cap ? step : Math.min(px, cap);
};

const googleParts = (url: string): { head: string; tail: string } | null => {
  const index = url.lastIndexOf('=');
  if (index < 0) return null;
  const tail = url.slice(index + 1);
  return /^[sw]\d+/.test(tail) ? { head: url.slice(0, index), tail } : null;
};

// сторона, которую youtube вписал в ссылку. null значит размер неизвестен:
// =s0 это исходник, он заведомо не меньше того, что нужно
const googleSide = (url: string): number | null => {
  const parts = googleParts(url);
  if (!parts) return null;
  const square = /^s(\d+)/.exec(parts.tail);
  if (square) return square[1] === '0' ? null : Number(square[1]);
  const box = /^w(\d+)-h(\d+)/.exec(parts.tail);
  return box ? Math.min(Number(box[1]), Number(box[2])) : null;
};

// хвост после размера: -l90-rj у обложки, -c-k-c0x00ffffff-no-rj у аватара
const googleTailRest = (tail: string): string => tail.replace(/^[sw]\d+(?:-h\d+)?/, '');

// px это размер, который просим. original значит отдать настоящий исходник:
// google режет картинку под любой =wN, но апскейлить маленький исходник
// бессмысленно, поэтому для крупной отрисовки просим =s0 как есть
const googleAt = (url: string, px: number, original: boolean): string => {
  const parts = googleParts(url);
  if (!parts) return original ? `${url}=s0` : `${url}=w${px}-h${px}-l90-rj`;
  // исходник просим без хвоста: обрезка и скругление это уже работа сервера
  if (original) return `${parts.head}=s0`;
  const rest = googleTailRest(parts.tail);
  if (/^s\d+/.test(parts.tail)) return `${parts.head}=s${px}${rest}`;
  return `${parts.head}=w${px}-h${px}${rest}`;
};

const ytimgAt = (url: string, px: number): string => {
  const match = YTIMG_RE.exec(url);
  if (!match) return url;
  const variant = YTIMG_ORDER.find((name) => YTIMG_SIDES[name] >= px) ?? match[2].toLowerCase();
  return `${match[1]}${variant}.${match[3]}${match[4] ?? ''}`;
};

const sndcdnAt = (url: string, px: number): string => {
  const match = SNDCDN_RE.exec(url);
  if (!match) return url;
  // -large это 100px, его всегда можно поднять до t-размера. original не просим:
  // он весит как весь остальной трек, а t500x500 хватает даже главной обложке
  const suffix = SNDCDN_ORDER.find((name) => SNDCDN_SIDES[name] >= px) ?? 't500x500';
  return `${match[1]}${suffix}${match[3]}`;
};

// с этого размера просим настоящий исходник: дальше google сам решает,
// апскейлить картинку или отдать её как есть
const ORIGINAL_FROM_PX = 900;

// зеркала sndcdn: если один из хостов i1..i4 не ответил, тот же файл лежит на остальных
const SNDCDN_MIRROR_RE = /^https?:\/\/i[1-4]\.sndcdn\.com\//i;

export const artworkMirrorUrls = (raw: string | null | undefined): string[] => {
  if (!raw || !SNDCDN_MIRROR_RE.test(raw)) return [];
  return [1, 2, 3, 4].map((n) => raw.replace(/^(https?:\/\/)i[1-4](\.sndcdn\.com\/)/i, `$1i${n}$2`));
};

// url обложки под отрисовку в px css-пикселях
export const artworkUrl = (
  raw: string | null | undefined,
  px: number,
  cap: number = Number.POSITIVE_INFINITY
): string | null => {
  if (!raw) return null;
  if (isLocalCover(raw)) return localCoverSrc(raw) ?? null;
  const target = boundedStep(px, cap);
  if (GOOGLE_RE.test(raw)) return googleAt(raw, target, target >= ORIGINAL_FROM_PX);
  if (YTIMG_RE.test(raw)) return ytimgAt(raw, target);
  if (SNDCDN_RE.test(raw)) return sndcdnAt(raw, Math.min(target, 500));
  return raw;
};

// две ступени под dpr 1 и 2: выбор делает webview, ретраи и ручной подбор размера не нужны
export const artworkSrcSet = (
  raw: string | null | undefined,
  px: number,
  cap: number = Number.POSITIVE_INFINITY
): string | undefined => {
  if (!raw || isLocalCover(raw)) return undefined;
  const one = artworkUrl(raw, px, cap);
  const two = artworkUrl(raw, px * 2, cap);
  if (!one || !two || one === two) return undefined;
  return `${one} 1x, ${two} 2x`;
};

// сторона главной обложки: 248 css px, под dpr 2 это 496
export const HERO_COVER_PX = 248;

// запасные варианты ютуба по порядку: maxres есть не у всех видео, hq720 есть почти
// всегда, mqdefault 16:9 без полос и годится как последний запас
const YTIMG_FALLBACKS: Record<string, string[]> = {
  default: ['hq720', 'maxresdefault', 'mqdefault'],
  mqdefault: ['hq720', 'maxresdefault'],
  hqdefault: ['hq720', 'maxresdefault', 'mqdefault'],
  sddefault: ['hq720', 'maxresdefault', 'mqdefault'],
  hq720: ['maxresdefault', 'mqdefault'],
  maxresdefault: ['hq720', 'mqdefault'],
};

// обложка первого экрана и запасные варианты: у старых видео нет hq720 или maxres,
// и без цепочки картинка падала на маленький исходник из строки
export const artworkHeroChain = (
  raw: string | null | undefined,
  px: number = HERO_COVER_PX
): string[] => {
  if (!raw) return [];
  if (isLocalCover(raw)) {
    const local = localCoverSrc(raw);
    return local ? [local] : [];
  }
  const need = Math.max(px * 2, 544);
  if (GOOGLE_RE.test(raw)) {
    const side = googleSide(raw);
    return [side && side >= need ? raw : googleAt(raw, need, false)];
  }
  const ytimg = YTIMG_RE.exec(raw);
  if (ytimg) {
    const first = ytimgAt(raw, need);
    const rest = (YTIMG_FALLBACKS[ytimg[2].toLowerCase()] ?? [])
      .map((variant) => `${ytimg[1]}${variant}.${ytimg[3]}${ytimg[4] ?? ''}`)
      .filter((url) => url !== first);
    return [first, ...rest];
  }
  if (SNDCDN_RE.test(raw)) return [sndcdnAt(raw, need)];
  return [raw];
};

// обложка первого экрана. 544 это родной размер обложки youtube music: сервер
// отдает его без пересчета, поэтому картинка приходит быстрее исходника =s0
export const artworkHeroUrl = (
  raw: string | null | undefined,
  px: number = HERO_COVER_PX
): string | null => artworkHeroChain(raw, px)[0] ?? null;

// размытый фон: деталей не видно, 480 хватает с запасом
export const artworkBackgroundUrl = (
  raw: string | null | undefined,
  cap: number = Number.POSITIVE_INFINITY
): string | null => artworkUrl(raw, 480, cap);
