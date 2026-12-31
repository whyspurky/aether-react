import { describe, expect, it } from 'vitest';
import { artworkHeroUrl, artworkMirrorUrls, artworkSrcSet, artworkUrl, coverCapPx } from '@lib/artwork';

// реальные формы ссылок, которые отдают источники
const GOOGLE_BOX = 'https://lh3.googleusercontent.com/abc=w60-h60-l90-rj';
const GOOGLE_SQUARE = 'https://yt3.googleusercontent.com/abc=w120-h120-l90-rj';
const GOOGLE_AVATAR = 'https://yt3.ggpht.com/abc=s88-c-k-c0x00ffffff-no-rj';
const GOOGLE_ORIGINAL = 'https://lh3.googleusercontent.com/abc=s0';
const YT_VIDEO = 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg';
const YT_MAXRES = 'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg';
const SND_LARGE = 'https://i1.sndcdn.com/artworks-abc-large.jpg';
const SND_500 = 'https://i1.sndcdn.com/artworks-abc-t500x500.jpg';
const SND_ORIGINAL = 'https://i1.sndcdn.com/artworks-abc-original.jpg';

describe('artworkUrl', () => {
  it('подставляет размер google в query', () => {
    expect(artworkUrl(GOOGLE_BOX, 240)).toBe('https://lh3.googleusercontent.com/abc=w240-h240-l90-rj');
    expect(artworkUrl(GOOGLE_SQUARE, 120)).toBe(
      'https://yt3.googleusercontent.com/abc=w120-h120-l90-rj'
    );
  });

  it('для крупной отрисовки просит настоящий исходник', () => {
    expect(artworkUrl(GOOGLE_SQUARE, 960)).toBe('https://yt3.googleusercontent.com/abc=s0');
    expect(artworkUrl(GOOGLE_BOX, 1440)).toBe('https://lh3.googleusercontent.com/abc=s0');
  });

  it('мельче просит точный размер, даже если в url был маленький', () => {
    expect(artworkUrl(GOOGLE_BOX, 120)).toBe('https://lh3.googleusercontent.com/abc=w120-h120-l90-rj');
  });

  it('держит хвост ссылки аватара', () => {
    expect(artworkUrl(GOOGLE_AVATAR, 240)).toBe(
      'https://yt3.ggpht.com/abc=s240-c-k-c0x00ffffff-no-rj'
    );
  });

  it('оригинал google остаётся оригиналом только для крупной отрисовки', () => {
    expect(artworkUrl(GOOGLE_ORIGINAL, 240)).toBe('https://lh3.googleusercontent.com/abc=s240');
    expect(artworkUrl(GOOGLE_ORIGINAL, 480)).toBe('https://lh3.googleusercontent.com/abc=s480');
    expect(artworkUrl(GOOGLE_ORIGINAL, 1440)).toBe('https://lh3.googleusercontent.com/abc=s0');
  });

  it('дописывает размер, если его нет', () => {
    expect(artworkUrl('https://lh3.googleusercontent.com/abc', 240)).toBe(
      'https://lh3.googleusercontent.com/abc=w240-h240-l90-rj'
    );
  });

  it('меняет вариант ytimg в пределах того, что есть', () => {
    expect(artworkUrl(YT_VIDEO, 160)).toBe('https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
    expect(artworkUrl(YT_VIDEO, 560)).toBe('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
    expect(artworkUrl(YT_MAXRES, 240)).toBe('https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
  });

  it('держит query и webp-вариант ytimg', () => {
    const signed = 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg?sqp=abc&rs=xyz';
    expect(artworkUrl(signed, 160)).toBe(
      'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg?sqp=abc&rs=xyz'
    );
    const webp = 'https://i.ytimg.com/vi_webp/dQw4w9WgXcQ/maxresdefault.webp';
    expect(artworkUrl(webp, 160)).toBe('https://i.ytimg.com/vi_webp/dQw4w9WgXcQ/mqdefault.webp');
  });

  it('меняет суффикс sndcdn и не просит original', () => {
    expect(artworkUrl(SND_LARGE, 240)).toBe('https://i1.sndcdn.com/artworks-abc-t300x300.jpg');
    expect(artworkUrl(SND_500, 240)).toBe('https://i1.sndcdn.com/artworks-abc-t300x300.jpg');
    expect(artworkUrl(SND_ORIGINAL, 240)).toBe('https://i1.sndcdn.com/artworks-abc-t300x300.jpg');
    expect(artworkUrl(SND_500, 1440)).toBe('https://i1.sndcdn.com/artworks-abc-t500x500.jpg');
  });

  it('чужой url отдаёт как есть', () => {
    expect(artworkUrl('https://example.com/a.png', 240)).toBe('https://example.com/a.png');
  });

  it('пустой url это null', () => {
    expect(artworkUrl(null, 240)).toBeNull();
    expect(artworkUrl('', 240)).toBeNull();
  });

  it('потолок качества режет запрос', () => {
    expect(coverCapPx('t200x200')).toBe(200);
    expect(artworkUrl(GOOGLE_ORIGINAL, 560, coverCapPx('t300x300'))).toBe(
      'https://lh3.googleusercontent.com/abc=s300'
    );
    expect(artworkUrl(GOOGLE_ORIGINAL, 560, coverCapPx('t500x500'))).toBe(
      'https://lh3.googleusercontent.com/abc=s500'
    );
  });
});

describe('artworkMirrorUrls', () => {
  it('перебирает все четыре зеркала sndcdn', () => {
    expect(artworkMirrorUrls(SND_500)).toEqual([
      'https://i1.sndcdn.com/artworks-abc-t500x500.jpg',
      'https://i2.sndcdn.com/artworks-abc-t500x500.jpg',
      'https://i3.sndcdn.com/artworks-abc-t500x500.jpg',
      'https://i4.sndcdn.com/artworks-abc-t500x500.jpg',
    ]);
  });

  it('не трогает чужие ссылки и пустые значения', () => {
    expect(artworkMirrorUrls('https://example.com/a.png')).toEqual([]);
    expect(artworkMirrorUrls(null)).toEqual([]);
    expect(artworkMirrorUrls('')).toEqual([]);
  });
});

describe('artworkSrcSet', () => {
  it('даёт две ступени под dpr 1 и 2', () => {
    expect(artworkSrcSet(GOOGLE_BOX, 160)).toBe(
      'https://lh3.googleusercontent.com/abc=w240-h240-l90-rj 1x, https://lh3.googleusercontent.com/abc=w480-h480-l90-rj 2x'
    );
  });

  it('молчит, когда обе ступени совпали', () => {
    expect(artworkSrcSet(GOOGLE_AVATAR, 300, 120)).toBeUndefined();
  });

  it('молчит для чужого и локального url', () => {
    expect(artworkSrcSet('https://example.com/a.png', 160)).toBeUndefined();
    expect(artworkSrcSet('/home/u/cover.jpg', 160)).toBeUndefined();
  });
});

describe('artworkHeroUrl', () => {
  const hero = 'https://lh3.googleusercontent.com/abc=w544-h544-l90-rj';

  it('берёт размер из ответа, если его хватает под dpr 2', () => {
    expect(artworkHeroUrl(hero)).toBe(hero);
  });

  it('просит исходник, если в ответе маленькая картинка', () => {
    expect(artworkHeroUrl(GOOGLE_SQUARE)).toBe('https://yt3.googleusercontent.com/abc=s0');
    expect(artworkHeroUrl(GOOGLE_AVATAR)).toBe('https://yt3.ggpht.com/abc=s0');
  });

  it('исходник в ответе оставляет как есть', () => {
    expect(artworkHeroUrl(GOOGLE_ORIGINAL)).toBe('https://lh3.googleusercontent.com/abc=s0');
  });

  it('для остальных источников отдаёт максимальный размер', () => {
    expect(artworkHeroUrl(SND_500)).toBe('https://i1.sndcdn.com/artworks-abc-t500x500.jpg');
    expect(artworkHeroUrl(YT_VIDEO)).toBe('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
    expect(artworkHeroUrl('/home/u/cover.jpg')).toBe('/home/u/cover.jpg');
    expect(artworkHeroUrl(null)).toBeNull();
  });
});
