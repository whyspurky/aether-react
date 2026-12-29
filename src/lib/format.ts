import { convertFileSrc } from '@tauri-apps/api/core';

export const formatSec = (sec: number): string => {
  if (!sec || isNaN(sec)) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
};

export const formatMs = (ms: number): string => formatSec(ms / 1000);

// своя обложка лежит путём на диске, webview отдаёт её через asset protocol
export const isLocalCover = (url: string | undefined | null): boolean =>
  !!url && !/^(https?:|data:|blob:|asset:)/i.test(url);

export const localCoverSrc = (url: string | undefined | null): string | undefined => {
  if (!url) return undefined;
  if (!isLocalCover(url)) return url;
  try {
    return convertFileSrc(url);
  } catch {
    return undefined;
  }
};

// ссылка на картинку: без схемы webview ищет её у себя и получает 404,
// поэтому домен без схемы и протокол-относительный адрес дополняем до https
export const normalizeImageUrl = (raw: string | undefined | null): string => {
  const value = (raw ?? '').trim();
  if (!value) return '';
  if (/^(https?:|data:|blob:|asset:)/i.test(value)) return value;
  if (value.startsWith('//')) return `https:${value}`;
  if (/^[\w.-]+\.[a-z]{2,}(\/|$|\?)/i.test(value)) return `https://${value}`;
  return value;
};

// css-строка url(): кавычка в адресе ломает объявление, кодируем её
export const cssImageUrl = (url: string): string => `url("${url.replace(/"/g, '%22')}")`;

const compactNumber = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });

// 1200 -> 1,2 тыс, 3_400_000 -> 3,4 млн
export const formatTracks = (count: number): string => {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} трек`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} трека`;
  return `${count} треков`;
};

export const formatCount = (n: number | null | undefined): string => {
  if (!n || n < 0) return '0';
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${compactNumber.format(n / 1000)} тыс`;
  return `${compactNumber.format(n / 1_000_000)} млн`;
};

// 3_725_000 -> 1 ч 2 мин, 421_000 -> 7 мин
export const formatDuration = (ms: number | null | undefined): string => {
  if (!ms || ms < 0) return '';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return `${h} ч ${m} мин`;
  if (m > 0) return `${m} мин`;
  return `${total} сек`;
};

export const formatYear = (value: string | number | null | undefined): string => {
  if (!value) return '';
  if (typeof value === 'number') return String(value);
  const d = new Date(value);
  if (isNaN(d.getTime())) return '';
  return String(d.getFullYear());
};

export const formatDate = (value: string | number | null | undefined): string => {
  if (!value) return '';
  const d = typeof value === 'number' ? new Date(value) : new Date(value);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
};

// ссылки в описании артиста, без html
export type DescriptionPiece = { text: string; href?: string };

export const splitDescriptionLinks = (text: string): DescriptionPiece[] => {
  const pieces: DescriptionPiece[] = [];
  const re = /(https?:\/\/[^\s]+)/g;
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(text)) !== null) {
    if (match.index > last) pieces.push({ text: text.slice(last, match.index) });
    pieces.push({ text: match[0], href: match[0] });
    last = match.index + match[0].length;
  }

  if (last < text.length) pieces.push({ text: text.slice(last) });
  return pieces;
};
