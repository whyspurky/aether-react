import type { Track, TrackSource } from '@store/types';

export interface AltFindOptions {
  // копии, которые уже не заиграли: их не предлагаем снова
  rejectedIds?: ReadonlySet<number>;
  // копия с чужой платформы: матчинг строже, площадка не та
  crossSource: boolean;
}

// одна платформа: свои запросы, свои признаки доступности и свой допуск по
// длине. порядок опроса и общее состояние решает index
export interface AltProvider {
  source: TrackSource;
  // трек принадлежит этой платформе
  owns: (track: Track) => boolean;
  // копия того же трека на этой платформе: null значит не нашли
  find: (track: Track, options: AltFindOptions) => Promise<Track | null>;
}
