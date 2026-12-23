import {
  classifyTrack,
  classifyTracks,
  genreLabel,
  parseTagList,
  planGroupParts,
  SPLIT_MAX_TAGS,
} from '../server/lib/genre-split.js';

describe('parseTagList', () => {
  test('splits on spaces and keeps quoted tags whole, in order', () => {
    expect(parseTagList('"deep house" groove "Drum & Bass" 2024')).toEqual(['deep house', 'groove', 'Drum & Bass', '2024']);
  });
  test.each([[''], [null], [undefined], [42], [['house']]])('%p gives no tags', (value) => {
    expect(parseTagList(value)).toEqual([]);
  });
  test('an unclosed quote does not swallow the rest', () => {
    expect(parseTagList('"deep house techno')).toEqual(['deep', 'house', 'techno']);
  });
});

describe('classifyTrack', () => {
  test('the genre field decides when it names a genre', () => {
    expect(classifyTrack({ genre: 'Deep House', tag_list: 'techno' })).toEqual({ slug: 'deep-house', family: 'house', via: 'genre' });
  });
  test('a family name is its own group', () => {
    expect(classifyTrack({ genre: 'Techno', tag_list: '' })).toEqual({ slug: 'techno', family: 'techno', via: 'genre' });
  });
  test('the first listed genre wins in a list', () => {
    expect(classifyTrack({ genre: 'Jazz / Hip-Hop' }).family).toBe('jazz');
  });
  test('falls back to tags when the genre field names nothing', () => {
    expect(classifyTrack({ genre: 'Free Download', tag_list: 'summer "drum and bass" techno' }))
      .toEqual({ slug: 'drum-and-bass', family: 'drum-and-bass', via: 'tag' });
  });
  test('tags are tried in the order written', () => {
    expect(classifyTrack({ genre: '', tag_list: 'techno "deep house"' }).family).toBe('techno');
    expect(classifyTrack({ genre: null, tag_list: '"deep house" techno' }).family).toBe('house');
  });
  test('a tag that only contains a genre word inside another word does not count', () => {
    expect(classifyTrack({ genre: '', tag_list: 'housewife popcorn' })).toEqual({ slug: null, family: null, via: null });
  });
  test.each([
    [{}],
    [null],
    [{ genre: '', tag_list: '' }],
    [{ genre: 'Free Download', tag_list: 'banger 2024 "my label"' }],
    [{ genre: 42, tag_list: ['house'] }],
  ])('%p is ungrouped', (track) => {
    expect(classifyTrack(track)).toEqual({ slug: null, family: null, via: null });
  });
  test('the title is never read', () => {
    expect(classifyTrack({ title: 'Deep House Mix', genre: '', tag_list: '' }).slug).toBeNull();
  });
  test('only the first tags are looked at', () => {
    const filler = Array.from({ length: SPLIT_MAX_TAGS }, (_, i) => `x${i}`).join(' ');
    expect(classifyTrack({ genre: '', tag_list: `${filler} techno` }).slug).toBeNull();
  });
});

describe('classifyTracks', () => {
  test('one row per track in order, with labels for what appears', () => {
    const { results, labels } = classifyTracks([
      { id: 1, genre: 'Deep House' },
      { id: 2, genre: 'nothing here' },
      { id: 3, genre: '', tag_list: 'dnb' },
    ]);
    expect(results).toEqual([
      { id: 1, slug: 'deep-house', family: 'house', via: 'genre' },
      { id: 2, slug: null, family: null, via: null },
      { id: 3, slug: 'drum-and-bass', family: 'drum-and-bass', via: 'tag' },
    ]);
    expect(labels).toEqual({
      'deep-house': genreLabel('deep-house'),
      house: genreLabel('house'),
      'drum-and-bass': genreLabel('drum-and-bass'),
    });
    expect(labels.house).toBe('House');
  });
});

describe('planGroupParts', () => {
  const ids = (n) => Array.from({ length: n }, (_, i) => i + 1);
  test('one playlist keeps the title', () => {
    expect(planGroupParts('Likes · House', ids(500))).toEqual([{ title: 'Likes · House', trackIds: ids(500) }]);
  });
  test('past 500 it becomes numbered parts that hold every id once', () => {
    const parts = planGroupParts('Likes · House', ids(1001));
    expect(parts.map((p) => p.title)).toEqual(['Likes · House (1/3)', 'Likes · House (2/3)', 'Likes · House (3/3)']);
    expect(parts.map((p) => p.trackIds.length)).toEqual([500, 500, 1]);
    expect(parts.flatMap((p) => p.trackIds)).toEqual(ids(1001));
  });
});
