import { matchesGenreFocus, normalizeGenreToken } from '../server/lib/genres.js';

const m = (token, slug) => matchesGenreFocus(new Set([token]), slug);

describe('normalizeGenreToken', () => {
  test('lowercases, maps & to and, collapses punctuation, trims dashes', () => {
    expect(normalizeGenreToken('Drum & Bass')).toBe('drum-and-bass');
    expect(normalizeGenreToken('  --R&B / Soul-- ')).toBe('r-and-b-soul');
  });
  test('strips diacritics', () => {
    expect(normalizeGenreToken('electrónica')).toBe('electronica');
  });
});

describe('matchesGenreFocus', () => {
  test.each([
    ['housewife', 'house'],
    ['tech-house', 'techno'],
    ['trip-hop', 'hip-hop'],
    ['popcorn', 'pop'],
    ['jungle terror', 'drum-and-bass'],
    ['welcome to the jungle', 'drum-and-bass'],
  ])('%s does not match %s', (token, slug) => {
    expect(m(token, slug)).toBe(false);
  });

  test.each([
    ['deep-house', 'house'],
    ['deephouse', 'house'],
    ['techhouse', 'house'],
    ['housemusic', 'house'],
    ['psytrance', 'trance'],
    ['drumandbass', 'drum-and-bass'],
    ['drumnbass', 'drum-and-bass'],
    ['dnb', 'drum-and-bass'],
    ['junglist', 'drum-and-bass'],
    ['jungle-dnb', 'drum-and-bass'],
    ['metalcore', 'metal'],
    ['synthpop', 'pop'],
    ['kpop', 'pop'],
    ['hyperpop', 'pop'],
    ['brostep', 'dubstep'],
    ['neoclassical', 'classical'],
    ['indietronica', 'indie'],
    ['indietronica', 'electronic'],
    ['electrónica', 'electronic'],
    ['house party', 'house'],
    ['pop punk', 'pop'],
  ])('%s matches %s', (token, slug) => {
    expect(m(token, slug)).toBe(true);
  });

  test.each([
    ['ukg', 'uk-garage'],
    ['speed garage', 'uk-garage'],
    ['hardstyle', 'hard-dance'],
    ['breakbeat', 'breaks'],
    ['indie rock', 'rock'],
    ['country', 'country'],
    ['dancehall', 'reggae'],
    ['reggaeton', 'latin'],
    ['amapiano', 'afro'],
    ['nu disco', 'disco-funk'],
    ['bollywood', 'world'],
    ['film score', 'soundtrack'],
    ['gospel', 'religious'],
    ['podcast', 'spoken-word'],
  ])('%s matches the newer family %s', (token, slug) => {
    expect(m(token, slug)).toBe(true);
  });

  test.each([
    // a broad label next to a specific one counts for both
    ['dance - house', 'house'],
    ['dance - house', 'electronic'],
    // every item of a list counts
    ['pop/rock', 'pop'],
    ['pop/rock', 'rock'],
    ['techno / house', 'house'],
    // a compound counts toward the family of its other half
    ['indie pop', 'pop'],
    ['indie pop', 'indie'],
    ['latin house', 'latin'],
    // spellings the old alias list missed
    ['afrohouse', 'house'],
    ['hardtechno', 'techno'],
    ['liquid dnb', 'drum-and-bass'],
    ['riddim', 'dubstep'],
  ])('%s matches %s', (token, slug) => {
    expect(m(token, slug)).toBe(true);
  });

  test.each([
    ['witch house', 'house'],
    ['phonk house', 'house'],
    ['indie dance', 'indie'],
    ['garage rock', 'uk-garage'],
    ['free download', 'house'],
    ['technology', 'techno'],
  ])('%s does not match %s', (token, slug) => {
    expect(m(token, slug)).toBe(false);
  });

  test('an unknown focus slug, an empty set and a missing set match nothing', () => {
    expect(m('house', 'not-a-genre')).toBe(false);
    expect(matchesGenreFocus(new Set(), 'house')).toBe(false);
    expect(matchesGenreFocus(null, 'house')).toBe(false);
  });
});
