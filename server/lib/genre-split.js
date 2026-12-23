/**
 * Split by genre: which one group a track belongs to.
 *
 * The answer comes from what the uploader wrote, through the rule table in
 * genre-canon.js: the `genre` field first, then the tags in the order they
 * were written. A track whose text names no genre is ungrouped. Nothing is
 * guessed from the title, and a track is never put in two groups, so the
 * playlists the tool creates do not overlap.
 */
import { GENRE_TAXONOMY, canonicalizeGenre } from './genre-canon.js';

/** Tags looked at per track. Uploaders rarely write more; a cap bounds the work. */
export const SPLIT_MAX_TAGS = 30;

const LABELS = new Map(GENRE_TAXONOMY.genres.map((g) => [g.slug, g.label]));

/** The display name of a genre or family slug, or null for an unknown one. */
export function genreLabel(slug) {
  return LABELS.get(slug) ?? null;
}

/**
 * SoundCloud's `tag_list` as an array, in the order written: tags are
 * separated by spaces and a tag of several words is in double quotes
 * (`"deep house" groove`). Quotes are dropped; empty tags are skipped.
 */
export function parseTagList(tagList) {
  if (typeof tagList !== 'string' || !tagList) return [];
  const tags = [];
  for (const match of tagList.match(/"[^"]+"|\S+/g) || []) {
    const tag = match.replace(/"/g, '').trim();
    if (tag) tags.push(tag);
  }
  return tags;
}

const UNGROUPED = Object.freeze({ slug: null, family: null, via: null });

/**
 * `{ slug, family, via }` for one track: `via` is "genre" when the genre
 * field decided and "tag" when a tag did; all null when neither names a
 * genre.
 */
export function classifyTrack(track) {
  const fromGenre = typeof track?.genre === 'string' ? canonicalizeGenre(track.genre) : null;
  if (fromGenre?.slug) return { slug: fromGenre.slug, family: fromGenre.family, via: 'genre' };
  for (const tag of parseTagList(track?.tag_list).slice(0, SPLIT_MAX_TAGS)) {
    const fromTag = canonicalizeGenre(tag);
    if (fromTag.slug) return { slug: fromTag.slug, family: fromTag.family, via: 'tag' };
  }
  return { ...UNGROUPED };
}

/**
 * Classify many tracks. Returns one row per input, in order, and the label
 * of every slug and family that appears, so a page needs no table of its own.
 */
export function classifyTracks(tracks) {
  const labels = {};
  const results = tracks.map((track) => {
    const { slug, family, via } = classifyTrack(track);
    if (slug) labels[slug] = genreLabel(slug);
    if (family) labels[family] = genreLabel(family);
    return { id: track.id, slug, family, via };
  });
  return { results, labels };
}

/** Tracks one SoundCloud playlist holds at most. */
export const SPLIT_PLAYLIST_MAX = 500;

/**
 * The playlists one group becomes: one, or "<title> (i/n)" parts of at most
 * 500 tracks when it is larger.
 */
export function planGroupParts(title, trackIds, max = SPLIT_PLAYLIST_MAX) {
  const total = Math.max(1, Math.ceil(trackIds.length / max));
  const parts = [];
  for (let i = 0; i < total; i++) {
    parts.push({
      title: total > 1 ? `${title} (${i + 1}/${total})` : title,
      trackIds: trackIds.slice(i * max, (i + 1) * max),
    });
  }
  return parts;
}
