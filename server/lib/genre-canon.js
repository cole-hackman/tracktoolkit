/**
 * Maps a free-text genre string onto the genre taxonomy in
 * genre-taxonomy.json: about 200 labels in two levels, a family ("house")
 * and its subgenres ("deep-house").
 *
 * The table is plain data, edited by hand:
 *   needles  alias -> label, matched as whole words anywhere in the string
 *   exact    alias -> label, matched only as the whole string or a whole
 *            list item (short or ambiguous words: "acid", "club", "jungle")
 *   also     alias -> further families it counts toward in genreFamilies
 *   notGenre strings that are not a genre ("free download", "remix")
 * Aliases are stored in ruleToken() form. Add generic genre words only,
 * never an artist, label or event name.
 *
 * tests/genre-canon.test.js runs the reference cases in
 * tests/fixtures/genre-canon-cases.json; a change to the table or to the
 * rules below has to keep them, or change them on purpose.
 */
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const here = path.dirname(fileURLToPath(import.meta.url));

export const GENRE_TAXONOMY = JSON.parse(
  readFileSync(path.join(here, 'genre-taxonomy.json'), 'utf8'),
);

const BY_SLUG = new Map(GENRE_TAXONOMY.genres.map((g) => [g.slug, g]));
const NEEDLES = new Map(Object.entries(GENRE_TAXONOMY.needles));
const EXACT = new Map(Object.entries(GENRE_TAXONOMY.exact));
const ALSO = new Map(Object.entries(GENRE_TAXONOMY.also));
const NOT_GENRE = new Set(GENRE_TAXONOMY.notGenre);
const MAX_NEEDLE_WORDS = GENRE_TAXONOMY.maxNeedleWords;

/** Family slugs, in table order. */
export const GENRE_FAMILIES = GENRE_TAXONOMY.genres
  .filter((g) => g.parent === null)
  .map((g) => g.slug);

function familyOf(slug) {
  return BY_SLUG.get(slug).parent ?? slug;
}

/**
 * Width and compatibility forms folded, accents stripped, lowercased, `&` ->
 * "and", every run of characters that are not a letter or digit of any script
 * -> one dash, dashes trimmed. "Drum & Bass" -> "drum-and-bass"; a Cyrillic or
 * Japanese genre keeps its letters.
 */
export function ruleToken(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/ς/g, 'σ')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Split a multi-genre string on list separators (`/ , ; |`, bullets and
 * backslash). Hyphens and ampersands are part of genre names, not separators.
 */
export function splitParts(value) {
  return String(value ?? '')
    .split(/[/,;|•·\\]+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/** Left-to-right, longest alias first: [{ slug, needle, words, position }]. */
function scan(token) {
  const words = token.split('-');
  const hits = [];
  let i = 0;
  while (i < words.length) {
    let found = null;
    for (let n = Math.min(MAX_NEEDLE_WORDS, words.length - i); n >= 1; n -= 1) {
      const candidate = words.slice(i, i + n).join('-');
      const slug = NEEDLES.get(candidate);
      if (slug !== undefined) {
        found = { slug, needle: candidate, words: n, position: i };
        break;
      }
    }
    if (found) {
      hits.push(found);
      i += found.words;
    } else {
      i += 1;
    }
  }
  return hits;
}

/** The longest alias; between equally long ones, the earliest. */
function best(hits) {
  let top = null;
  for (const h of hits) {
    if (!top || h.words > top.words || (h.words === top.words && h.position < top.position)) top = h;
  }
  return top;
}

function partHits(part) {
  const token = ruleToken(part);
  if (!token || NOT_GENRE.has(token)) return null;
  const exact = EXACT.get(token);
  return exact !== undefined
    ? [{ slug: exact, needle: token, words: 99, position: 0 }]
    : scan(token);
}

const NONE = Object.freeze({ slug: null, family: null, multi: false });

/**
 * The one label a genre string stands for: `{ slug, family, multi }`, or all
 * null when it names no genre.
 *
 * 1. Empty, or listed as not a genre: none.
 * 2. The whole string is an alias: that label.
 * 3. Otherwise split on list separators and find the aliases in each part.
 * 4. If a specific genre is named anywhere, the broad labels (Electronic,
 *    Dance, Alternative, Indie) are ignored: "Dance - House" is House.
 * 5. The first part that still names something decides; inside it the
 *    longest alias wins ("deep house" beats "house").
 * `multi` is true when what remains names more than one family.
 */
export function canonicalizeGenre(raw) {
  const token = ruleToken(raw);
  if (!token || NOT_GENRE.has(token)) return { ...NONE };
  const whole = EXACT.get(token) ?? NEEDLES.get(token);
  if (whole !== undefined) return { slug: whole, family: familyOf(whole), multi: false };

  const parts = splitParts(raw);
  let perPart = (parts.length ? parts : [String(raw)]).map(partHits).filter(Boolean);
  if (perPart.some((hits) => hits.some((h) => !BY_SLUG.get(h.slug).umbrella))) {
    perPart = perPart.map((hits) => hits.filter((h) => !BY_SLUG.get(h.slug).umbrella));
  }
  let chosen = null;
  const families = new Set();
  for (const hits of perPart) {
    for (const h of hits) families.add(familyOf(h.slug));
    if (chosen === null) chosen = best(hits);
  }
  const multi = families.size > 1;
  if (chosen === null) return { slug: null, family: null, multi };
  return { slug: chosen.slug, family: familyOf(chosen.slug), multi };
}

/**
 * Every family a genre string mentions, as a Set of family slugs. Wider than
 * canonicalizeGenre on purpose, because the question is "does this mention
 * family X": broad labels count ("Dance - House" names House and Electronic),
 * every item of a list counts even when the whole string is itself an alias
 * ("Pop/Rock" names Pop and Rock), and a compound counts toward the family
 * named by its other half ("Indie Pop" also names Pop; see `also`).
 */
export function genreFamilies(raw) {
  const found = new Set();
  const token = ruleToken(raw);
  if (!token || NOT_GENRE.has(token)) return found;
  const hits = [];
  const whole = EXACT.get(token) ?? NEEDLES.get(token);
  const parts = splitParts(raw);
  if (whole !== undefined) hits.push({ slug: whole, needle: token });
  if (whole === undefined || parts.length > 1) {
    for (const part of parts.length ? parts : [String(raw)]) {
      const partial = partHits(part);
      if (partial) hits.push(...partial);
    }
  }
  for (const h of hits) {
    found.add(familyOf(h.slug));
    for (const extra of ALSO.get(h.needle) ?? []) found.add(extra);
  }
  return found;
}
