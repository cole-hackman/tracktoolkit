import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import {
  GENRE_FAMILIES,
  GENRE_TAXONOMY,
  canonicalizeGenre,
  genreFamilies,
  ruleToken,
  splitParts,
} from '../server/lib/genre-canon.js';
import { GENRE_FOCUS_SLUGS } from '../server/lib/genres.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(
  readFileSync(path.join(here, 'fixtures', 'genre-canon-cases.json'), 'utf8'),
);

describe('ruleToken', () => {
  test('lowercases, maps & to and, collapses punctuation, trims dashes', () => {
    expect(ruleToken('Drum & Bass')).toBe('drum-and-bass');
    expect(ruleToken('  --R&B / Soul-- ')).toBe('r-and-b-soul');
    expect(ruleToken('#DeepHouse!!')).toBe('deephouse');
    expect(ruleToken('house_music')).toBe('house-music');
  });
  test('keeps letters of every script and folds width and accents', () => {
    expect(ruleToken('Рэп')).toBe('рэп');
    expect(ruleToken('ロック')).toBe('ロック');
    expect(ruleToken('ＤＥＥＰ　ＨＯＵＳＥ')).toBe('deep-house');
    expect(ruleToken('electrónica')).toBe('electronica');
    expect(ruleToken('Straße')).toBe('strasse');
  });
  test('is empty for nothing, and idempotent', () => {
    for (const v of ['', null, undefined, '---', '🔥🔥']) expect(ruleToken(v)).toBe('');
    for (const v of ['Deep House 🔥', 'R&B / Soul', 'Рэп 2024']) {
      expect(ruleToken(ruleToken(v))).toBe(ruleToken(v));
    }
  });
});

describe('splitParts', () => {
  test('splits on list separators only', () => {
    expect(splitParts('House / Techno')).toEqual(['House', 'Techno']);
    expect(splitParts('pop, rock; jazz | folk')).toEqual(['pop', 'rock', 'jazz', 'folk']);
    expect(splitParts('hip-hop')).toEqual(['hip-hop']);
    expect(splitParts('Drum & Bass')).toEqual(['Drum & Bass']);
  });
});

describe('canonicalizeGenre and genreFamilies against the reference answers', () => {
  test('there are reference cases', () => {
    expect(cases.length).toBeGreaterThan(1000);
  });

  test('every case gives the reference label, multi flag and families', () => {
    const wrong = [];
    for (const c of cases) {
      const got = canonicalizeGenre(c.input);
      const fams = [...genreFamilies(c.input)].sort();
      if (got.slug !== c.slug || got.multi !== c.multi || fams.join() !== c.families.join()) {
        wrong.push({ input: c.input, want: [c.slug, c.multi, c.families], got: [got.slug, got.multi, fams] });
      }
    }
    expect(wrong.slice(0, 10)).toEqual([]);
  });
});

describe('canonicalizeGenre', () => {
  test('the most specific label wins and reports its family', () => {
    expect(canonicalizeGenre('Deep House')).toMatchObject({ slug: 'deep-house', family: 'house' });
    expect(canonicalizeGenre('Dance - House')).toMatchObject({ slug: 'house', family: 'house', multi: false });
    expect(canonicalizeGenre('Techno / House')).toMatchObject({ slug: 'techno', multi: true });
  });
  test('abstains on non-genres and on words that only contain a genre', () => {
    for (const v of ['', null, 'free download', 'housewife', 'technology', 'popcorn']) {
      expect(canonicalizeGenre(v)).toEqual({ slug: null, family: null, multi: false });
    }
  });
});

describe('genreFamilies', () => {
  test('counts broad labels, every list item, and both halves of a compound', () => {
    expect([...genreFamilies('Dance - House')].sort()).toEqual(['electronic', 'house']);
    expect([...genreFamilies('Pop/Rock')].sort()).toEqual(['pop', 'rock']);
    expect([...genreFamilies('Indie Pop')].sort()).toEqual(['indie', 'pop']);
    expect([...genreFamilies('Garage Rock')]).toEqual(['rock']);
  });
  test('a name that only looks like a family is not that family', () => {
    expect(genreFamilies('Witch House').has('house')).toBe(false);
    expect(genreFamilies('jungle terror').has('drum-and-bass')).toBe(false);
  });
});

describe('taxonomy table', () => {
  const { genres, needles, exact, also, notGenre } = GENRE_TAXONOMY;
  const bySlug = new Map(genres.map((g) => [g.slug, g]));

  test('slugs are unique and every parent is a top-level label', () => {
    expect(bySlug.size).toBe(genres.length);
    for (const g of genres) {
      if (g.parent === null) continue;
      expect(bySlug.has(g.parent)).toBe(true);
      expect(bySlug.get(g.parent).parent).toBeNull();
    }
  });

  test('every alias points at a known label and is in token form', () => {
    for (const [needle, slug] of [...Object.entries(needles), ...Object.entries(exact)]) {
      expect(bySlug.has(slug)).toBe(true);
      expect(ruleToken(needle)).toBe(needle);
    }
  });

  test('nothing is both an alias and a non-genre', () => {
    for (const n of notGenre) {
      expect(Object.hasOwn(needles, n) || Object.hasOwn(exact, n)).toBe(false);
    }
  });

  test('extra families are real families of a known alias', () => {
    for (const [needle, extra] of Object.entries(also)) {
      expect(Object.hasOwn(needles, needle)).toBe(true);
      for (const fam of extra) expect(GENRE_FAMILIES).toContain(fam);
    }
  });

  test('the focus options are exactly the families', () => {
    expect([...GENRE_FOCUS_SLUGS].sort()).toEqual([...GENRE_FAMILIES].sort());
  });
});
