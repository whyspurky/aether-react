import { describe, expect, it } from 'vitest';
import { parseSections } from './recommend';

describe('parseSections', () => {
  it('читает trackIds из ответа get_recommendations и отбрасывает пустые полки', () => {
    const raw = [
      { id: 'wave', trackIds: [11, 12] },
      { id: 'same_artist', trackIds: [13] },
      { id: 'fresh', trackIds: [] },
      { id: 'unknown', trackIds: [14] },
    ];

    expect(parseSections(raw)).toEqual([
      { id: 'wave', trackIds: [11, 12] },
      { id: 'same_artist', trackIds: [13] },
    ]);
  });

  it('не падает на старом формате и мусоре', () => {
    expect(parseSections([{ id: 'wave', track_ids: [1] }, null, 'wave'])).toEqual([]);
    expect(parseSections(null)).toEqual([]);
  });
});
