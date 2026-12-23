/**
 * Genre focus options for growth discovery: the families of the genre
 * taxonomy (server/lib/genre-taxonomy.json), one option per family.
 *
 * KEEP IN SYNC with frontend-UI/src/lib/genres.ts (slug + label per entry);
 * tests/genre-list-parity.test.js fails if the two lists drift, and
 * tests/genre-canon.test.js fails if a slug here is not a family. What counts
 * as a match is decided by the taxonomy's aliases (genre-canon.js), never by
 * this list.
 */
import { genreFamilies } from './genre-canon.js';

export const GENRE_FOCUS_OPTIONS = [
  { slug: 'house', label: 'House' },
  { slug: 'techno', label: 'Techno' },
  { slug: 'ambient', label: 'Ambient' },
  { slug: 'hip-hop', label: 'Hip-hop' },
  { slug: 'drum-and-bass', label: 'Drum & bass' },
  { slug: 'dubstep', label: 'Dubstep' },
  { slug: 'trance', label: 'Trance' },
  { slug: 'jazz', label: 'Jazz' },
  { slug: 'classical', label: 'Classical' },
  { slug: 'electronic', label: 'Electronic' },
  { slug: 'indie', label: 'Indie' },
  { slug: 'pop', label: 'Pop' },
  { slug: 'r-b-soul', label: 'R&B / Soul' },
  { slug: 'metal', label: 'Metal' },
  { slug: 'folk', label: 'Folk' },
  { slug: 'uk-garage', label: 'UK garage' },
  { slug: 'hard-dance', label: 'Hard dance' },
  { slug: 'breaks', label: 'Breaks' },
  { slug: 'rock', label: 'Rock' },
  { slug: 'country', label: 'Country' },
  { slug: 'reggae', label: 'Reggae' },
  { slug: 'latin', label: 'Latin' },
  { slug: 'afro', label: 'Afro' },
  { slug: 'disco-funk', label: 'Disco / Funk' },
  { slug: 'world', label: 'World' },
  { slug: 'soundtrack', label: 'Soundtrack' },
  { slug: 'religious', label: 'Religious' },
  { slug: 'spoken-word', label: 'Spoken word' },
];

export const GENRE_FOCUS_SLUGS = GENRE_FOCUS_OPTIONS.map((o) => o.slug);

/**
 * lowercase, `&` -> "and", every run of non-alphanumerics -> a single `-`,
 * leading/trailing dashes trimmed. "Drum & Bass" -> "drum-and-bass".
 */
export function normalizeGenreToken(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function getGenreFocusOption(slug) {
  return GENRE_FOCUS_OPTIONS.find((o) => o.slug === slug) || null;
}

/**
 * The first token in the set that mentions the focus family, or null. A token
 * mentions a family when it carries one of the family's labels or aliases as
 * whole words: "deep-house" and "Dance - House" match "house"; "housewife"
 * and "witch house" do not. See genreFamilies in genre-canon.js.
 */
export function findGenreFocusMatch(genreSet, slug) {
  if (!getGenreFocusOption(slug) || !genreSet) return null;
  for (const raw of genreSet) {
    if (genreFamilies(raw).has(slug)) return raw;
  }
  return null;
}

export function matchesGenreFocus(genreSet, slug) {
  return findGenreFocusMatch(genreSet, slug) !== null;
}
