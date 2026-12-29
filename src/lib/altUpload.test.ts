import { describe, expect, it, vi } from 'vitest';
import type { Track } from '@store/types';

vi.mock('@lib/api', () => ({
  api: {
    searchTracks: vi.fn(),
    // копия с другой платформы в тестах не находится: проверяем только soundcloud
    ytSearchTracks: vi.fn().mockResolvedValue({ items: [], cursor: undefined }),
    streamAvailabilityPeek: vi.fn(),
    streamAvailabilitySetCopy: vi.fn(),
    streamAvailabilityForgetCopy: vi.fn(),
  },
}));

import { api } from '@lib/api';
import { durationMismatch, findAltUpload, pickAltUpload, speedRatioFor } from './altUpload';

function make(
  id: number,
  title: string,
  duration: number,
  username = 'cupsize',
  extra: Partial<Track> = {}
): Track {
  return {
    id,
    title,
    duration,
    permalink_url: `https://soundcloud.com/${username}/${id}`,
    user: { id: id * 10, username },
    streamable: true,
    ...extra,
  } as unknown as Track;
}

const searchTracks = api.searchTracks as unknown as ReturnType<typeof vi.fn>;

describe('выбор альтернативной загрузки', () => {
  it('берёт копию с именем исполнителя в названии через тире', () => {
    const target = make(50, 'Василий', 142_000, 'CUPSIZE');
    const copy = make(51, 'CUPSIZE – Василий', 142_000, 'everlov3d');

    expect(pickAltUpload(target, [copy])?.id).toBe(51);
  });

  it('не берёт копию без имени исполнителя и без смены скорости', () => {
    const target = make(56, 'Василий', 142_000, 'Эмпи');
    const copy = make(57, 'CUPSIZE – Василий', 142_000, 'everlov3d');

    expect(pickAltUpload(target, [copy])).toBeNull();
  });

  it('ставит обычную копию с именем артиста выше слоу-версии', () => {
    const target = make(58, 'Василий', 200_000, 'Эмпи');
    const named = make(59, 'Эмпи - Василий', 200_000, 'fan account', { playback_count: 90_000 });
    const slowed = make(60, 'Василий (slowed)', 230_000, 'everlov3d');

    expect(pickAltUpload(target, [named, slowed])?.id).toBe(59);
  });

  it('не подменяет трек копией, у которой совпало только имя артиста', () => {
    const target = make(70, 'CUPSIZE – Василий', 200_000, 'CUPSIZE');
    const other = make(71, 'CUPSIZE', 200_000, 'someone');

    expect(pickAltUpload(target, [other])).toBeNull();
  });

  it('не подтверждает артиста по части слова в подписи', () => {
    const target = make(72, 'night call', 200_000, 'mute');
    const copy = make(73, 'night call', 200_000, 'muted');

    expect(pickAltUpload(target, [copy])).toBeNull();
  });

  it('предпочитает копию того же артиста', () => {
    const target = make(1, 'ЗППП', 149_000, 'cupsize');
    const stranger = make(2, 'ЗППП', 149_000, 'someone');
    const own = make(3, 'ЗППП', 150_000, 'cupsize');

    expect(pickAltUpload(target, [stranger, own])?.id).toBe(3);
  });

  it('отклоняет ремикс, когда в оригинале ремикса нет', () => {
    const target = make(4, 'night call', 200_000, 'kaito');
    const remix = make(5, 'night call (remix)', 200_000, 'kaito');

    expect(pickAltUpload(target, [remix])).toBeNull();
  });

  it('не берёт оригинал вместо замедленной версии', () => {
    const target = make(6, 'night call (slowed)', 240_000, 'kaito');
    const original = make(7, 'night call', 240_000, 'kaito');
    const slowed = make(8, 'night call (slowed)', 241_000, 'kaito');

    expect(pickAltUpload(target, [original, slowed])?.id).toBe(8);
  });

  it('отклоняет копию с другой длиной', () => {
    const target = make(9, 'москва 3am', 200_000, 'plainfaced');
    const long = make(10, 'москва 3am', 240_000, 'plainfaced');

    expect(pickAltUpload(target, [long])).toBeNull();
  });

  it('терпит расхождение длины до 15 секунд', () => {
    const target = make(19, 'bad signal', 200_000, 'muted');
    const copy = make(20, 'bad signal', 213_000, 'muted');

    expect(pickAltUpload(target, [copy])?.id).toBe(20);
  });

  it('ставит выше копию с именем исполнителя в названии', () => {
    const target = make(21, 'night call', 200_000, 'kaito');
    const plain = make(22, 'night call', 200_000, 'someone', { playback_count: 9_000 });
    const named = make(23, 'kaito night call', 200_000, 'random uploader');

    expect(pickAltUpload(target, [plain, named])?.id).toBe(23);
  });

  it('не путает разные части трека', () => {
    const target = make(54, 'track 2', 200_000, 'someone');
    const other = make(55, 'track 3', 200_000, 'someone');

    expect(pickAltUpload(target, [other])).toBeNull();
  });

  it('при превью-метаданных берёт самую прослушиваемую длинную копию', () => {
    const target = make(11, 'chase the sun', 30_000, 'zero point');
    const quiet = make(12, 'chase the sun', 200_000, 'zero point', { playback_count: 5 });
    const popular = make(13, 'chase the sun', 240_000, 'zero point', { playback_count: 5_000 });

    expect(pickAltUpload(target, [quiet, popular])?.id).toBe(13);
  });

  it('пропускает копии, которые уже не заиграли', () => {
    const target = make(14, 'off the grid', 180_000, 'selo');
    const first = make(15, 'off the grid', 180_000, 'selo');
    const second = make(16, 'off the grid', 181_000, 'selo');

    expect(pickAltUpload(target, [first, second], new Set([15]))?.id).toBe(16);
  });

  it('берёт слоу-версию и возвращает коэффициент компенсации', () => {
    const target = make(60, 'Василий', 200_000, 'Эмпи');
    const slowed = make(61, 'Василий (slowed)', 230_000, 'everlov3d');

    expect(pickAltUpload(target, [slowed])?.id).toBe(61);
    expect(speedRatioFor(61)).toBeCloseTo(1.15, 2);
  });

  it('берёт спид ап и возвращает коэффициент компенсации', () => {
    const target = make(62, 'Василий', 200_000, 'Эмпи');
    const sped = make(63, 'Василий (sped up)', 160_000, 'everlov3d');

    expect(pickAltUpload(target, [sped])?.id).toBe(63);
    expect(speedRatioFor(63)).toBeCloseTo(0.8, 2);
  });

  it('слоу-копию той же длины играет без компенсации', () => {
    const target = make(64, 'Василий', 200_000, 'Эмпи');
    const same = make(65, 'Василий (slowed)', 200_000, 'everlov3d');

    expect(pickAltUpload(target, [same])?.id).toBe(65);
    expect(speedRatioFor(65)).toBeNull();
  });

  it('не берёт слоу-копию с невероятной длиной', () => {
    const target = make(66, 'Василий', 100_000, 'Эмпи');
    const huge = make(67, 'Василий (slowed)', 200_000, 'everlov3d');

    expect(pickAltUpload(target, [huge])).toBeNull();
  });

  it('не дублирует поиск для параллельных вызовов', async () => {
    searchTracks.mockResolvedValue([]);

    const probe = make(40, 'tunnel vision', 170_000, 'haze');
    const before = searchTracks.mock.calls.length;
    await findAltUpload(probe);
    const singleSearch = searchTracks.mock.calls.length - before;

    const target = make(41, 'tunnel vision', 170_000, 'haze');
    const beforeParallel = searchTracks.mock.calls.length;
    const [a, b] = await Promise.all([findAltUpload(target), findAltUpload(target)]);

    expect(a).toBeNull();
    expect(b).toBeNull();
    expect(searchTracks.mock.calls.length - beforeParallel).toBe(singleSearch);
  });

  it('помнит пустой результат и не ищет снова', async () => {
    searchTracks.mockResolvedValue([]);
    const target = make(18, 'no reply', 170_000, 'ikra');

    expect(await findAltUpload(target)).toBeNull();
    const callsAfterFirst = searchTracks.mock.calls.length;
    expect(await findAltUpload(target)).toBeNull();
    expect(searchTracks.mock.calls.length).toBe(callsAfterFirst);
  });

  it('берёт копию короче оригинала на 20 секунд и играет без компенсации', () => {
    const target = make(24, 'bad signal', 148_000, 'muted');
    const short = make(25, 'bad signal', 128_000, 'muted');

    expect(pickAltUpload(target, [short])?.id).toBe(25);
    // короче значит обрезанный аутро, растягивать ее не надо
    expect(speedRatioFor(25)).toBeNull();
  });

  it('ловит копию, которая скачалась не той длины', () => {
    expect(durationMismatch(200_000, 201_000)).toBe(false);
    // файл короче своих метаданных на 6 секунд это обрезанная загрузка
    expect(durationMismatch(200_000, 194_000)).toBe(true);
    expect(durationMismatch(200_000, 260_000)).toBe(true);
    // неизвестная длина не повод отказываться от копии
    expect(durationMismatch(0, 200_000)).toBe(false);
    expect(durationMismatch(200_000, 0)).toBe(false);
  });

  it('берёт копию из постоянного кэша доступности без поиска', async () => {
    const peek = api.streamAvailabilityPeek as unknown as ReturnType<typeof vi.fn>;
    const setCopy = api.streamAvailabilitySetCopy as unknown as ReturnType<typeof vi.fn>;
    setCopy.mockClear();
    peek.mockResolvedValue({
      stream: null,
      copy: {
        id: 86,
        source: 'soundcloud',
        externalId: null,
        durationMs: 179_000,
        speedRatio: 1.05,
        checkedAt: 1,
        validUntil: 9_999_999_999_999,
      },
    });
    const target = make(85, 'saved copy', 180_000, 'artist');
    const before = searchTracks.mock.calls.length;

    const copy = await findAltUpload(target);

    expect(copy?.id).toBe(86);
    expect(copy?.duration).toBe(179_000);
    expect(copy?.title).toBe('saved copy');
    expect(searchTracks.mock.calls.length).toBe(before);
    expect(setCopy).not.toHaveBeenCalled();
    expect(speedRatioFor(86)).toBeCloseTo(1.05, 2);
    peek.mockResolvedValue(null);
  });

  it('сохраняет найденную копию в постоянный кэш доступности', async () => {
    const peek = api.streamAvailabilityPeek as unknown as ReturnType<typeof vi.fn>;
    const setCopy = api.streamAvailabilitySetCopy as unknown as ReturnType<typeof vi.fn>;
    peek.mockResolvedValue(null);
    setCopy.mockClear();
    const target = make(90, 'persist me', 180_000, 'artist');
    const copy = make(91, 'artist - persist me', 180_000, 'artist');
    searchTracks.mockResolvedValue([copy]);

    const found = await findAltUpload(target);
    await Promise.resolve();

    expect(found?.id).toBe(91);
    expect(setCopy).toHaveBeenCalledWith(
      expect.objectContaining({ trackId: 90, copyId: 91, copySource: 'soundcloud' })
    );
  });
});
