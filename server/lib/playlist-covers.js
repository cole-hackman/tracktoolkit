/**
 * Cover tiles for a playlist that has no artwork of its own.
 *
 * SoundCloud shows such a playlist with its first track's artwork. The list
 * response (`/me/playlists?show_tracks=false`) carries no tracks, so the
 * tiles come from a second, small read per playlist: its first few tracks.
 * `GET /api/playlists/covers` does that lazily, only for the playlists a page
 * is showing, a bounded number at a time. It must never become a read of
 * whole track lists again (see the note in loadCachedPlaylists).
 */

/** A cover is a 2x2 grid, so four tracks are all that is ever read. */
export const PLAYLIST_COVER_TILES = 4;

/** Ids accepted by one call. One call is at most this many SoundCloud reads. */
export const PLAYLIST_COVERS_MAX_IDS = 20;

/** How long a playlist's tiles are remembered, per user, in memory. */
export const PLAYLIST_COVER_TTL_MS = 15 * 60 * 1000;

/**
 * `ids=1,2,3` → [1, 2, 3], or null when it is not 1 to PLAYLIST_COVERS_MAX_IDS
 * whole positive integers. Every id goes into a SoundCloud path, so nothing
 * here is parsed leniently: `parseInt("2/../me")` is 2.
 */
export function parseCoverIds(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 400) return null;
  const parts = raw.split(',');
  if (parts.length > PLAYLIST_COVERS_MAX_IDS) return null;
  const ids = [];
  for (const part of parts) {
    if (!/^[1-9]\d{0,15}$/.test(part)) return null;
    const id = Number(part);
    if (!Number.isSafeInteger(id)) return null;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function httpsUrl(value) {
  return typeof value === 'string' && value.startsWith('https://') ? value : null;
}

/**
 * The first tracks' artwork, in playlist order. A track with no artwork of
 * its own uses its uploader's avatar, as SoundCloud does. Tracks with neither
 * are skipped, so the result can be shorter than the track list.
 */
export function coverTilesFromTracks(tracks) {
  const tiles = [];
  for (const track of Array.isArray(tracks) ? tracks : []) {
    const url = httpsUrl(track?.artwork_url) ?? httpsUrl(track?.user?.avatar_url);
    if (url) tiles.push(url);
    if (tiles.length === PLAYLIST_COVER_TILES) break;
  }
  return tiles;
}

/** requestCache namespace: one entry per user, holding every cover read. */
export const PLAYLIST_COVERS_NAMESPACE = 'playlist-covers';

/**
 * A user's remembered covers: playlist id → tiles. Kept as ONE requestCache
 * entry per user, not one per playlist: that cache is capped at a few hundred
 * entries shared by everybody, and a library of artwork-less playlists would
 * otherwise push other users' likes and playlists out of it. Being in that
 * cache also means a disconnect or an account deletion clears it
 * (`invalidateUser`), and a playlist mutation does (`invalidatePlaylistState`).
 */
export function readCachedCovers(cache, userId, now = Date.now()) {
  const stored = cache.get(PLAYLIST_COVERS_NAMESPACE, userId, 'default');
  const fresh = new Map();
  if (stored instanceof Map) {
    for (const [id, entry] of stored) {
      if (entry && entry.expiresAt > now) fresh.set(id, entry);
    }
  }
  return fresh;
}

export function writeCachedCovers(cache, userId, covers) {
  cache.set(PLAYLIST_COVERS_NAMESPACE, userId, 'default', covers, PLAYLIST_COVER_TTL_MS);
}
