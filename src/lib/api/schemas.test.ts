import { describe, it, expect } from 'vitest';
import { parseList, parseOne, playlistSchema, trackSchema, userSchema, feedItemSchema } from './schemas';

describe('trackSchema', () => {
  it('приводит null к undefined, как в типах стора', () => {
    const track = parseOne(trackSchema, {
      id: 1,
      title: 't',
      permalink_url: 'u',
      duration: 1000,
      artwork_url: null,
      user: null,
    });
    expect(track?.artwork_url).toBeUndefined();
    expect(track?.user).toBeUndefined();
  });

  it('подставляет значения по умолчанию для обязательных полей', () => {
    const track = parseOne(trackSchema, { id: 2 });
    expect(track).toMatchObject({ id: 2, title: '', permalink_url: '', duration: 0 });
  });

  it('без числового id запись отбрасывается', () => {
    expect(parseOne(trackSchema, { title: 'без id' })).toBeNull();
    expect(parseOne(trackSchema, { id: '7' })).toBeNull();
  });

  it('лишние поля не проходят в результат', () => {
    const track = parseOne(trackSchema, { id: 3, title: 't', media: { transcodings: [1] } });
    expect(track).not.toHaveProperty('media');
  });
});

describe('playlistSchema', () => {
  it('битый вложенный трек не роняет плейлист', () => {
    const playlist = parseOne(playlistSchema, {
      id: 5,
      title: 'pl',
      tracks: [{ id: 1, title: 'ok' }, { title: 'битый' }, { id: 3, title: 'ok2' }],
    });
    expect(playlist?.tracks.map((track) => track.id)).toEqual([1, 3]);
  });

  it('неизвестный тип плейлиста отбрасывается, известный сохраняется', () => {
    expect(parseOne(playlistSchema, { id: 1, playlist_type: 'ep' })?.playlist_type).toBe('ep');
    expect(
      parseOne(playlistSchema, { id: 1, playlist_type: 'что-то новое' })?.playlist_type
    ).toBeUndefined();
  });

  it('имя по умолчанию пустое: звук присылает title', () => {
    const playlist = parseOne(playlistSchema, { id: 1, title: 'моё' });
    expect(playlist?.name).toBe('');
    expect(playlist?.title).toBe('моё');
  });
});

describe('feedItemSchema', () => {
  it('держит null для необязательных полей ленты', () => {
    const item = parseOne(feedItemSchema, { id: 'track:1', kind: 'track', type: 'track' });
    expect(item?.createdAt).toBeNull();
    expect(item?.reposter).toBeNull();
  });

  it('неизвестный kind отбрасывается', () => {
    expect(parseOne(feedItemSchema, { id: 'x', kind: 'unknown', type: '' })).toBeNull();
  });
});

describe('userSchema', () => {
  it('без id артист не проходит', () => {
    expect(parseOne(userSchema, { username: 'a' })).toBeNull();
  });

  it('счетчики остаются числами', () => {
    const user = parseOne(userSchema, { id: 1, username: 'a', followers_count: 10 });
    expect(user?.followers_count).toBe(10);
  });
});

describe('parseList', () => {
  it('пропускает битые записи и сохраняет порядок остальных', () => {
    const items = parseList(trackSchema, [{ id: 1 }, { nope: true }, { id: 3 }]);
    expect(items.map((track) => track.id)).toEqual([1, 3]);
  });

  it('на не массиве возвращает пустой список', () => {
    expect(parseList(trackSchema, null)).toEqual([]);
    expect(parseList(trackSchema, { collection: [] })).toEqual([]);
  });
});
