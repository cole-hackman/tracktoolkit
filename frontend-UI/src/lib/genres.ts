/**
 * Genre list shared by the genre-search suggestions and the growth tool's
 * "Genre focus" select.
 *
 * KEEP IN SYNC with server/lib/genres.js (slug + label, same order);
 * tests/genre-list-parity.test.js parses this file and fails on drift. The
 * options are the families of the server's genre taxonomy; what counts as a
 * match is decided there (server/lib/genre-canon.js).
 */
export interface GenreFocusOption {
  slug: string;
  label: string;
}

export const GENRE_FOCUS_OPTIONS: GenreFocusOption[] = [
  { slug: "house", label: "House" },
  { slug: "techno", label: "Techno" },
  { slug: "ambient", label: "Ambient" },
  { slug: "hip-hop", label: "Hip-hop" },
  { slug: "drum-and-bass", label: "Drum & bass" },
  { slug: "dubstep", label: "Dubstep" },
  { slug: "trance", label: "Trance" },
  { slug: "jazz", label: "Jazz" },
  { slug: "classical", label: "Classical" },
  { slug: "electronic", label: "Electronic" },
  { slug: "indie", label: "Indie" },
  { slug: "pop", label: "Pop" },
  { slug: "r-b-soul", label: "R&B / Soul" },
  { slug: "metal", label: "Metal" },
  { slug: "folk", label: "Folk" },
  { slug: "uk-garage", label: "UK garage" },
  { slug: "hard-dance", label: "Hard dance" },
  { slug: "breaks", label: "Breaks" },
  { slug: "rock", label: "Rock" },
  { slug: "country", label: "Country" },
  { slug: "reggae", label: "Reggae" },
  { slug: "latin", label: "Latin" },
  { slug: "afro", label: "Afro" },
  { slug: "disco-funk", label: "Disco / Funk" },
  { slug: "world", label: "World" },
  { slug: "soundtrack", label: "Soundtrack" },
  { slug: "religious", label: "Religious" },
  { slug: "spoken-word", label: "Spoken word" },
];

/**
 * Suggestion chips on the genre-search page: the first 15 options. Kept at
 * 15 so the growth tool's longer list does not crowd that page.
 */
const COMMON_GENRE_COUNT = 15;
export const COMMON_GENRES: string[] = GENRE_FOCUS_OPTIONS.slice(0, COMMON_GENRE_COUNT).map((o) => o.slug);

export function genreLabel(slug: string): string {
  return GENRE_FOCUS_OPTIONS.find((o) => o.slug === slug)?.label ?? slug;
}
