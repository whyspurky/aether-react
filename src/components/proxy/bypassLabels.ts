import { formatBytes } from './useBypassStatus';

const GROUP_LABELS: Record<string, string> = {
  api: 'api soundcloud',
  website: 'сайт и вход',
  'web-assets': 'ассеты входа',
  'cloudfront-cdn': 'cloudfront cdn',
  'media-cdn': 'медиа cdn',
  other: 'прочие хосты',
};

const STRATEGY_LABELS: Record<string, string> = {
  'tls record split': 'tls split',
  'tls record micro': 'micro split',
  'tls sni multi record': 'sni multi split',
  'tcp split sni': 'tcp split sni',
  'tcp split 1 byte': 'tcp split 1b',
  direct: 'напрямую',
};

export function groupLabel(group: string): string {
  return GROUP_LABELS[group] ?? group;
}

export function strategyLabel(strategy: string): string {
  return STRATEGY_LABELS[strategy] ?? strategy;
}

export function hostLabel(host: string): string {
  if (host.includes('playback') || host.includes('media-streaming')) return 'медиа-поток';
  if (host.startsWith('cf-')) return 'hls cdn';
  if (host === 'i1.sndcdn.com') return 'обложки';
  if (host.endsWith('.sndcdn.com')) return 'медиа soundcloud';
  if (host.endsWith('.soundcloud.cloud')) return 'медиа soundcloud';
  return host;
}

export function chunkLabel(chunk: number | null): string {
  if (chunk == null) return 'полный ответ';
  return `чанк ${formatBytes(chunk)}`;
}
