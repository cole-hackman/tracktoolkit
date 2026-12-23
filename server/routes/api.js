import express from 'express';
import { soundcloudClient, fetchWithTimeout } from '../lib/soundcloud-client.js';
import prisma from '../lib/prisma.js';
import { createUserLimiter, genreClassifyLimiter, genreSplitLimiter, heavyOperationRateLimiter, libraryReadRateLimiter, playlistCoversLimiter, sortCommitLimiter, trackStreamLimiter } from '../middleware/rateLimiter.js';
import { requireCanDownload } from '../middleware/download-access.js';
import { adminAuth } from '../middleware/adminAuth.js';
import { authenticateUser } from '../middleware/auth.js';
import { logOperation, startOperationTimer, extractClientInfo, instrumentRead } from '../lib/analytics.js';
import { markRunStart } from '../lib/run-info.js';
import { harvestTracks, harvestPlaylists } from '../lib/catalog.js';
import { piggybackEnrichment } from '../lib/enrichment.js';
import logger from '../lib/logger.js';
import { classifyScError, scErrorResponse, scErrorStatus, scItemErrorText, SC_ITEM_ERROR_TEXT, tagPlaylistReadFailure } from '../lib/sc-errors.js';
import {
  sleep,
  SC_WRITE_PACING_MS,
  SC_PLAYLIST_PACING_MS,
  SC_BULK_PACING_MS,
  SC_READ_CONCURRENCY,
  mapWithConcurrency,
} from '../lib/pacing.js';
import { runBulkDelete, summarizeBulk, createUserRunLock } from '../lib/bulk-write.js';
import { extractNumericId, normalizeResource, normalizeResourceV2, normalizeTrackForLibraryBrowser, normalizePlaylistForLibraryBrowser } from '../lib/normalize.js';
import { getCachedResolve, setCachedResolve, isShareableResolve } from '../lib/resolve-cache.js';
import {
  CACHE_TTL,
  getCachedUserPayload,
  loadCachedFollowings,
  loadCachedFollowers,
  loadCachedPlaylists,
  loadCachedMe,
  loadUserCollection,
  invalidateUserCollections,
  invalidatePlaylistState,
} from '../lib/social-cache.js';
import { safeError, safeErrorBrief, logFailure, rawErrorMessage, storedErrorText } from '../lib/safe-error.js';
import { GATE_ACTION_NAME, gateResultKey } from '../lib/gate-results.js';
import { downloadTrackIdFromUrl, isAllowedDownloadRedirectTarget, isAllowedDownloadUrl } from '../lib/download-utils.js';
import { cursorEndpoint, InvalidCursorError } from '../lib/sc-cursor.js';
import { buildDashboardSummary } from '../lib/dashboard-summary.js';
import { summarizeLibraryAudit } from '../lib/library-audit.js';
import { pagePlaylistsWithTracks } from '../lib/playlist-pages.js';
import {
  coverTilesFromTracks,
  parseCoverIds,
  readCachedCovers,
  writeCachedCovers,
  PLAYLIST_COVER_TILES,
  PLAYLIST_COVER_TTL_MS,
} from '../lib/playlist-covers.js';
import { comparePlaylists } from '../lib/playlist-compare.js';
import {
  duplicateTrackBetweenPlaylists,
  moveTrackBetweenPlaylists,
  readPlaylistForRewrite,
  findUncopiedSources,
  writeGrowingPrefix,
  assertAppendable,
  PlaylistReadIncompleteError,
  PlaylistTooLargeError,
  MAX_PLAYLIST_TRACKS,
} from '../lib/playlist-transfer.js';
import {
  parseKeywords,
  searchTracksInPlaylists,
  removeTrackIds,
  appendTrackIds,
} from '../lib/playlist-search.js';
import { requestCache } from '../lib/request-cache.js';
import { mergeIntoExisting, splitIntoChunks } from '../lib/merge-utils.js';
import {
  validatePlaylistId,
  validateResolve,
  validateMergePlaylists,
  validateUpdatePlaylist,
  validateGetPlaylist,
  validatePlaylistTrackTransfer,
  validateCreateFromLikes,
  validateLikesPagination,
  validateOffsetPagination,
  validateBatchResolve,
  validateActivities,
  validateBulkUnlike,
  validateBulkLike,
  validateDownloadLinks,
  validateGateResults,
  validateUserUrnParam,
  validateBulkUnfollow,
  validateBulkUnrepost,
  validateClonePlaylist,
  validateCloneFollowedPlaylists,
  validateCloneUserLikes,
  validateCreateFromFollowedLikes,
  validateFollowedUserLibraryPagination,
  validateFollowingUserId,
  validateTrackSearch,
  validateDeletePlaylist,
  validateEvent,
  validateLibraryAudit,
  validatePlaylistTrackSearch,
  validatePlaylistCovers,
  validateBulkRemovePlaylistTracks,
  validateBulkAddPlaylistTracks,
  validateSetlistMatch,
  validateSetlistPlaylist,
  validateSortApply,
  validateSortUnlike,
  validateTrackStream,
  validateGenreClassify,
  validateGenreSplit,
} from '../middleware/validation.js';
import { buildSetlistDescription, dedupeTracks } from '../lib/setlist.js';
import { classifyTracks, planGroupParts } from '../lib/genre-split.js';
import { planSortApply, sortOverflowTitle, SORT_DEFAULT_DESCRIPTION } from '../lib/sort-likes.js';
import { canonicalSoundCloudUrl, extractSecretToken, stripSecretToken } from '../lib/secret-link.js';
const router = express.Router();

// The domain moves with the Azure cutover (docs/internal/MIGRATION.md work item 4): the
// apex is canonical, and every soundcloudtoolkit.com host 301s to it via
// server/middleware/legacy-redirect.js.
const TRACK_TOOLKIT_PLAYLIST_SITE = 'tracktoolkit.com';

/**
 * Ceiling on the matches one keyword search returns.
 *
 * A one-letter term against fifty full playlists can match tens of thousands
 * of tracks; serialising and rendering that is a slow response and a slower
 * page, for a result nobody can act on — the bulk endpoints cap out at 200
 * tracks anyway. Over the cap the client is told to narrow the search rather
 * than handed a truncated list it thinks is complete.
 */
const MAX_SEARCH_MATCHES = 2000;
const TRACK_TOOLKIT_PLAYLIST_FOOTER = `Created using Track Toolkit. Try it for free ${TRACK_TOOLKIT_PLAYLIST_SITE}`;

/** Operation summary only; standard toolkit footer is appended for SoundCloud playlist descriptions. */
function playlistDescriptionWithToolkit(operationDescription) {
  const body = String(operationDescription ?? '').trim();
  return `${body}\n\n${TRACK_TOOLKIT_PLAYLIST_FOOTER}`;
}

/**
 * Whether a failed authenticated resolve is worth retrying against the public
 * endpoint. Rate limiting and timeouts are properties of the connection, not
 * of our credentials, so retrying them publicly just spends the budget twice
 * on the request that was already struggling.
 */
const OEMBED_TIMEOUT_MS = 4000;

function shouldRetryPublicly(error) {
  // Read through the helpers that cannot throw: `error` is whatever was thrown.
  const message = rawErrorMessage(error, '');
  if (safeErrorBrief(error).name === 'AbortError' || /abort/i.test(message)) return false;
  if (/\b429\b/.test(message)) return false;
  if (/\b5\d\d\b/.test(message)) return false;
  return true;
}

function sanitizeUrl(input = '') {
  let url = String(input).trim();
  if (!url) return '';
  // Add scheme if missing
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  try {
    const u = new URL(url);
    // Only allow soundcloud domains
    const host = u.hostname.toLowerCase();
    if (!/(^|\.)soundcloud\.com$/.test(host) && host !== 'on.soundcloud.com') return '';
    // Strip tracking params
    const toRemove = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'si'];
    toRemove.forEach((k) => u.searchParams.delete(k));
    return u.toString();
  } catch {
    return '';
  }
}

function nowIso() {
  return new Date().toISOString();
}

function isResolveV2(req) {
  const queryVersion = String(req.query?.v || '').trim();
  const headerVersion = String(req.get('x-resolve-version') || '').trim();
  return queryVersion === '2' || headerVersion === '2';
}

function getPlayableTrackIds(tracks = []) {
  const seen = new Set();
  const ids = [];
  for (const track of tracks) {
    const id = extractNumericId(track?.id || track?.urn);
    if (!id || track?.blocked_at || track?.streamable === false || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/** SoundCloud user id of whoever owns a track or playlist, or null. */
function ownerIdOf(item) {
  return extractNumericId(item?.user?.id ?? item?.user?.urn ?? item?.user_id ?? item?.user_urn);
}

/** A private track or playlist that belongs to someone other than `callerScId`. */
function isOthersPrivate(item, callerScId) {
  if (item?.sharing !== 'private') return false;
  const owner = ownerIdOf(item);
  return owner == null || Number(owner) !== Number(callerScId);
}

async function assertFollowedUser(req, targetUserId) {
  // Must go through the cache, not the raw client: this authorization check
  // runs before EVERY followed-library page fetch, and a raw call re-crawls
  // the whole followings list each time — 10+ SoundCloud round trips to
  // authorize a request that returns 50 items.
  const payload = await loadCachedFollowings(req);
  const followings = Array.isArray(payload?.collection) ? payload.collection : [];
  const followed = followings.find((user) => Number(user?.id) === Number(targetUserId));
  if (!followed) {
    const error = new Error('Followed user not found');
    error.status = 403;
    error.code = 'NOT_FOLLOWED';
    throw error;
  }
  return followed;
}


/**
 * GET /api/me
 * Get current user information
 */
router.get('/me', authenticateUser, instrumentRead('me'), async (req, res) => {
  try {
    const userInfo = await loadCachedMe(req);
    res.json(userInfo);
  } catch (error) {
    logger.error('Get me error:', safeError(error));
    res.status(500).json({ error: 'Failed to get user info' });
  }
});

router.get('/dashboard/summary', authenticateUser, instrumentRead('dashboard-summary'), async (req, res) => {
  try {
    // Shares the cache entry with GET /api/me — the dashboard load previously
    // fetched this profile twice.
    const me = await loadCachedMe(req);
    const userId = req.user.id;
    const likesCount = me?.public_favorites_count ?? me?.likes_count;

    const needsFollowers = !(typeof me?.followers_count === 'number' && me.followers_count > 0);
    const needsFollowings = !(typeof me?.followings_count === 'number' && me.followings_count > 0);
    const needsLikes = !(typeof likesCount === 'number' && likesCount > 0);
    const needsPlaylists = !(typeof me?.playlist_count === 'number' && me.playlist_count > 0);

    const [followers, followings, likes, playlists] = await Promise.all([
      needsFollowers
        ? getCachedUserPayload(
            'followers',
            userId,
            'default',
            async () => {
              const collection = await soundcloudClient.getFollowers(req.accessToken, req.refreshToken);
              return { collection, total: collection.length };
            },
            CACHE_TTL.followers,
          )
        : Promise.resolve(undefined),
      needsFollowings
        ? getCachedUserPayload(
            'followings',
            userId,
            'default',
            async () => {
              const collection = await soundcloudClient.getFollowings(req.accessToken, req.refreshToken);
              return { collection, total: collection.length };
            },
            CACHE_TTL.followings,
          )
        : Promise.resolve(undefined),
      needsLikes
        ? getCachedUserPayload(
            'likes',
            userId,
            'default',
            async () => {
              const collection = await soundcloudClient.paginate(
                '/me/likes/tracks',
                req.accessToken,
                req.refreshToken,
                200,
              ).catch(() => soundcloudClient.paginate(
                '/me/favorites',
                req.accessToken,
                req.refreshToken,
                200,
              ));
              return { collection, total_results: collection.length };
            },
            CACHE_TTL.likes,
          )
        : Promise.resolve(undefined),
      needsPlaylists
        ? getCachedUserPayload(
            'playlists',
            userId,
            // Same key as GET /api/playlists so a dashboard load warms the
            // playlists page and vice versa. These were 'default' and
            // 'limit=50&offset=0', which meant two entries for overlapping
            // data and no sharing between them.
            'default',
            async () => {
              const playlists = await soundcloudClient.getAllPlaylists(req.accessToken, req.refreshToken);
              const collection = playlists.map((p) => {
                const idNum = typeof p.id === 'string' ? parseInt(p.id, 10) : p.id;
                return { ...p, id: idNum, coverUrl: p.artwork_url || p.user?.avatar_url || '' };
              });
              return { collection, total: collection.length };
            },
            CACHE_TTL.playlists,
          )
        : Promise.resolve(undefined),
    ]);

    res.json(buildDashboardSummary({ me, followers, followings, likes, playlists }));
  } catch (error) {
    logger.error('Dashboard summary error:', safeError(error));
    res.status(500).json({ error: 'Failed to fetch dashboard summary' });
  }
});

router.get('/library/audit', authenticateUser, instrumentRead('library-audit'), libraryReadRateLimiter, validateLibraryAudit, async (req, res) => {
  try {
    const limit = req.query.limit ?? 20;
    const offset = req.query.offset ?? 0;
    // Auditing pulls every playlist's full track list, so it works a page at a
    // time. offset is what lets a user walk a library bigger than one page —
    // playlists 20-40, then 40-60, and so on. The page is a slice of the cached
    // full playlist list, not a SoundCloud offset query; see playlist-pages.js.
    const { playlists: fullPlaylists, failed, page } = await pagePlaylistsWithTracks(req, { limit, offset });

    harvestTracks(fullPlaylists.flatMap(p => (Array.isArray(p.tracks) ? p.tracks : [])));
    harvestPlaylists(fullPlaylists);
    const audit = summarizeLibraryAudit(fullPlaylists);
    audit.page = page;
    // Playlists whose read failed are named rather than dropped: an audit that
    // silently skipped three playlists reads as a clean bill of health.
    audit.failed = failed;
    logOperation({
      req,
      action: 'library-audit',
      itemCount: audit.summary.playlists,
      trackCount: audit.summary.tracks,
      status: 'success',
      playlistIds: audit.playlists.map(p => p.id).filter(id => id != null),
      // Flagged tracks only — the full library would blow the row cap
      trackIds: audit.playlists.flatMap(p => p.issues.map(i => i.trackId)).filter(id => id != null),
      metadata: {
        duplicates: audit.summary.duplicates,
        unavailable: audit.summary.unavailable,
      },
    });
    res.json(audit);
  } catch (error) {
    logger.error('Library audit error:', safeError(error));
    res.status(500).json({ error: 'Failed to audit library' });
  }
});

/**
 * Cover tiles for the caller's playlists that have no artwork of their own:
 * the artwork of each one's first four tracks, which the page draws as a 2x2
 * grid. Lazy and bounded on purpose (see lib/playlist-covers.js): only the ids
 * asked for, only playlists in the caller's own list, only those without
 * artwork, one small read each, remembered per user. A playlist whose read
 * fails is named in `failed` (the page keeps its placeholder and may ask
 * again); the first 429 stops the remaining reads and sets `rateLimited`.
 */
router.get('/playlists/covers', authenticateUser, validatePlaylistCovers, playlistCoversLimiter, async (req, res) => {
  try {
    const { collection } = await loadCachedPlaylists(req);
    const own = new Map((collection || []).map((p) => [Number(p.id), p]));
    const ids = parseCoverIds(req.query.ids) ?? [];
    const wanted = ids.filter((id) => own.has(id) && !own.get(id).artwork_url);

    const userId = req.user.id;
    const covers = {};
    const cached = readCachedCovers(requestCache, userId);
    const toRead = [];
    for (const id of wanted) {
      if (cached.has(id)) covers[id] = cached.get(id).tiles;
      else toRead.push(id);
    }

    const failed = [];
    const errors = [];
    const read = new Map();
    let rateLimited = false;
    await mapWithConcurrency(toRead, SC_READ_CONCURRENCY, async (id) => {
      if (rateLimited) {
        failed.push(id);
        return;
      }
      try {
        const tiles = coverTilesFromTracks(
          await soundcloudClient.getPlaylistFirstTracks(req.accessToken, req.refreshToken, id, PLAYLIST_COVER_TILES),
        );
        covers[id] = tiles;
        read.set(id, { tiles, expiresAt: Date.now() + PLAYLIST_COVER_TTL_MS });
      } catch (err) {
        if (err?.status === 429) rateLimited = true;
        failed.push(id);
        errors.push(err);
      }
    });

    if (read.size > 0) {
      // Read again before writing: a playlist mutation during the reads
      // cleared the entry, and what was cached before it must not come back.
      const current = readCachedCovers(requestCache, userId);
      for (const [id, entry] of read) current.set(id, entry);
      writeCachedCovers(requestCache, userId, current);
    }
    if (errors.length > 0) {
      logFailure('Playlist covers: reads failed', { failed: failed.length, total: toRead.length, rateLimited }, { first: errors[0] });
    }
    res.json({ covers, failed, rateLimited });
  } catch (error) {
    logger.error('Playlist covers error:', safeError(error));
    res.status(500).json({ error: 'Failed to load playlist covers' });
  }
});

/**
 * GET /api/playlists/search-tracks?q=&playlistId=&limit=&offset=
 *
 * Find tracks by keyword across playlist track lists. Comma-separated terms
 * are OR'd. Without playlistId it walks the library a page at a time (same
 * shape as the audit); with one it searches just that playlist.
 */
router.get('/playlists/search-tracks', authenticateUser, instrumentRead('playlist-keyword-search'), libraryReadRateLimiter, validatePlaylistTrackSearch, async (req, res) => {
  try {
    const keywords = parseKeywords(req.query.q);
    if (keywords.length === 0) {
      return res.status(400).json({ error: 'Enter at least one keyword' });
    }

    // `??` would keep an empty string here: validatePlaylistTrackSearch uses
    // checkFalsy, so `?playlistId=` skips validation entirely and arrives as
    // ''. `||` collapses that to "not scoped" instead of scoping the search to
    // a playlist id of ''.
    const singlePlaylistId = req.query.playlistId || null;
    const limit = req.query.limit ?? 20;
    const offset = req.query.offset ?? 0;

    let fullPlaylists;
    let failed = [];
    let page = null;

    if (singlePlaylistId !== null) {
      // Scoped to one playlist: no library listing, and no page — the client
      // has nothing to walk.
      try {
        fullPlaylists = [
          await soundcloudClient.getPlaylistWithTracks(req.accessToken, req.refreshToken, singlePlaylistId),
        ];
      } catch (error) {
        logger.warn('Keyword search playlist fetch failed:', { playlistId: singlePlaylistId, error: safeError(error) });
        fullPlaylists = [];
        failed = [{ id: singlePlaylistId, title: null }];
      }
    } else {
      // A slice of the cached full playlist list, with each playlist's tracks
      // fetched concurrently. See playlist-pages.js for why not an offset query.
      const paged = await pagePlaylistsWithTracks(req, { limit, offset });
      fullPlaylists = paged.playlists;
      failed = paged.failed;
      page = paged.page;
    }

    const { matches: allMatches, stats } = searchTracksInPlaylists(fullPlaylists, keywords);
    // stats keeps the true count; `matches` is what the client can act on.
    const capped = allMatches.length > MAX_SEARCH_MATCHES;
    const matches = capped ? allMatches.slice(0, MAX_SEARCH_MATCHES) : allMatches;
    // A search that could not read three playlists is not the same answer as
    // one that read them and found nothing; the client says so either way.
    stats.playlistsFailed = failed.length;

    logOperation({
      req,
      action: 'playlist-keyword-search',
      itemCount: stats.playlistsSearched,
      trackCount: stats.matchCount,
      status: 'success',
      playlistIds: fullPlaylists.map(p => p.id).filter(id => id != null),
      metadata: { keywords: keywords.length, scoped: singlePlaylistId !== null },
    });

    res.json({ keywords, matches, stats, failed, capped, page });
  } catch (error) {
    logger.error('Playlist keyword search error:', safeError(error));
    res.status(500).json({ error: 'Failed to search playlists' });
  }
});

/**
 * POST /api/playlists/tracks/bulk-remove
 * Body: { items: [{ playlistId, trackIds: [] }] }
 *
 * Removes tracks from playlists by PUTting each playlist's surviving track
 * list. Per-playlist status is returned so a partial failure is visible rather
 * than silent.
 */
router.post('/playlists/tracks/bulk-remove', authenticateUser, heavyOperationRateLimiter, validateBulkRemovePlaylistTracks, async (req, res) => {
  const elapsed = startOperationTimer();
  try {
    const { items } = req.body;

    // Phase 1 — read every playlist, concurrently. The reads are independent
    // of each other and of the writes, so the old read/write/sleep cycle paid
    // twenty round trips end to end before the second write even started, all
    // inside one held-open response.
    const prepared = await mapWithConcurrency(items, SC_READ_CONCURRENCY, async (item) => {
      const { playlistId, trackIds } = item;
      try {
        // Refuses rather than PUTting a list we only partly have — see
        // readPlaylistForRewrite. Removing one track from a short read would
        // silently delete every entry the read dropped.
        const { playlist, ids: currentIds } = await readPlaylistForRewrite(
          soundcloudClient, req.accessToken, req.refreshToken, playlistId,
        );
        const nextIds = removeTrackIds(currentIds, trackIds);
        return {
          playlistId,
          title: playlist.title ?? null,
          nextIds,
          removed: currentIds.length - nextIds.length,
        };
      } catch (error) {
        // A short read is already logged by readPlaylistForRewrite.
        if (!(error instanceof PlaylistReadIncompleteError)) {
          logger.warn('Bulk remove read failed for playlist:', { playlistId, error: safeError(error) });
        }
        return {
          playlistId,
          error: error instanceof PlaylistReadIncompleteError
            ? error.message
            : 'Could not update this playlist',
        };
      }
    });

    // Phase 2 — the writes, still sequential and still paced. Pacing exists so
    // a burst of playlist PUTs does not draw a 429, which means it belongs
    // BETWEEN writes: never after a row that was skipped or failed its read (no
    // request was made, so there is nothing to pace away from) and never after
    // the last one, where it only delays the response by 300ms per batch.
    const results = [];
    let removedTotal = 0;
    let wroteAny = false;

    for (const entry of prepared) {
      if (entry.error) {
        results.push({ playlistId: entry.playlistId, status: 'error', removed: 0, error: entry.error });
        continue;
      }

      if (entry.removed === 0) {
        results.push({
          playlistId: entry.playlistId,
          status: 'skipped',
          removed: 0,
          title: entry.title,
          message: 'None of those tracks are in this playlist any more',
        });
        continue;
      }

      if (wroteAny) await sleep(SC_WRITE_PACING_MS);
      // Set before the attempt, not after it: a PUT that failed still cost
      // SoundCloud a request, and a 429 is precisely when the next one should
      // wait.
      wroteAny = true;

      try {
        await soundcloudClient.addTracksToPlaylist(
          req.accessToken,
          req.refreshToken,
          entry.playlistId,
          entry.nextIds
        );

        removedTotal += entry.removed;
        results.push({
          playlistId: entry.playlistId,
          status: 'success',
          removed: entry.removed,
          remaining: entry.nextIds.length,
          title: entry.title,
        });
      } catch (error) {
        logger.warn('Bulk remove write failed for playlist:', { playlistId: entry.playlistId, error: safeError(error) });
        results.push({
          playlistId: entry.playlistId,
          status: 'error',
          removed: 0,
          error: 'Could not update this playlist',
        });
      }
    }

    invalidatePlaylistState(req.user.id);

    logOperation({
      req,
      action: 'playlist-bulk-remove-tracks',
      itemCount: items.length,
      trackCount: removedTotal,
      status: results.some(r => r.status === 'error') ? 'partial' : 'success',
      durationMs: elapsed(),
      playlistIds: items.map(i => i.playlistId),
      trackIds: items.flatMap(i => i.trackIds),
    });

    res.json({ results, removedTotal });
  } catch (error) {
    logger.error('Bulk remove playlist tracks error:', safeError(error));
    res.status(500).json({ error: 'Failed to remove tracks' });
  }
});

/**
 * POST /api/playlists/tracks/bulk-add
 * Body: { targetPlaylistId, trackIds: [] }
 *
 * Appends tracks to one existing playlist, skipping ones already there and
 * stopping at SoundCloud's 500-track ceiling.
 */
router.post('/playlists/tracks/bulk-add', authenticateUser, heavyOperationRateLimiter, validateBulkAddPlaylistTracks, async (req, res) => {
  const elapsed = startOperationTimer();
  try {
    const { targetPlaylistId, trackIds } = req.body;

    // Appending to a short read would drop whatever the read missed, so a
    // playlist we cannot fully see is refused outright.
    let target;
    let existingIds;
    try {
      ({ playlist: target, ids: existingIds } = await readPlaylistForRewrite(
        soundcloudClient, req.accessToken, req.refreshToken, targetPlaylistId,
      ));
    } catch (error) {
      if (error instanceof PlaylistReadIncompleteError) {
        return res.status(409).json({ error: error.message });
      }
      throw error;
    }
    const { nextIds, added, alreadyPresent, noRoom } = appendTrackIds(
      existingIds,
      trackIds,
      MAX_PLAYLIST_TRACKS
    );

    if (added.length === 0) {
      return res.json({
        targetPlaylistId,
        targetTitle: target.title ?? null,
        added: 0,
        alreadyPresent: alreadyPresent.length,
        noRoom: noRoom.length,
        total: existingIds.length,
        message: noRoom.length
          ? `Playlist is full (${MAX_PLAYLIST_TRACKS} tracks max)`
          : 'Every one of those tracks is already in this playlist',
      });
    }

    await soundcloudClient.addTracksToPlaylist(
      req.accessToken,
      req.refreshToken,
      targetPlaylistId,
      nextIds
    );

    invalidatePlaylistState(req.user.id);

    logOperation({
      req,
      action: 'playlist-bulk-add-tracks',
      itemCount: 1,
      trackCount: added.length,
      status: 'success',
      durationMs: elapsed(),
      playlistIds: [targetPlaylistId],
      trackIds: added,
    });

    res.json({
      targetPlaylistId,
      targetTitle: target.title ?? null,
      added: added.length,
      alreadyPresent: alreadyPresent.length,
      noRoom: noRoom.length,
      total: nextIds.length,
    });
  } catch (error) {
    logger.error('Bulk add playlist tracks error:', safeError(error));
    res.status(500).json({ error: 'Failed to add tracks' });
  }
});

router.post('/playlists/compare', authenticateUser, heavyOperationRateLimiter, async (req, res) => {
  try {
    const playlistAId = Number(req.body?.playlistAId);
    const playlistBId = Number(req.body?.playlistBId);
    if (!Number.isInteger(playlistAId) || playlistAId < 1 || !Number.isInteger(playlistBId) || playlistBId < 1) {
      return res.status(400).json({ error: 'playlistAId and playlistBId are required positive integers' });
    }
    if (playlistAId === playlistBId) {
      return res.status(400).json({ error: 'Choose two different playlists to compare' });
    }

    const [playlistA, playlistB] = await Promise.all([
      soundcloudClient.getPlaylistWithTracks(req.accessToken, req.refreshToken, playlistAId)
        .catch(tagPlaylistReadFailure(playlistAId)),
      soundcloudClient.getPlaylistWithTracks(req.accessToken, req.refreshToken, playlistBId)
        .catch(tagPlaylistReadFailure(playlistBId)),
    ]);

    harvestTracks([
      ...(Array.isArray(playlistA.tracks) ? playlistA.tracks : []),
      ...(Array.isArray(playlistB.tracks) ? playlistB.tracks : []),
    ]);
    harvestPlaylists([playlistA, playlistB]);
    const comparison = comparePlaylists(playlistA, playlistB);
    logOperation({
      req,
      action: 'playlist-compare',
      playlistIds: [playlistAId, playlistBId],
      itemCount: 2,
      trackCount: comparison.summary.playlistA.trackCount + comparison.summary.playlistB.trackCount,
      status: 'success',
      metadata: {
        commonTrackCount: comparison.summary.overlapCount,
        uniqueA: comparison.summary.uniqueToACount,
        uniqueB: comparison.summary.uniqueToBCount,
      },
    });
    res.json(comparison);
  } catch (error) {
    logger.error('Playlist compare error:', safeError(error));
    // Both reads are tagged, and the route writes nothing, so a 404 here always
    // names a playlist and a 502 is always read-only.
    const mapped = scErrorResponse(error, {
      readOnly: true,
      notFound: error?.scPlaylistId != null
        ? {
          status: 404,
          playlistId: error.scPlaylistId,
          error: 'One of these playlists no longer exists on SoundCloud. Your playlist list has been refreshed — pick again.',
        }
        : null,
    });
    if (mapped) {
      if (mapped.code === 'PLAYLIST_NOT_FOUND') invalidatePlaylistState(req.user.id);
      return res.status(mapped.status).json(mapped.body);
    }
    res.status(500).json({ error: 'Failed to compare playlists' });
  }
});

/**
 * GET /api/playlists
 * Get all of the user's playlists (fully paginated — see getAllPlaylists)
 */
router.get('/playlists', authenticateUser, instrumentRead('playlists'), async (req, res) => {
  try {
    // One definition, in social-cache.js: the paged tools slice this same
    // cached list rather than running their own query.
    const withCovers = await loadCachedPlaylists(req);
    res.json(withCovers);
  } catch (error) {
    logger.error('Get playlists error:', safeError(error));
    res.status(500).json({ error: 'Failed to get playlists' });
  }
});

/**
 * What to tell the user when SoundCloud refuses to resolve or read the source
 * playlist. Only for errors from those two steps (tagged `cloneSourceStep`).
 * 401/403 there means "not yours to read": without a secret token the fix is
 * to paste the secret link; with one, the link itself was refused. Never
 * answers 401, which the client treats as a dead session.
 */
function sourceRefusalResponse(err, { secretToken }) {
  const status = err?.status;
  if (status === 401 || status === 403) {
    return secretToken
      ? { status: 403, body: { code: 'SECRET_LINK_REFUSED', error: 'SoundCloud refused that secret link — it may have been reset by the owner.' } }
      : { status: 403, body: { code: 'PLAYLIST_PRIVATE', error: 'This playlist is private. Paste its secret link (it ends in /s-…).' } };
  }
  if (classifyScError(err) === 'not_found') {
    return secretToken
      ? { status: 404, body: { code: 'PLAYLIST_NOT_FOUND', error: 'SoundCloud could not open that secret link — the playlist may have been deleted, or the owner reset the link.' } }
      : { status: 404, body: { code: 'PLAYLIST_NOT_FOUND', error: 'Source playlist not found or private.' } };
  }
  return null;
}

/**
 * POST /api/playlists/clone
 * Clones another user's playlist to the current user's account
 */
router.post('/playlists/clone', authenticateUser, validateClonePlaylist, heavyOperationRateLimiter, markRunStart('clone'), async (req, res) => {
  // Set immediately BEFORE each create or PUT: a write that timed out or came
  // back 502 may still have landed, so this is what picks the 502 wording.
  let writeAttempted = false;
  // Errors from the resolve and source-read steps are tagged; only those can
  // mean "the source is gone". A 404 on a write is not that.
  const tagSourceStep = (err) => {
    if (err && typeof err === 'object') err.cloneSourceStep = true;
    throw err;
  };
  // Hoisted so the catch can tell "private, no link" from "link refused".
  let secretToken = null;
  try {
    const { url, title } = req.body;
    // A link from SoundCloud's share menu carries ref/p/c/si/utm_* tracking;
    // `canonical` drops the whole query, so none of it is sent to /resolve or
    // written into the description.
    const canonical = canonicalSoundCloudUrl(sanitizeUrl(url));
    // A private playlist shared by link carries `s-…`. It is a credential: it
    // goes to SoundCloud as `secret_token` and nowhere else, so everything we
    // store or publish uses `publicUrl`. A short link (on.soundcloud.com)
    // hides it until the resolve, so `secretToken` may be filled in below.
    secretToken = extractSecretToken(canonical);
    const isShortLink = canonical.startsWith('https://on.soundcloud.com/');

    // 1. Resolve URL
    let resource;
    try {
      resource = await soundcloudClient.resolveAny(req.accessToken, req.refreshToken, canonical);
    } catch (e) {
      if (String(e?.message).includes('401')) {
        resource = await soundcloudClient.resolvePublic(canonical).catch(tagSourceStep);
      } else {
        tagSourceStep(e);
      }
    }

    if (resource?.kind !== 'playlist') {
      return res.status(400).json({ error: 'URL must point to a playlist.' });
    }
    // Non-enumerable, set by the client from the resolve redirect: how a
    // short link's token reaches the playlist read without being logged.
    if (!secretToken && resource.secretToken) secretToken = resource.secretToken;
    // A short link to a secret playlist is itself a way in, so it is never
    // written into the copy: describe it by its public permalink instead.
    const publicUrl = isShortLink
      ? stripSecretToken(canonicalSoundCloudUrl(resource.permalink_url)) || 'a SoundCloud share link'
      : stripSecretToken(canonical);

    const sourceId = extractNumericId(resource.id || resource.urn);

    // 2. Fetch full playlist containing all tracks
    const playlist = await soundcloudClient.getPlaylistWithTracks(
      req.accessToken,
      req.refreshToken,
      sourceId,
      secretToken ? { secretToken } : undefined
    ).catch(tagSourceStep);

    // A copy of a private playlist must not be public: that would publish
    // something its owner chose to share only by link (or not at all).
    const cloneOptions = (secretToken || playlist.sharing === 'private') ? { sharing: 'private' } : null;

    const all = Array.isArray(playlist.tracks) ? playlist.tracks : [];
    const filtered = all.filter(t => t && !t.blocked_at && t.streamable !== false);
    // The catalog is ours, kept past the request; someone else's private
    // content does not go into it. A secret-link source is skipped whole
    // (its owner shared it by link, not with us), and otherwise private
    // tracks owned by somebody other than the caller are left out.
    if (!secretToken) {
      harvestTracks(all.filter((t) => !isOthersPrivate(t, req.user.soundcloudId)));
      if (!isOthersPrivate(playlist, req.user.soundcloudId)) harvestPlaylists([playlist]);
    }
    const trackIdsArray = filtered.map(t => t.id).filter(id => id != null);
    // Someone else's private tracks inside a shared playlist: readable to us
    // through the secret link, but SoundCloud may refuse them in a playlist
    // the caller owns. Tried first; dropped on a refusal (writeClonePlaylists).
    const excludable = new Set(
      filtered.filter((t) => isOthersPrivate(t, req.user.soundcloudId)).map((t) => t.id),
    );

    if (trackIdsArray.length === 0) {
      return res.status(400).json({ error: 'Playlist has no streamable tracks to clone.' });
    }

    const baseTitle = title || `Clone of ${playlist.title}`;

    // One writer for one part or many: every part goes through
    // createPlaylistFromTrackIds with the same `sharing`, so a private source
    // can never produce a public part on any path.
    writeAttempted = true;
    const { parts, skippedPrivate } = await writeClonePlaylists({
      accessToken: req.accessToken,
      refreshToken: req.refreshToken,
      trackIds: trackIdsArray,
      title: baseTitle,
      description: `Cloned from ${publicUrl}`,
      sharing: cloneOptions ? 'private' : undefined,
      excludable,
    });
    const split = parts.length > 1;
    const writtenIds = parts.flatMap((p) => p.trackIds);

    // Read the copies back: what SoundCloud kept, against what the source
    // holds (its track_count also counts entries the read could not show).
    const landed = await countLandedTracks(req.accessToken, req.refreshToken, parts);
    const sourceTracks = Number.isInteger(playlist.track_count) ? playlist.track_count : all.length;

    logOperation({
      req,
      action: 'clone',
      playlistIds: [sourceId, ...parts.map((p) => p.playlist.id)],
      trackIds: writtenIds,
      trackCount: writtenIds.length,
      status: split ? 'split' : 'success',
      metadata: {
        sourcePlaylistId: sourceId,
        ...(split ? { numPlaylistsCreated: parts.length } : { createdPlaylistId: parts[0].playlist.id }),
        sourceTracks,
        copiedTracks: landed,
        ...(skippedPrivate > 0 ? { skippedPrivate } : {}),
      },
    });
    invalidatePlaylistState(req.user.id);
    res.json({
      ...(split ? { playlists: parts.map((p) => p.playlist) } : { playlist: parts[0].playlist }),
      stats: {
        totalTracks: writtenIds.length,
        ...(split ? { numPlaylistsCreated: parts.length } : {}),
        ...(cloneOptions ? { private: true } : {}),
        sourceTracks,
        copiedTracks: landed ?? writtenIds.length,
        verified: landed != null,
        ...(skippedPrivate > 0 ? { skippedPrivate } : {}),
      },
    });
  } catch (error) {
    // A write that failed or timed out may still have landed; do not serve a
    // stale list while telling the user to go check it.
    if (writeAttempted) invalidatePlaylistState(req.user.id);
    logger.error('Clone playlist error:', safeError(error));
    // resolveAny/resolvePublic throw plain Errors ("Resolve error: 404") with
    // no status, so for those two steps it is read off the message. Every
    // other error is classified as it arrived, so a 404 on a write is not
    // mistaken for a missing source.
    let classified = error;
    if (error?.cloneSourceStep && error.status == null) {
      const fromMessage = /^Resolve (?:follow )?error: (\d{3})$/.exec(String(error.message));
      if (fromMessage) classified = { status: Number(fromMessage[1]) };
    }
    if (error?.cloneSourceStep) {
      const response = sourceRefusalResponse(classified, { secretToken });
      if (response) return res.status(response.status).json(response.body);
    }
    const partial = partialCreateResponse(error, { writeAttempted });
    if (partial) return res.status(partial.status).json(partial.body);
    const mapped = scErrorResponse(classified, { writeAttempted });
    if (mapped) return res.status(mapped.status).json(mapped.body);
    res.status(500).json({ error: 'Failed to clone playlist' });
  }
});

/**
 * POST /api/users/likes/clone
 * Copy every public like of a SoundCloud user the caller follows (or the
 * caller's own profile), pasted as a profile link, into playlists on the
 * caller's account. Splits at 500 tracks exactly like
 * likes-to-playlist, because it goes through the same createOrAppendTrackIds.
 */
router.post('/users/likes/clone', authenticateUser, validateCloneUserLikes, heavyOperationRateLimiter, async (req, res) => {
  let writeAttempted = false;
  const tagSourceStep = (err) => {
    if (err && typeof err === 'object') err.cloneSourceStep = true;
    throw err;
  };
  try {
    const cleaned = canonicalSoundCloudUrl(sanitizeUrl(req.body.url));

    let resource;
    try {
      resource = await soundcloudClient.resolveAny(req.accessToken, req.refreshToken, cleaned);
    } catch (e) {
      if (String(e?.message).includes('401')) {
        resource = await soundcloudClient.resolvePublic(cleaned).catch(tagSourceStep);
      } else {
        tagSourceStep(e);
      }
    }

    if (resource?.kind !== 'user') {
      return res.status(400).json({ error: 'URL must point to a SoundCloud profile.' });
    }
    const sourceUserId = extractNumericId(resource.id || resource.urn);
    if (!sourceUserId) {
      return res.status(400).json({ error: 'URL must point to a SoundCloud profile.' });
    }
    const sourceName = resource.username || 'SoundCloud user';

    // Same rule as the followed-library routes (STATE.md, decision kept by
    // Cole): this crawls another account, so it is limited to accounts the
    // caller follows. Your own profile needs no follow. Checked before the
    // crawl, so a refused request costs SoundCloud nothing past the resolve.
    if (Number(sourceUserId) !== Number(req.user.soundcloudId)) {
      await assertFollowedUser(req, sourceUserId);
    }

    const tracks = await soundcloudClient
      .getUserLikedTracks(req.accessToken, req.refreshToken, sourceUserId, 200)
      .catch(tagSourceStep);
    const fetchedTotal = tracks.length;
    // The crawl is bounded (pages and wall clock). A cut-short crawl is a
    // subset of the likes, so say so rather than present it as all of them.
    const truncated = Boolean(tracks.truncated);
    const trackIds = getPlayableTrackIds(tracks);
    harvestTracks(tracks.filter((t) => !isOthersPrivate(t, req.user.soundcloudId)));

    if (trackIds.length === 0) {
      return res.status(400).json({ error: 'No public streamable liked tracks were available to clone.' });
    }

    const title = req.body.title?.trim() || `${sourceName} Likes`;
    writeAttempted = true;
    const result = await createOrAppendTrackIds({
      accessToken: req.accessToken,
      refreshToken: req.refreshToken,
      trackIds,
      title,
      description: `Playlist created from ${sourceName}'s public liked tracks`,
    });

    logOperation({
      req,
      action: 'clone-user-likes',
      trackCount: trackIds.length,
      status: result.playlists && result.playlists.length > 1 ? 'split' : 'success',
      trackIds,
      playlistIds: result.playlists
        ? result.playlists.map((p) => p.id)
        : [result.playlist?.id].filter(Boolean),
      targetUserIds: [sourceUserId],
      metadata: { truncated },
    });
    invalidatePlaylistState(req.user.id);
    res.json({
      ...result,
      stats: {
        sourceUserId,
        sourceUsername: sourceName,
        fetchedTotal,
        acceptedTotal: trackIds.length,
        totalTracks: trackIds.length,
        numPlaylistsCreated: result.playlists ? result.playlists.length : 1,
        truncated,
      },
    });
  } catch (error) {
    if (error?.code === 'NOT_FOLLOWED') {
      return res.status(403).json({
        code: 'NOT_FOLLOWED',
        error: "You can only clone the likes of someone you follow. Follow them on SoundCloud, then try again.",
      });
    }
    if (writeAttempted) invalidatePlaylistState(req.user.id);
    logger.error('Clone user likes error:', safeError(error));
    let classified = error;
    if (error?.cloneSourceStep && error.status == null) {
      const fromMessage = /^Resolve (?:follow )?error: (\d{3})$/.exec(String(error.message));
      if (fromMessage) classified = { status: Number(fromMessage[1]) };
    }
    if (error?.cloneSourceStep && classifyScError(classified) === 'not_found') {
      return res.status(404).json({ code: 'USER_NOT_FOUND', error: 'That profile was not found.' });
    }
    const partial = partialCreateResponse(error, { writeAttempted });
    if (partial) return res.status(partial.status).json(partial.body);
    const mapped = scErrorResponse(classified, { writeAttempted });
    if (mapped) return res.status(mapped.status).json(mapped.body);
    res.status(500).json({ error: 'Failed to clone liked tracks' });
  }
});

/**
 * POST /api/playlists/transfer-track
 * Move or duplicate a single track to another playlist (user's own playlists only).
 * Body: { action: 'move' | 'duplicate', trackId, sourcePlaylistId, targetPlaylistId }
 */
router.post(
  '/playlists/transfer-track',
  authenticateUser,
  heavyOperationRateLimiter,
  validatePlaylistTrackTransfer,
  async (req, res) => {
    const { action, trackId, sourcePlaylistId, targetPlaylistId } = req.body;
    const client = soundcloudClient;

    try {
      if (action === 'duplicate') {
        const result = await duplicateTrackBetweenPlaylists({
          accessToken: req.accessToken,
          refreshToken: req.refreshToken,
          client,
          trackId,
          targetPlaylistId,
        });

        if (result.ok) {
          logOperation({
            userId: req.user.id,
            action: 'playlist-transfer',
            trackCount: result.noop ? 0 : 1,
            status: 'success',
            trackIds: [trackId],
            playlistIds: [targetPlaylistId],
            metadata: { kind: 'duplicate', noop: !!result.noop },
          });
          invalidatePlaylistState(req.user.id);
          return res.json(result);
        }

        return res.status(400).json(result);
      }

      if (action === 'move') {
        const result = await moveTrackBetweenPlaylists({
          accessToken: req.accessToken,
          refreshToken: req.refreshToken,
          client,
          trackId,
          sourcePlaylistId,
          targetPlaylistId,
        });

        if (result.ok) {
          logOperation({
            userId: req.user.id,
            action: 'playlist-transfer',
            trackCount: 1,
            status: 'success',
            trackIds: [trackId],
            playlistIds: [sourcePlaylistId, targetPlaylistId],
            metadata: { kind: 'move' },
          });
          invalidatePlaylistState(req.user.id);
          return res.json(result);
        }

        if (result.partial) {
          logOperation({
            userId: req.user.id,
            action: 'playlist-transfer',
            trackCount: 1,
            status: 'error',
            trackIds: [trackId],
            playlistIds: [sourcePlaylistId, targetPlaylistId],
            metadata: { kind: 'move', partial: true, stage: result.stage },
          });
          return res.json(result);
        }

        const status = result.error && result.error.includes('not in the source') ? 404 : 400;
        return res.status(status).json(result);
      }

      return res.status(400).json({ ok: false, error: 'Invalid action' });
    } catch (error) {
      // A short read is a refusal with a reason, not a failure: the same 409
      // bulk-add and PUT /playlists/:id return, so the client can show it.
      if (error instanceof PlaylistReadIncompleteError) {
        return res.status(409).json({ ok: false, error: error.message });
      }
      logger.error('Playlist transfer error:', safeError(error));
      res.status(500).json({ ok: false, error: 'Playlist transfer failed' });
    }
  }
);

/**
 * GET /api/playlists/:id
 * Return single playlist with tracks included
 */
router.get('/playlists/:id', authenticateUser, validateGetPlaylist, async (req, res) => {
  try {
    const id = req.params.id; // Already validated and converted to int by middleware
    // `?access=all` includes blocked tracks. Pages that write the list back
    // opt in so what they show matches what the server will compare against.
    const allAccess = req.query.access === 'all';
    const playlist = await soundcloudClient.getPlaylistWithTracks(
      req.accessToken,
      req.refreshToken,
      id,
      allAccess ? { allAccess: true } : undefined
    );
    harvestTracks(Array.isArray(playlist.tracks) ? playlist.tracks : []);
    harvestPlaylists([playlist]);
    res.json(playlist);
  } catch (error) {
    logger.error('Get playlist with tracks error:', safeError(error));
    const kind = classifyScError(error);
    if (kind === 'not_found') {
      // The cached list still names a playlist SoundCloud no longer has.
      // Drop it so the list the client refetches stops offering it.
      invalidatePlaylistState(req.user.id);
      return res.status(404).json({
        code: 'PLAYLIST_NOT_FOUND',
        error: 'This playlist no longer exists on SoundCloud.',
      });
    }
    if (kind === 'upstream_unavailable') {
      return res.status(502).json({
        code: 'SOUNDCLOUD_UNAVAILABLE',
        error: 'SoundCloud is having trouble right now. Try again in a minute.',
      });
    }
    res.status(500).json({ error: 'Failed to get playlist' });
  }
});

/**
 * PUT /api/playlists/:id
 * Update playlist order/title by sending full track list
 * Body: { tracks: number[]; remove?: number[]; title?: string }
 *
 * `remove` is the ids the client is deliberately taking out. A track may leave
 * the playlist only if the client named it, so after the guarded all-access
 * read the write is refused with 409 when:
 *   - the read is short of track_count:
 *     { code: 'PLAYLIST_READ_INCOMPLETE', error, seen, expected }
 *   - the server read more copies of an id than `tracks` carries and the id is
 *     not in `remove` (counts matter, so a dropped duplicate copy is refused):
 *     { code: 'PLAYLIST_OUT_OF_SYNC', error, undeclared }
 * Ids in `tracks` the server did not read are appends; ids in `remove` it did
 * not read are ignored. An id in both lists is a 400.
 */
router.put('/playlists/:id', authenticateUser, validateUpdatePlaylist, async (req, res) => {
  try {
    const id = req.params.id; // Already validated and converted to int by middleware
    const { title } = req.body || {};
    const toId = (v) => (typeof v === 'string' ? parseInt(v, 10) : v);
    const tracks = (req.body?.tracks || []).map(toId);
    const remove = (req.body?.remove || []).map(toId);

    // The client sends a full replacement list it derived from its own read of
    // this playlist. If OUR read comes back short of the playlist's own
    // track_count, the client's almost certainly did too — and PUTting that
    // list would permanently delete whatever both reads dropped. Refuse
    // instead; the read costs one round trip and the write is irreversible.
    let serverIds;
    try {
      ({ ids: serverIds } = await readPlaylistForRewrite(
        soundcloudClient, req.accessToken, req.refreshToken, id,
      ));
    } catch (error) {
      if (error instanceof PlaylistReadIncompleteError) {
        return res.status(409).json({
          code: 'PLAYLIST_READ_INCOMPLETE',
          error: error.message,
          seen: error.seen,
          expected: error.expected,
        });
      }
      throw error;
    }

    // A track may only leave the playlist if the client named it. Anything the
    // server read that is in neither list is something this client never saw
    // (it changed on SoundCloud, or the page's read was narrower than ours),
    // and writing the list back would delete it. Ids in `tracks` the server
    // did not read are appends; ids in `remove` it did not read are ignored.
    // Count-aware: a playlist can hold the same track twice, and writing back
    // one copy would delete the other.
    const removeSet = new Set(remove);
    const clientCounts = new Map();
    for (const trackId of tracks) clientCounts.set(trackId, (clientCounts.get(trackId) || 0) + 1);
    const serverCounts = new Map();
    for (const trackId of serverIds) serverCounts.set(trackId, (serverCounts.get(trackId) || 0) + 1);
    let undeclared = 0;
    for (const [trackId, serverCount] of serverCounts) {
      if (removeSet.has(trackId)) continue;
      undeclared += Math.max(0, serverCount - (clientCounts.get(trackId) || 0));
    }
    if (undeclared > 0) {
      return res.status(409).json({
        code: 'PLAYLIST_OUT_OF_SYNC',
        error: `This playlist has ${undeclared} track${undeclared === 1 ? '' : 's'} this page didn't load (it may have changed on SoundCloud). Reload and try again. Nothing was changed.`,
        undeclared,
      });
    }

    // Reuse addTracksToPlaylist to overwrite order by sending full list
    const updated = await soundcloudClient.addTracksToPlaylist(
      req.accessToken,
      req.refreshToken,
      id,
      tracks
    );

    // Optionally update title if provided and different
    if (title && title !== updated.title) {
      try {
        await soundcloudClient.addTracksToPlaylist(
          req.accessToken,
          req.refreshToken,
          id,
          tracks
        );
      } catch {}
    }

    invalidatePlaylistState(req.user.id);
    res.json(updated);
  } catch (error) {
    logger.error('Update playlist error:', safeError(error));
    res.status(500).json({ error: 'Failed to update playlist' });
  }
});

/**
 * GET /api/likes
 * Get user's liked tracks
 */
router.get('/likes', authenticateUser, instrumentRead('likes'), async (req, res) => {
  try {
    const payload = await loadUserCollection(
      req,
      'likes',
      async () => {
        const items = await soundcloudClient.paginate(
          '/me/likes/tracks',
          req.accessToken,
          req.refreshToken,
          200
        ).catch(() => soundcloudClient.paginate(
          '/me/favorites',
          req.accessToken,
          req.refreshToken,
          200
        ));
        harvestTracks(items);
        return items;
      },
      // `truncated` rides along from paginate() when the crawl hit its page or
      // time budget; loadUserCollection surfaces it so the client can say
      // "showing N of more" rather than presenting a partial library as whole.
      (items) => ({ collection: items, total_results: items.length }),
    );
    res.json(payload);
  } catch (error) {
    logger.error('Get likes error:', safeError(error));
    res.status(500).json({ error: 'Failed to get likes' });
  }
});

/**
 * GET /api/likes/playlists
 * Playlists the user has liked: other people's, so never in GET /api/playlists.
 * Same row shape as that route (numeric id, coverUrl), without tracks; a page
 * that wants the tracks reads GET /api/playlists/:id.
 */
router.get('/likes/playlists', authenticateUser, instrumentRead('liked-playlists'), async (req, res) => {
  try {
    const payload = await getCachedUserPayload(
      'liked-playlists',
      req.user.id,
      'default',
      async () => {
        // show_tracks defaults to true and would embed every track of every
        // playlist in the list (see getAllPlaylists).
        const items = await soundcloudClient.paginate(
          '/me/likes/playlists',
          req.accessToken,
          req.refreshToken,
          200,
          { extraParams: { show_tracks: 'false' } }
        );
        const collection = items
          .map((item) => item?.playlist ?? item)
          .filter((p) => p && p.id != null)
          .map((p) => {
            const idNum = typeof p.id === 'string' ? parseInt(p.id, 10) : p.id;
            return { ...p, id: idNum, coverUrl: p.artwork_url || p.user?.avatar_url || '' };
          });
        // paginate() marks a crawl that stopped at its page or time budget;
        // the page says the list is partial rather than exporting it as whole.
        return { collection, total: collection.length, truncated: items?.truncated === true };
      },
      CACHE_TTL.playlists
    );
    // A partial list is answered once, not kept: the next request crawls again.
    if (payload.truncated) requestCache.invalidateNamespaceForUser('liked-playlists', req.user.id);
    res.json(payload);
  } catch (error) {
    logger.error('Get liked playlists error:', safeError(error));
    res.status(500).json({ error: 'Failed to get liked playlists' });
  }
});

/**
 * GET /api/likes/paged
 * Returns one page of likes with cursor-based pagination
 * Query: limit (default 50), next (optional next_href from previous page)
 */
/**
 * Cursor-paged reads of the authenticated user's own collections.
 *
 * These exist so a browse tool can paint its first rows after ONE round trip
 * instead of waiting out a full crawl. `next` is the opaque next_href from the
 * previous page, and it may only continue this same collection — host, path
 * and parameters are checked by cursorEndpoint (lib/sc-cursor.js).
 */
const PAGED_COLLECTIONS = {
  likes: { endpoint: '/me/likes/tracks', harvest: true },
  followings: { endpoint: '/me/followings', harvest: false },
  followers: { endpoint: '/me/followers', harvest: false },
};

function pagedCollectionHandler(name) {
  const { endpoint: baseEndpoint, harvest } = PAGED_COLLECTIONS[name];
  return async (req, res) => {
    try {
      const { limit = 50, next } = req.query;
      let endpoint;
      if (next) {
        try {
          endpoint = cursorEndpoint(next, baseEndpoint);
        } catch {
          return res.status(400).json({ error: 'Invalid next cursor' });
        }
      } else {
        const params = new URLSearchParams({
          limit: String(parseInt(limit)),
          linked_partitioning: '1',
        });
        endpoint = `${baseEndpoint}?${params.toString()}`;
      }

      const page = await soundcloudClient.scRequest(endpoint, req.accessToken, req.refreshToken);
      const collection = Array.isArray(page.collection) ? page.collection : [];
      if (harvest) harvestTracks(collection);
      res.json({
        collection,
        next_href: page.next_href || null,
        total: page.total_results || undefined,
      });
    } catch (error) {
      logger.error(`Get ${name} paged error:`, safeError(error));
      res.status(500).json({ error: `Failed to get ${name} page` });
    }
  };
}

router.get('/likes/paged', authenticateUser, instrumentRead('likes-paged'), validateLikesPagination, pagedCollectionHandler('likes'));
router.get('/followings/paged', authenticateUser, instrumentRead('followings-paged'), validateLikesPagination, pagedCollectionHandler('followings'));
router.get('/followers/paged', authenticateUser, instrumentRead('followers-paged'), validateLikesPagination, pagedCollectionHandler('followers'));

/**
 * GET /api/reposts/paged
 * Offset-paged, not cursor-paged: reposts are assembled from two separate
 * SoundCloud crawls (tracks + playlists) merged and sorted, so there is no
 * upstream cursor to hand back. The first request pays the crawl once and the
 * snapshot tier serves every page after it.
 * Query: limit (default 50), offset (default 0)
 */
router.get('/reposts/paged', authenticateUser, instrumentRead('reposts-paged'), validateOffsetPagination, async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit ?? 50, 10) || 50, 1), 200);
    const offset = Math.max(parseInt(req.query.offset ?? 0, 10) || 0, 0);

    const payload = await loadUserCollection(
      req,
      'reposts',
      () => soundcloudClient.getReposts(req.accessToken, req.refreshToken),
      (reposts) => ({ collection: reposts, total_results: reposts.length }),
    );

    const all = Array.isArray(payload.collection) ? payload.collection : [];
    const slice = all.slice(offset, offset + limit);
    res.json({
      collection: slice,
      total: all.length,
      offset,
      limit,
      has_more: offset + slice.length < all.length,
      stale: payload.stale === true,
      truncated: payload.truncated === true,
    });
  } catch (error) {
    logger.error('Get reposts paged error:', safeError(error));
    res.status(500).json({ error: 'Failed to get reposts page' });
  }
});

/**
 * User-facing text for one failed source delete after a merge. Fixed phrases
 * only: never `err.message`, which says whatever the thrower wrote.
 */
function mergeDeleteErrorText(err) {
  switch (classifyScError(err)) {
    case 'not_found': return 'Playlist not found on SoundCloud';
    case 'rate_limited': return 'SoundCloud rate limit reached — try again later';
    case 'upstream_unavailable': return 'SoundCloud did not respond — try again later';
    default: return 'Delete failed';
  }
}

/**
 * The HTTP status a failed resolve attempt carries, or null. resolveAny and
 * resolvePublic throw plain Errors ("Resolve error: 404") with no `status`,
 * so it is read off that exact message and nothing else is taken from the
 * text. Null means no status at all: a failed token refresh, a database
 * error on the token save, the network, a body that is not JSON, or
 * something that is not an error. Cannot throw.
 */
function resolveFailureStatus(err) {
  const status = scErrorStatus(err);
  if (Number.isInteger(status)) return status;
  const fromMessage = /^Resolve (?:follow )?error: (\d{3})$/.exec(rawErrorMessage(err, ''));
  return fromMessage ? Number(fromMessage[1]) : null;
}

/**
 * The phrase a failed resolve attempt picks, or null when it picks none:
 * there is no status, or the status has no phrase (400, 410, 500).
 *
 * @returns {'not_found'|'refused'|'rate_limited'|'upstream_unavailable'|null}
 */
function resolveFailureKind(err) {
  const status = resolveFailureStatus(err);
  if (status === 404) return 'not_found';
  if (status === 401 || status === 403) return 'refused';
  return classifyScError(err) ?? classifyScError({ status });
}

const RESOLVE_FAILURE_TEXT = {
  ...SC_ITEM_ERROR_TEXT,
  not_found: 'Not found on SoundCloud, or private',
  refused: 'SoundCloud refused this link. It may be private',
};

/**
 * User-facing text for one failed URL in a batch resolve. Fixed phrases only.
 *
 * A link can fail twice: with the user's token (`firstErr`), then without one
 * (`publicErr`, when a public retry was made and failed too). The phrase comes
 * from the first failure when it picks one (`resolveFailureKind`), because
 * that is the attempt that could see the link. When it picks none, the public
 * attempt may only add what it can actually know: not found, rate limited, no
 * answer. "Refused" without credentials means only that the link needs some,
 * so it is not repeated as if it were a finding; the item then says no more
 * than that it failed.
 */
function batchResolveErrorText(firstErr, publicErr = null) {
  let kind = resolveFailureKind(firstErr);
  if (!kind && publicErr) {
    const publicKind = resolveFailureKind(publicErr);
    if (publicKind !== 'refused') kind = publicKind;
  }
  return RESOLVE_FAILURE_TEXT[kind] ?? 'Resolve failed';
}

/**
 * POST /api/resolve
 * Resolve a SoundCloud URL
 */
async function handleResolve(req, res) {
  try {
    const useV2 = isResolveV2(req);
    const rawUrl = req.method === 'GET' ? req.query?.url : req.body?.url;
    // Validation middleware already checked the URL format
    const cleaned = sanitizeUrl(rawUrl);
    if (!cleaned) return res.status(400).json({ error: 'Invalid SoundCloud URL' });

    const cachedEntry = getCachedResolve(cleaned);
    if (cachedEntry) {
      const cached = cachedEntry.v1;
      logOperation({
        userId: req.user.id,
        action: 'resolve',
        status: 'success',
        trackIds: cached?.type === 'track' && cached.id != null ? [cached.id] : undefined,
        playlistIds: cached?.type === 'playlist' && cached.id != null ? [cached.id] : undefined,
        metadata: { resolvedType: cached?.type ?? 'unknown', cached: true },
      });
      if (!useV2) return res.json(cached);
      return res.json({
        // The v2 payload stored at write time. Running normalizeResourceV2 on
        // the v1 object here would fall through its heuristics and label every
        // track and playlist `user` (v1 has `type`, not `kind`).
        data: cachedEntry.v2 || cached,
        meta: {
          version: '2',
          source_url: cleaned,
          resolved_at: nowIso(),
          cached: true,
          resolver_path: 'cache'
        }
      });
    }

    let resource;
    let resolverPath = 'oauth';
    try {
      resource = await soundcloudClient.resolveAny(req.accessToken, req.refreshToken, cleaned);
    } catch (e) {
      const msg = String(e?.message || '').toLowerCase();
      // If token is invalid/expired, try public resolve for public resources
      if (msg.includes('invalid_grant') || msg.includes('401')) {
        try {
          resource = await soundcloudClient.resolvePublic(cleaned);
          resolverPath = 'public_fallback';
        } catch (e2) {
          // bubble up original auth error context
          throw e;
        }
      } else {
        throw e;
      }
    }
    const normalized = normalizeResource(resource);
    if (!normalized) return res.status(422).json({ error: 'Unsupported or unknown resource' });
    if (normalized.type === 'track') harvestTracks([resource]);
    else if (normalized.type === 'playlist') {
      harvestPlaylists([resource]);
      harvestTracks(Array.isArray(resource.tracks) ? resource.tracks : []);
    }

    // Optional oEmbed supplement (best effort)
    try {
      // fetchWithTimeout, not bare fetch: this is a third-party call in the hot
      // path of /resolve, and the surrounding try/catch handles rejection but
      // not hanging — without an AbortController a stuck oEmbed holds the
      // whole response open. Short deadline; the supplement is best-effort.
      const oembedRes = await fetchWithTimeout(
        `https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(cleaned)}`,
        {},
        OEMBED_TIMEOUT_MS,
      );
      if (oembedRes.ok) {
        const oem = await oembedRes.json();
        if (normalized.type === 'track' || normalized.type === 'playlist') {
          normalized.artwork_url = normalized.artwork_url || oem.thumbnail_url;
        } else if (normalized.type === 'user') {
          normalized.avatar_url = normalized.avatar_url || oem.thumbnail_url;
        }
      }
    } catch {}

    const normalizedV2 = normalizeResourceV2(resource);
    // The cache is shared by every user and keyed by URL alone, so only what
    // anyone could resolve goes in. A private track or playlist resolved with
    // this user's token must not be served to the next caller from memory.
    if (isShareableResolve(resource)) {
      setCachedResolve(cleaned, { v1: normalized, v2: normalizedV2 });
    }
    if (!useV2) {
      res.json(normalized);
    } else {
      res.json({
        data: normalizedV2,
        meta: {
          version: '2',
          source_url: cleaned,
          resolved_at: nowIso(),
          cached: false,
          resolver_path: resolverPath
        }
      });
    }
    logOperation({
      userId: req.user.id,
      action: 'resolve',
      status: 'success',
      trackIds: normalized.type === 'track' && normalized.id != null ? [normalized.id] : undefined,
      playlistIds: normalized.type === 'playlist' && normalized.id != null ? [normalized.id] : undefined,
      metadata: { resolvedType: normalized.type ?? 'unknown', cached: false },
    });
  } catch (error) {
    logger.error('Resolve error:', safeError(error));
    const msg = String(error?.message || '').toLowerCase();
    if (msg.includes('invalid_grant')) return res.status(401).json({ error: 'Session expired. Please log in again.' });
    if (msg.includes('401')) return res.status(401).json({ error: 'Unauthorized to resolve this URL. Sign in and try again.' });
    if (msg.includes('404')) return res.status(404).json({ error: 'Resource not found or private.' });
    res.status(500).json({ error: 'Failed to resolve URL' });
  }
}

router.post('/resolve', authenticateUser, heavyOperationRateLimiter, validateResolve, handleResolve);
router.get('/resolve', authenticateUser, heavyOperationRateLimiter, validateResolve, handleResolve);

/**
 * GET /api/proxy-download
 * Proxy a download request to SoundCloud to verify auth and get the final link
 */
router.get('/proxy-download', authenticateUser, async (req, res) => {
  let downloadTrackId = null;
  try {
    const { url } = req.query;
    if (!url) {
      return res.status(400).json({ error: 'Missing url parameter' });
    }
    if (!isAllowedDownloadUrl(url)) {
      return res.status(400).json({ error: 'Invalid download URL' });
    }

    downloadTrackId = downloadTrackIdFromUrl(url);
    const result = await soundcloudClient.getDownloadLink(req.accessToken, req.refreshToken, url);

    if (result && result.redirect) {
      const loc = result.redirect;
      if (isAllowedDownloadRedirectTarget(loc)) {
        logOperation({
          userId: req.user.id,
          action: 'proxy-download',
          status: 'success',
          trackIds: downloadTrackId ? [downloadTrackId] : undefined,
        });
        if (req.query.format === 'json') {
          return res.json({ url: loc });
        }
        return res.redirect(loc);
      }
      logOperation({
        userId: req.user.id,
        action: 'proxy-download',
        status: 'error',
        trackIds: downloadTrackId ? [downloadTrackId] : undefined,
        metadata: { reason: 'invalid_redirect_target' },
      });
      return res.status(502).json({ error: 'Invalid download redirect target' });
    }
    
    res.status(404).json({ error: 'Could not resolve download link' });
  } catch (error) {
    logger.error('Proxy download error:', safeError(error));
    // Our own timeout is tagged status 504; it is not an upstream 504.
    const upstream = error?.code === 'SC_TIMEOUT' ? null : (Number(error?.status) || null);
    logOperation({
      userId: req.user.id,
      action: 'proxy-download',
      status: 'error',
      trackIds: downloadTrackId ? [downloadTrackId] : undefined,
      metadata: { reason: error?.code === 'SC_TIMEOUT' ? 'timeout' : 'upstream_error', upstreamStatus: upstream },
    });
    // SoundCloud answers 403/404 when the artist has turned downloads off
    // (or the track is gone) — that is not our fault and not worth a retry,
    // so say so instead of a generic 500.
    if (upstream === 403 || upstream === 404) {
      return res.status(404).json({
        error: 'SoundCloud has no download for this track. The artist may have turned downloads off.',
      });
    }
    if (upstream === 429) {
      return res.status(429).json({ error: 'SoundCloud is rate-limiting downloads. Wait a minute and try again.' });
    }
    res.status(500).json({ error: 'Failed to proxy download' });
  }
});

// Per user, not per IP: 60 batches of ≤10 is 600 tracks an hour, well inside
// what one person's queue needs and far under SoundCloud's patience.
const downloadLinksLimiter = createUserLimiter({
  windowMs: 60 * 60 * 1000,
  max: 60,
  message: 'Too many download batches this hour. The queue will pick up where it left off later.',
});

// One queue batch per user at a time; a second tab must not double the pace.
const downloadLinksInFlight = new Set();

/**
 * POST /api/downloads/links — exchange up to 10 SoundCloud download URLs for
 * their CDN links, for the Downloads page's queue. SoundCloud's own download
 * endpoint only (the same allowlist as /proxy-download); the server never
 * touches the file. Sequential, paced at SC_WRITE_PACING_MS between calls,
 * and stops at the first 429 — the rest come back `rate_limited` for the
 * queue to retry later, never a retry loop here.
 *
 * Order is load-bearing: authenticateUser, then requireCanDownload (reads
 * req.user), then the validator (an empty or form-encoded body dies here
 * before it can spend the limiter), then the per-user limiter.
 */
router.post('/downloads/links', authenticateUser, requireCanDownload, validateDownloadLinks, downloadLinksLimiter, async (req, res) => {
  const userId = req.user.id;
  if (downloadLinksInFlight.has(userId)) {
    return res.status(409).json({ error: 'A download batch is already running for your account.' });
  }
  downloadLinksInFlight.add(userId);

  let clientDisconnected = false;
  res.on('close', () => {
    if (!res.writableEnded) clientDisconnected = true;
  });

  const elapsed = startOperationTimer();
  const results = [];
  let rateLimited = false;
  try {
    const { urls } = req.body;
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      const trackId = downloadTrackIdFromUrl(url);
      if (rateLimited || clientDisconnected) {
        results.push({ url, trackId, status: rateLimited ? 'rate_limited' : 'skipped' });
        continue;
      }
      if (i > 0) await sleep(SC_WRITE_PACING_MS);
      try {
        const result = await soundcloudClient.getDownloadLink(req.accessToken, req.refreshToken, url);
        const loc = result?.redirect;
        if (loc && isAllowedDownloadRedirectTarget(loc)) {
          results.push({ url, trackId, status: 'ok', link: loc });
        } else {
          results.push({ url, trackId, status: 'error', reason: 'SoundCloud did not return a download link.' });
        }
      } catch (err) {
        const upstream = Number(err?.status) || null;
        if (upstream === 429) {
          rateLimited = true;
          results.push({ url, trackId, status: 'rate_limited' });
        } else if (upstream === 403 || upstream === 404) {
          results.push({ url, trackId, status: 'unavailable', reason: 'The artist may have turned downloads off.' });
        } else {
          results.push({ url, trackId, status: 'error', reason: 'SoundCloud could not provide the download.' });
        }
      }
    }

    if (!clientDisconnected) res.json({ results, rateLimited });
    const succeeded = results.filter((r) => r.status === 'ok').length;
    logOperation({
      userId,
      action: 'download-links',
      status: succeeded === results.length ? 'success' : succeeded === 0 ? 'error' : 'partial',
      durationMs: elapsed(),
      // Only tracks that actually got a link: this row is what "already
      // downloaded" is read from, so a refused or rate-limited track must not
      // appear here (failures are counted in metadata instead).
      trackIds: results.filter((r) => r.status === 'ok').map((r) => r.trackId).filter(Boolean),
      errorCode: rateLimited ? 'RATE_LIMITED' : succeeded === 0 ? 'ALL_ITEMS_FAILED' : undefined,
      metadata: {
        total: results.length,
        succeeded,
        unavailable: results.filter((r) => r.status === 'unavailable').length,
        failed: results.filter((r) => r.status === 'error').length,
        rateLimited: results.filter((r) => r.status === 'rate_limited').length,
      },
    });
  } catch (error) {
    logger.error('Download links error:', safeError(error));
    logOperation({ userId, action: 'download-links', status: 'error', durationMs: elapsed(), errorCode: 'UNEXPECTED' });
    if (!res.headersSent) res.status(500).json({ error: 'Failed to fetch download links' });
  } finally {
    downloadLinksInFlight.delete(userId);
  }
});

// Per user. A run reports a few times (once per progress change the page sees,
// batched), so this is generous; it only has to stop a runaway loop.
const gateResultsLimiter = createUserLimiter({
  windowMs: 60 * 60 * 1000,
  max: 120,
  message: 'Too many gate reports this hour.',
});

/**
 * POST /api/downloads/gate-results — how each gate in an extension run ended.
 *
 * The extension never calls this server; the Downloads page forwards what the
 * extension already tells it (progress v2, per track), so the admin console
 * can see gate downloads next to the direct ones. One OperationLog row per
 * track outcome, with the track in `metadata.trackIds` and the site, run and
 * reason beside it.
 *
 * "done" is the extension's own meaning: Chrome reported the gate's download
 * complete (the extension holds it in "saving" until then). A gate that never
 * delivered a file is "failed", with the reason it gave.
 *
 * Repeats are expected (the page re-sends a run's progress on every change),
 * so a (run, track, outcome) already logged for this user is skipped. A track
 * that failed and later succeeded on a retry logs both, which is the truth.
 *
 * Order is load-bearing, as on `/downloads/links`: authenticateUser, then
 * requireCanDownload, then the validator (an empty or form-encoded body dies
 * here before it can spend the limiter), then the per-user limiter.
 */
router.post('/downloads/gate-results', authenticateUser, requireCanDownload, validateGateResults, gateResultsLimiter, async (req, res) => {
  try {
    const { runId, results } = req.body;
    const prior = await prisma.operationLog.findMany({
      where: { userId: req.user.id, action: GATE_ACTION_NAME, metadata: { path: ['runId'], equals: runId } },
      select: { status: true, metadata: true },
      take: 2000,
    });
    const seen = new Set(
      prior.map((row) => gateResultKey(row.metadata?.trackIds?.[0], row.status === 'success' ? 'done' : 'failed')),
    );

    let logged = 0;
    let duplicates = 0;
    for (const result of results) {
      const key = gateResultKey(result.id, result.status);
      if (seen.has(key)) {
        duplicates++;
        continue;
      }
      seen.add(key);
      const ok = result.status === 'done';
      await logOperation({
        req,
        action: GATE_ACTION_NAME,
        status: ok ? 'success' : 'error',
        trackIds: [result.id],
        errorCode: ok ? undefined : 'GATE_FAILED',
        errorMessage: ok ? undefined : result.reason,
        metadata: {
          runId,
          site: result.site,
          via: 'extension',
          ...(result.title ? { title: result.title } : {}),
          ...(result.artist ? { artist: result.artist } : {}),
          ...(result.reason && storedErrorText(result.reason) ? { reason: storedErrorText(result.reason) } : {}),
          ...(Array.isArray(result.actions) && result.actions.length ? { actions: result.actions } : {}),
        },
      });
      logged++;
    }
    res.json({ logged, duplicates });
  } catch (error) {
    logger.error('Gate results error:', safeError(error));
    res.status(500).json({ error: 'Failed to record gate results' });
  }
});

/**
 * GET /api/downloads/history — which tracks this account has already
 * downloaded through Track Toolkit, for the "Downloaded 3 Oct" note and the
 * "hide already downloaded" filter.
 *
 * No table of its own: every SoundCloud download that got a link already
 * left an OperationLog row (`proxy-download` for one click, `download-links`
 * for a queue batch) with the track ids in `metadata.trackIds`, and only
 * successful ones count (download-links logs only the tracks that got a
 * link). So the history lasts as long as the account's OperationLog does (rows
 * are not aged out; they go with the account) and shares its place in export
 * and deletion; nothing new is stored.
 *
 * Admin only, by decision (2026-10-07): it keeps the feature to the people
 * who use the queue. What it records is "a download was started", not "the
 * file is on disk".
 */
router.get('/downloads/history', authenticateUser, adminAuth, async (req, res) => {
  try {
    const rows = await prisma.$queryRaw`
      SELECT (jsonb_array_elements_text(metadata->'trackIds'))::bigint AS track_id,
             MIN("createdAt") AS first_at,
             MAX("createdAt") AS last_at,
             COUNT(*)::int AS times
      FROM operation_logs
      WHERE "userId" = ${req.user.id}
        AND action IN ('proxy-download', 'download-links')
        AND status IN ('success', 'partial')
        AND jsonb_typeof(metadata->'trackIds') = 'array'
      GROUP BY 1
      ORDER BY 3 DESC
      LIMIT 20000
    `;
    res.json({
      tracks: rows.map((r) => ({
        trackId: Number(r.track_id),
        firstAt: new Date(r.first_at).toISOString(),
        lastAt: new Date(r.last_at).toISOString(),
        times: Number(r.times),
      })),
      // No age limit: operation logs are kept while the account exists.
      retentionDays: null,
    });
  } catch (error) {
    logger.error('Download history error:', safeError(error));
    res.status(500).json({ error: 'Failed to load download history' });
  }
});

/**
 * POST /api/playlists/merge
 * Merge multiple playlists (into new or existing playlist)
 */
router.post('/playlists/merge', authenticateUser, heavyOperationRateLimiter, validateMergePlaylists, markRunStart('merge'), async (req, res) => {
  const elapsed = startOperationTimer();
  // Set immediately BEFORE each create or PUT. A write that timed out or came
  // back 502 may still have landed upstream, so "attempted" is the only honest
  // basis for telling the user whether their playlists were touched.
  let writeAttempted = false;
  // A failed read names the playlist it was for; the catch turns a 404 into
  // "this one is gone" instead of a generic 500.
  const tagReadFailure = tagPlaylistReadFailure;
  try {
    const { sourcePlaylistIds, title, targetPlaylistId, deleteAfterMerge } = req.body;
    // Validation middleware already checked the input

    // Read phase. These fetches are independent, so they run concurrently —
    // the loop this replaces was serial AND paced itself with the *write*
    // constant, costing ~700ms per source playlist before a single write.
    // Dedup order still follows sourcePlaylistIds because mapWithConcurrency
    // preserves input order.
    const sourcePlaylists = await mapWithConcurrency(
      sourcePlaylistIds,
      SC_READ_CONCURRENCY,
      (playlistId) => soundcloudClient.getPlaylistWithTracks(
        req.accessToken,
        req.refreshToken,
        playlistId
      ).catch(tagReadFailure(playlistId)),
    );

    const perPlaylistCounts = [];
    let fetchedTotal = 0;
    let acceptedTotal = 0;
    const trackIdSet = new Set();
    for (let i = 0; i < sourcePlaylists.length; i += 1) {
      const playlist = sourcePlaylists[i];
      const playlistId = sourcePlaylistIds[i];
      const all = Array.isArray(playlist.tracks) ? playlist.tracks : [];
      const filtered = all.filter(t => t && !t.blocked_at && t.streamable !== false);
      harvestTracks(all); // blocked/preview tracks are catalog signal too
      harvestPlaylists([playlist]);
      fetchedTotal += all.length;
      acceptedTotal += filtered.length;
      perPlaylistCounts.push({ id: playlistId, fetched: all.length, accepted: filtered.length });
      for (const t of filtered) {
        if (t.id != null) trackIdSet.add(t.id);
      }
    }

    // ── MERGE INTO EXISTING PLAYLIST ──────────────────────────────────────────
    if (targetPlaylistId) {
      // Fetch existing target playlist tracks. The target is rewritten in
      // full, so it is read the guarded way (all access levels, short read
      // refused). The SOURCE reads above stay default access on purpose:
      // blocked tracks are filtered out of what gets merged in.
      const { playlist: targetPlaylist, ids: existingIds } = await readPlaylistForRewrite(
        soundcloudClient, req.accessToken, req.refreshToken, targetPlaylistId,
      ).catch(tagReadFailure(targetPlaylistId));
      assertAppendable(existingIds);
      const existingTrackCount = existingIds.length;

      // Merge: preserve existing order, append new unique source tracks
      const { mergedIds, addedCount } = mergeIntoExisting(existingIds, Array.from(trackIdSet));

      // Split into 500-track chunks (target gets first chunk, overflow gets new playlists)
      const chunks = splitIntoChunks(mergedIds, 500);
      const targetChunk = chunks[0] || [];
      const overflowChunks = chunks.slice(1);

      // Grow the target from its existing length, never from zero: each PUT
      // replaces the whole list, so a failed later write must not leave the
      // target shorter than it was.
      await writeGrowingPrefix({
        ids: targetChunk,
        floor: existingIds.length,
        batchSize: 100,
        write: async (prefix) => {
          writeAttempted = true;
          const result = await soundcloudClient.addTracksToPlaylist(
            req.accessToken,
            req.refreshToken,
            targetPlaylistId,
            prefix
          );
          return result;
        },
      });

      // Create new playlists for overflow chunks (>500 tracks)
      const baseTitle = (title && title.trim()) || targetPlaylist.title || 'Merged Playlist';
      const overflowPlaylists = [];
      for (let i = 0; i < overflowChunks.length; i++) {
        await sleep(SC_WRITE_PACING_MS);
        const chunk = overflowChunks[i];
        const partNumber = i + 2; // Part 1 is targetPlaylist
        const partTitle = `${baseTitle} (Part ${partNumber})`;
        writeAttempted = true;
        const newPl = await soundcloudClient.createPlaylist(
          req.accessToken,
          req.refreshToken,
          partTitle,
          playlistDescriptionWithToolkit(`Merged overflow part ${partNumber}`),
          chunk.slice(0, 100)
        );

        if (chunk.length > 100) await sleep(SC_WRITE_PACING_MS);
        await writeGrowingPrefix({
          ids: chunk,
          floor: Math.min(100, chunk.length),
          batchSize: 100,
          write: async (prefix) => {
            writeAttempted = true;
            const result = await soundcloudClient.addTracksToPlaylist(
              req.accessToken,
              req.refreshToken,
              newPl.id,
              prefix
            );
            return result;
          },
        });

        overflowPlaylists.push({
          id: newPl.id,
          title: partTitle,
          permalink_url: newPl.permalink_url,
          trackCount: chunk.length,
          partNumber,
        });
      }

      // Optionally delete source playlists (never delete the target)
      let deletedPlaylistIds = [];
      let deleteErrors = [];
      // Deleting is permanent, so first check that nothing in a source is
      // missing from what was written (blocked tracks are never merged in).
      if (deleteAfterMerge) {
        await sleep(SC_WRITE_PACING_MS);
        deleteErrors = await findUncopiedSources(soundcloudClient, req.accessToken, req.refreshToken, {
          sourceIds: sourcePlaylistIds,
          writtenIds: [targetPlaylistId, ...overflowPlaylists.map((p) => p.id)],
        });
      }
      if (deleteAfterMerge && deleteErrors.length === 0) {
        const toDelete = sourcePlaylistIds.filter(id => id !== targetPlaylistId);
        for (const id of toDelete) {
          await sleep(SC_WRITE_PACING_MS);
          try {
            await soundcloudClient.deletePlaylist(req.accessToken, req.refreshToken, id);
            deletedPlaylistIds.push(id);
          } catch (err) {
            // The Combine page prints `error` verbatim, so it is a fixed phrase
            // picked from the error class, whatever the thrown thing says. The
            // log gets the error's name, code and status.
            logFailure('[merge] source delete failed', { playlistId: id }, { error: err });
            deleteErrors.push({ id, error: mergeDeleteErrorText(err) });
          }
        }
      }

      const finalCount = mergedIds.length;
      logger.info('[merge] merged into existing playlist', {
        targetPlaylistId,
        existingTrackCount,
        addedCount,
        finalCount,
        overflowPlaylists: overflowPlaylists.length,
        deletedCount: deletedPlaylistIds.length,
      });

      logOperation({
        userId: req.user.id,
        action: 'merge',
        trackCount: addedCount,
        status: 'success',
        durationMs: elapsed(),
        clientInfo: extractClientInfo(req),
        playlistIds: [...sourcePlaylistIds, targetPlaylistId, ...overflowPlaylists.map(p => p.id)],
        trackIds: Array.from(trackIdSet),
        metadata: {
          mode: 'into-existing',
          sourceCount: sourcePlaylistIds.length,
          totalTracks: finalCount,
          playlistsCreated: overflowPlaylists.length,
          finalCount,
          targetPlaylistId,
          existingTrackCount,
          addedCount,
          deletedCount: deletedPlaylistIds.length,
        },
      });
      invalidatePlaylistState(req.user.id);

      return res.json({
        playlist: { id: targetPlaylistId, title: targetPlaylist.title, permalink_url: targetPlaylist.permalink_url },
        overflowPlaylists: overflowPlaylists.length > 0 ? overflowPlaylists : undefined,
        deletedPlaylistIds: deletedPlaylistIds.length > 0 ? deletedPlaylistIds : undefined,
        deleteErrors: deleteErrors.length > 0 ? deleteErrors : undefined,
        stats: {
          sourcePlaylists: sourcePlaylistIds.length,
          perPlaylistCounts,
          fetchedTotal,
          acceptedTotal,
          existingTrackCount,
          addedCount,
          totalTracks: finalCount,
          overflowCount: overflowPlaylists.length,
        },
      });
    }
    // ── END MERGE INTO EXISTING ───────────────────────────────────────────────

    const trackIdsArray = Array.from(trackIdSet);
    const uniqueBeforeCap = trackIdsArray.length;
    const baseTitle = (title && title.trim()) || 'Merged Playlist';

    // If tracks exceed 500, split into multiple playlists
    if (trackIdsArray.length > 500) {
      const chunks = [];
      for (let i = 0; i < trackIdsArray.length; i += 500) {
        chunks.push(trackIdsArray.slice(i, i + 500));
      }

      const numPlaylists = chunks.length;
      const createdPlaylists = [];

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const partTitle = `${baseTitle} (${i + 1}/${numPlaylists})`;
        const mergeBatchSize = 100;
        const initialBatch = chunk.slice(0, mergeBatchSize);

        writeAttempted = true;

        const newPlaylist = await soundcloudClient.createPlaylist(
          req.accessToken,
          req.refreshToken,
          partTitle,
          playlistDescriptionWithToolkit(`Part ${i + 1} of ${numPlaylists} merged from ${sourcePlaylistIds.length} playlists`),
          initialBatch
        );

        await sleep(SC_PLAYLIST_PACING_MS);

        let finalCount = initialBatch.length;
        let addIndex = mergeBatchSize;
        while (addIndex < chunk.length) {
          await sleep(SC_WRITE_PACING_MS);
          const addBatch = chunk.slice(0, addIndex + mergeBatchSize);
          writeAttempted = true;
          await soundcloudClient.addTracksToPlaylist(
            req.accessToken,
            req.refreshToken,
            newPlaylist.id,
            addBatch
          );
          finalCount += addBatch.length;
          addIndex += mergeBatchSize;
        }

        createdPlaylists.push({
          playlist: newPlaylist,
          trackCount: chunk.length,
          partNumber: i + 1
        });

        if (i < chunks.length - 1) {
          await sleep(SC_WRITE_PACING_MS);
        }
      }

      logger.info('[merge] split completed', {
        sourceCount: sourcePlaylistIds.length,
        fetchedTotal,
        acceptedTotal,
        uniqueBeforeCap,
        totalTracks: trackIdsArray.length,
        numPlaylistsCreated: numPlaylists
      });

      res.json({
        playlists: createdPlaylists.map(p => ({
          ...p.playlist,
          track_count: p.trackCount,
          part_number: p.partNumber,
          total_parts: numPlaylists
        })),
        stats: {
          sourcePlaylists: sourcePlaylistIds.length,
          perPlaylistCounts,
          fetchedTotal,
          acceptedTotal,
          uniqueBeforeCap,
          totalTracks: trackIdsArray.length,
          numPlaylistsCreated: numPlaylists,
          playlistsCreated: createdPlaylists.map(p => ({
            id: p.playlist.id,
            title: p.playlist.title,
            trackCount: p.trackCount,
            partNumber: p.partNumber
          }))
        }
      });
      logOperation({
        userId: req.user.id,
        action: 'merge',
        trackCount: trackIdsArray.length,
        status: 'split',
        durationMs: elapsed(),
        clientInfo: extractClientInfo(req),
        playlistIds: [...sourcePlaylistIds, ...createdPlaylists.map(p => p.playlist.id)],
        trackIds: trackIdsArray,
        metadata: {
          mode: 'split',
          sourceCount: sourcePlaylistIds.length,
          totalTracks: trackIdsArray.length,
          playlistsCreated: numPlaylists,
          fetchedTotal,
          acceptedTotal,
          uniqueBeforeCap,
        },
      });
      invalidatePlaylistState(req.user.id);
    } else {
      // Single playlist (<= 500 tracks) with 100-track batches
      const playlistTitle = baseTitle;
      const mergeBatchSize = 100;
      const initialBatch = trackIdsArray.slice(0, mergeBatchSize);
      writeAttempted = true;
      const newPlaylist = await soundcloudClient.createPlaylist(
        req.accessToken,
        req.refreshToken,
        playlistTitle,
        playlistDescriptionWithToolkit(`Merged from ${sourcePlaylistIds.length} playlists`),
        initialBatch
      );

      logger.info('[merge] created playlist', { id: newPlaylist.id, initialCount: initialBatch.length });
      await sleep(SC_PLAYLIST_PACING_MS);

      let finalCount = initialBatch.length;
      let addIndex = mergeBatchSize;
      while (addIndex < trackIdsArray.length) {
        await sleep(SC_WRITE_PACING_MS);
        const addBatch = trackIdsArray.slice(0, addIndex + mergeBatchSize);
        writeAttempted = true;
        await soundcloudClient.addTracksToPlaylist(
          req.accessToken,
          req.refreshToken,
          newPlaylist.id,
          addBatch
        );
        finalCount += addBatch.length;
        addIndex += mergeBatchSize;
      }

      // Verify current count if possible
      let verifiedCount = finalCount;
      try {
        const verified = await soundcloudClient.getPlaylistWithTracks(
          req.accessToken,
          req.refreshToken,
          newPlaylist.id
        );
        verifiedCount = Array.isArray(verified.tracks) ? verified.tracks.length : (verified.track_count || verifiedCount);
      } catch {}

      logger.info('[merge] summary', {
        sourceCount: sourcePlaylistIds.length,
        fetchedTotal,
        acceptedTotal,
        uniqueBeforeCap,
        totalTracks: trackIdsArray.length,
        createdId: newPlaylist.id,
        verifiedCount
      });

      res.json({
        playlist: newPlaylist,
        stats: {
          sourcePlaylists: sourcePlaylistIds.length,
          perPlaylistCounts,
          fetchedTotal,
          acceptedTotal,
          uniqueBeforeCap,
          totalTracks: trackIdsArray.length,
          finalCount: verifiedCount
        }
      });
      logOperation({
        userId: req.user.id,
        action: 'merge',
        trackCount: trackIdsArray.length,
        status: 'success',
        durationMs: elapsed(),
        clientInfo: extractClientInfo(req),
        playlistIds: [...sourcePlaylistIds, newPlaylist.id],
        trackIds: trackIdsArray,
        metadata: {
          mode: 'new',
          sourceCount: sourcePlaylistIds.length,
          totalTracks: trackIdsArray.length,
          playlistsCreated: 1,
          finalCount: verifiedCount,
          fetchedTotal,
          acceptedTotal,
          uniqueBeforeCap,
        },
      });
      invalidatePlaylistState(req.user.id);
    }
  } catch (error) {
    if (error instanceof PlaylistReadIncompleteError || error instanceof PlaylistTooLargeError) {
      // Refused before any write, so nothing was changed.
      return res.status(409).json({ error: error.message });
    }
    // A write may have landed before the failure; do not serve a stale target.
    invalidatePlaylistState(req.user.id);
    logger.error('Merge playlists error:', safeError(error));

    // Only a READ can name a vanished playlist: tagReadFailure is applied to
    // the source and target reads and nothing else, so a 404 on a write stays
    // a 500 rather than being blamed on a source.
    const mapped = scErrorResponse(error, {
      writeAttempted,
      notFound: error.scPlaylistId != null && !writeAttempted
        ? {
          status: 409,
          playlistId: error.scPlaylistId,
          error: 'One of the selected playlists no longer exists on SoundCloud. Your playlist list has been refreshed — pick again. Nothing was changed.',
        }
        : null,
    });

    logOperation({
      userId: req.user.id,
      action: 'merge',
      status: 'error',
      durationMs: elapsed(),
      clientInfo: extractClientInfo(req),
      // try-scoped arrays aren't visible here; fall back to the validated body
      playlistIds: Array.isArray(req.body?.sourcePlaylistIds) ? req.body.sourcePlaylistIds : undefined,
      errorCode: mapped ? mapped.code : (error.name || 'MERGE_FAILED'),
      errorMessage: safeError(error).message,
    });
    if (mapped) return res.status(mapped.status).json(mapped.body);
    res.status(500).json({ error: 'Failed to merge playlists' });
  }
});

const BATCH_SIZE_PLAYLIST_TRACKS = 100;
const MAX_TRACKS_PER_PLAYLIST = 500;

/**
 * Create a single playlist from track IDs using 100-track batches (SoundCloud API limit).
 * @param {string} operationDescription - Summary only; Track Toolkit footer is appended automatically.
 */
async function createPlaylistFromTrackIds(accessToken, refreshToken, trackIds, title, operationDescription, { sharing } = {}) {
  const initialBatch = trackIds.slice(0, BATCH_SIZE_PLAYLIST_TRACKS);
  const newPlaylist = await soundcloudClient.createPlaylist(
    accessToken,
    refreshToken,
    title,
    playlistDescriptionWithToolkit(operationDescription),
    initialBatch,
    ...(sharing === 'private' ? [{ sharing }] : [])
  );

  // Length of the last write that succeeded. If a later PUT throws, the
  // playlist exists upstream holding exactly this many tracks.
  let tracksWritten = initialBatch.length;
  let index = BATCH_SIZE_PLAYLIST_TRACKS;
  while (index < trackIds.length) {
    await sleep(SC_WRITE_PACING_MS);
    const batch = trackIds.slice(0, index + BATCH_SIZE_PLAYLIST_TRACKS);
    try {
      await soundcloudClient.addTracksToPlaylist(
        accessToken,
        refreshToken,
        newPlaylist.id,
        batch
      );
    } catch (err) {
      // Additive only: same error object, same message and status. A caller
      // that wants to say "a half-filled copy exists" reads partialPlaylist.
      if (err && typeof err === 'object') {
        err.partialPlaylist = {
          id: newPlaylist.id,
          permalink_url: newPlaylist.permalink_url,
          title,
          tracksWritten,
        };
      }
      throw err;
    }
    tracksWritten = batch.length;
    index += BATCH_SIZE_PLAYLIST_TRACKS;
  }

  return newPlaylist;
}

/**
 * A write SoundCloud refused on its merits (a 4xx), as opposed to auth (401,
 * which scRequest handles), a timeout (408) or the rate limit (429).
 */
function isWriteRejection(err) {
  const status = err?.status;
  return Number.isInteger(status) && status >= 400 && status < 500 && ![401, 408, 429].includes(status);
}

/**
 * Write `trackIds` into new playlists of at most 500 tracks each, titled
 * "<title> (i/n)" when there is more than one. Every part is created by
 * createPlaylistFromTrackIds with the same `sharing`.
 *
 * `excludable` is the ids of private tracks owned by someone other than the
 * caller. They are tried first; SoundCloud may refuse a playlist that holds
 * them. If a write is refused with a 4xx while the part being written holds
 * one, the write is retried ONCE with every excludable id dropped from what
 * is left to write — onto the same playlist if it was already created (a PUT
 * replaces its list), so the retry makes no extra playlist. Parts already
 * finished keep what SoundCloud accepted. `skippedPrivate` counts the ids
 * dropped. Any other failure carries the playlists made so far
 * (withCreatedParts).
 * @returns {Promise<{ parts: Array<{ playlist: object, title: string, trackIds: number[] }>, skippedPrivate: number }>}
 */
async function writeClonePlaylists({ accessToken, refreshToken, trackIds, title, description, sharing, excludable = new Set() }) {
  const partsFor = (n) => Math.max(1, Math.ceil(n / MAX_TRACKS_PER_PLAYLIST));
  let remaining = [...trackIds];
  let totalParts = partsFor(remaining.length);
  let canRetry = excludable.size > 0;
  let skippedPrivate = 0;
  // A part created before its fill was refused; the retry refills it.
  let reuse = null;
  const parts = [];

  while (remaining.length > 0) {
    const chunk = remaining.slice(0, MAX_TRACKS_PER_PLAYLIST);
    const partTitle = reuse
      ? reuse.title
      : (totalParts > 1 ? `${title} (${parts.length + 1}/${totalParts})` : title);
    let playlist;
    try {
      if (reuse) {
        const target = reuse;
        let written = 0;
        try {
          await sleep(SC_WRITE_PACING_MS);
          await writeGrowingPrefix({
            ids: chunk,
            floor: 0,
            batchSize: BATCH_SIZE_PLAYLIST_TRACKS,
            write: async (prefix) => {
              await soundcloudClient.addTracksToPlaylist(accessToken, refreshToken, target.playlist.id, prefix);
              written = prefix.length;
            },
          });
        } catch (err) {
          if (err && typeof err === 'object') {
            err.partialPlaylist = {
              id: target.playlist.id,
              permalink_url: target.playlist.permalink_url,
              title: target.title,
              tracksWritten: written || target.tracksWritten,
            };
          }
          throw err;
        }
        playlist = target.playlist;
      } else {
        if (parts.length > 0) await sleep(SC_PLAYLIST_PACING_MS);
        playlist = await createPlaylistFromTrackIds(
          accessToken, refreshToken, chunk, partTitle, description, { sharing },
        );
      }
    } catch (err) {
      const holdsExcludable = chunk.some((id) => excludable.has(id));
      if (canRetry && isWriteRejection(err) && holdsExcludable) {
        const kept = remaining.filter((id) => !excludable.has(id));
        if (kept.length > 0) {
          canRetry = false;
          skippedPrivate = remaining.length - kept.length;
          remaining = kept;
          totalParts = parts.length + partsFor(remaining.length);
          const partial = err.partialPlaylist;
          reuse = partial
            ? {
              playlist: { id: partial.id, permalink_url: partial.permalink_url, title: partial.title },
              title: partial.title,
              tracksWritten: partial.tracksWritten,
            }
            : null;
          continue;
        }
      }
      throw withCreatedParts(err, parts.map(describeCreatedPart), totalParts);
    }
    parts.push({ playlist, title: partTitle, trackIds: chunk });
    remaining = remaining.slice(chunk.length);
    reuse = null;
  }
  return { parts, skippedPrivate };
}

/**
 * How many tracks each new playlist really holds, read back from SoundCloud
 * (it can drop entries it accepted in the write). `null` when any read fails:
 * an unknown count is reported as unknown, not as the number we sent.
 */
async function countLandedTracks(accessToken, refreshToken, parts) {
  let landed = 0;
  for (const part of parts) {
    try {
      const read = await soundcloudClient.getPlaylistWithTracks(accessToken, refreshToken, part.playlist.id);
      const count = Number.isInteger(read?.track_count)
        ? read.track_count
        : (Array.isArray(read?.tracks) ? read.tracks.length : null);
      if (count == null) return null;
      landed += count;
    } catch {
      return null;
    }
  }
  return landed;
}

function describeCreatedPart({ playlist, title, trackIds }) {
  return { id: playlist.id, title, permalink_url: playlist.permalink_url, trackCount: trackIds.length };
}

/**
 * Attach to a write error every playlist that already exists because of this
 * operation — finished parts plus the half-filled one createPlaylistFromTrackIds
 * reports as `partialPlaylist` — so the route can list them instead of a bare
 * 500 that invites a retry into duplicates. Additive: same error object.
 */
function withCreatedParts(err, finished, totalParts) {
  if (!err || typeof err !== 'object') return err;
  const created = [...finished];
  if (err.partialPlaylist) {
    const { id, title, permalink_url, tracksWritten } = err.partialPlaylist;
    created.push({ id, title, permalink_url, trackCount: tracksWritten, incomplete: true });
  }
  err.createdParts = created;
  err.totalParts = totalParts;
  return err;
}

/**
 * The response for a create-and-split write that failed after at least one
 * playlist exists: what is on the user's account now, and that running it
 * again starts a new full copy. Null when nothing was created, so the caller
 * falls through to its usual mapping.
 */
function partialCreateResponse(error, { writeAttempted }) {
  const created = Array.isArray(error?.createdParts) ? error.createdParts : [];
  if (created.length === 0) return null;
  const kind = classifyScError(error);
  const mapped = scErrorResponse(error, { writeAttempted });
  const status = kind === 'rate_limited' ? 429 : (mapped ? mapped.status : 500);
  const reason = kind === 'rate_limited'
    ? "SoundCloud's rate limit stopped the copy partway through."
    : (mapped ? mapped.body.error : 'The copy stopped partway through.');
  const list = created
    .map((p) => `"${p.title}" (${p.trackCount} track${p.trackCount === 1 ? '' : 's'}${p.incomplete ? ', unfinished' : ''})`)
    .join(', ');
  return {
    status,
    body: {
      code: 'CLONE_PARTIAL',
      error: `${reason} Already on your account: ${list}. Running it again makes a new full copy, so check these first.`,
      playlists: created,
      stats: {
        partial: true,
        totalTracks: created.reduce((n, p) => n + (Number(p.trackCount) || 0), 0),
        numPlaylistsCreated: created.length,
        ...(error.totalParts ? { totalParts: error.totalParts } : {}),
      },
    },
  };
}

function uniquePositiveIds(ids = []) {
  const seen = new Set();
  const unique = [];
  for (const id of ids) {
    const numericId = Number(id);
    if (!Number.isInteger(numericId) || numericId < 1 || seen.has(numericId)) continue;
    seen.add(numericId);
    unique.push(numericId);
  }
  return unique;
}

/** @param {string} [description] - Operation summary only (no footer); required when creating new playlist(s). */
async function createOrAppendTrackIds({ accessToken, refreshToken, trackIds, title, targetPlaylistId, description }) {
  const uniqueTrackIds = uniquePositiveIds(trackIds);

  if (targetPlaylistId) {
    // Throws PlaylistReadIncompleteError on a short read; the caller's catch
    // turns that into a 409 (appending to a partial list deletes the rest).
    const { playlist: targetPlaylist, ids: existingIds } = await readPlaylistForRewrite(
      soundcloudClient, accessToken, refreshToken, targetPlaylistId,
    );
    assertAppendable(existingIds);
    const { mergedIds, addedCount } = mergeIntoExisting(existingIds, uniqueTrackIds);
    const chunks = splitIntoChunks(mergedIds, MAX_TRACKS_PER_PLAYLIST);
    const targetChunk = chunks[0] || [];
    const overflowChunks = chunks.slice(1);

    // Grow from the existing length, never from zero (see writeGrowingPrefix):
    // a failed later write leaves the target no shorter than it was.
    await writeGrowingPrefix({
      ids: targetChunk,
      floor: existingIds.length,
      batchSize: BATCH_SIZE_PLAYLIST_TRACKS,
      write: (prefix) => soundcloudClient.addTracksToPlaylist(accessToken, refreshToken, targetPlaylistId, prefix),
    });

    const overflowPlaylists = [];
    const baseTitle = targetPlaylist.title || title || 'Playlist';
    for (let i = 0; i < overflowChunks.length; i++) {
      await sleep(SC_PLAYLIST_PACING_MS);
      const overflowTitle = `${baseTitle} (overflow ${i + 1})`;
      const overflowPlaylist = await createPlaylistFromTrackIds(
        accessToken,
        refreshToken,
        overflowChunks[i],
        overflowTitle,
        `Overflow from adding tracks to "${baseTitle}"`
      );
      overflowPlaylists.push({
        id: overflowPlaylist.id,
        title: overflowTitle,
        permalink_url: overflowPlaylist.permalink_url,
        trackCount: overflowChunks[i].length,
      });
    }

    return {
      playlist: { id: targetPlaylistId, title: targetPlaylist.title },
      overflowPlaylists: overflowPlaylists.length > 0 ? overflowPlaylists : undefined,
      totalTracks: mergedIds.length,
      addedCount,
      existingTrackCount: existingIds.length,
    };
  }

  if (uniqueTrackIds.length <= MAX_TRACKS_PER_PLAYLIST) {
    const newPlaylist = await createPlaylistFromTrackIds(accessToken, refreshToken, uniqueTrackIds, title, description)
      .catch((err) => { throw withCreatedParts(err, [], 1); });
    return {
      playlistId: newPlaylist.id,
      permalink_url: newPlaylist.permalink_url,
      playlist: { id: newPlaylist.id, title, permalink_url: newPlaylist.permalink_url },
      totalTracks: uniqueTrackIds.length,
    };
  }

  const chunks = splitIntoChunks(uniqueTrackIds, MAX_TRACKS_PER_PLAYLIST);
  const playlists = [];
  for (let i = 0; i < chunks.length; i++) {
    const playlistTitle = `${title} (${i + 1}/${chunks.length})`;
    const partSuffix = chunks.length > 1 ? ` - Part ${i + 1} of ${chunks.length}` : '';
    const newPlaylist = await createPlaylistFromTrackIds(
      accessToken,
      refreshToken,
      chunks[i],
      playlistTitle,
      `${description}${partSuffix}`
    ).catch((err) => { throw withCreatedParts(err, playlists, chunks.length); });
    playlists.push({
      id: newPlaylist.id,
      title: playlistTitle,
      permalink_url: newPlaylist.permalink_url,
      trackCount: chunks[i].length,
    });
    if (i < chunks.length - 1) await sleep(SC_PLAYLIST_PACING_MS);
  }

  return {
    playlists,
    totalTracks: uniqueTrackIds.length,
    numPlaylistsCreated: playlists.length,
  };
}

/** The three followed-user library pages differ only in which client method
 * fetches the page, which normalizer shapes the items, and their log/error
 * wording. Response shape and status mapping are identical across all three. */
function followedLibraryPageHandler({ fetchPage, cursorPath, normalizeItem, logLabel, forbiddenMessage, failureMessage }) {
  return async (req, res) => {
    try {
      // A cursor may only continue THIS user's collection — checked before
      // the follow check and before any SoundCloud call, so a cursor naming
      // somebody else's likes can't ride on an authorised userId.
      if (req.query.next) cursorEndpoint(req.query.next, cursorPath(req));
      const targetUser = await assertFollowedUser(req, req.params.userId);
      const page = await fetchPage(req);
      const collection = (Array.isArray(page.collection) ? page.collection : [])
        .map(normalizeItem)
        .filter(Boolean);
      res.json({
        user: {
          id: targetUser.id,
          username: targetUser.username,
          avatar_url: targetUser.avatar_url,
          permalink_url: targetUser.permalink_url,
        },
        collection,
        next_href: page.next_href || null,
        total: page.total_results || undefined,
      });
    } catch (error) {
      logger.error(logLabel, safeError(error));
      if (error instanceof InvalidCursorError) return res.status(400).json({ error: error.message });
      // An upstream SoundCloud 403 also carries status 403; only our own
      // authorization check sets NOT_FOLLOWED.
      const status = error?.code === 'NOT_FOLLOWED' ? 403 : 500;
      res.status(status).json({
        error: status === 403 ? forbiddenMessage : failureMessage,
      });
    }
  };
}

const followedLibraryPageParams = (req) => ({
  limit: req.query.limit || 50,
  next: req.query.next,
});

router.get(
  '/followings/:userId/likes/paged',
  authenticateUser,
  validateFollowingUserId,
  validateFollowedUserLibraryPagination,
  followedLibraryPageHandler({
    fetchPage: (req) =>
      soundcloudClient.getUserLikedTracksPage(
        req.accessToken,
        req.refreshToken,
        req.params.userId,
        followedLibraryPageParams(req)
      ),
    cursorPath: (req) => `/users/${req.params.userId}/likes/tracks`,
    normalizeItem: normalizeTrackForLibraryBrowser,
    logLabel: 'Get followed user liked tracks error:',
    forbiddenMessage: 'Choose a user you follow to browse their public likes.',
    failureMessage: 'Failed to get followed user likes',
  })
);

router.get(
  '/followings/:userId/playlists/paged',
  authenticateUser,
  validateFollowingUserId,
  validateFollowedUserLibraryPagination,
  followedLibraryPageHandler({
    fetchPage: (req) =>
      soundcloudClient.getUserPlaylistsPage(
        req.accessToken,
        req.refreshToken,
        req.params.userId,
        followedLibraryPageParams(req)
      ),
    cursorPath: (req) => `/users/${req.params.userId}/playlists`,
    normalizeItem: normalizePlaylistForLibraryBrowser,
    logLabel: 'Get followed user playlists error:',
    forbiddenMessage: 'Choose a user you follow to browse their public playlists.',
    failureMessage: 'Failed to get followed user playlists',
  })
);

router.get(
  '/followings/:userId/liked-playlists/paged',
  authenticateUser,
  validateFollowingUserId,
  validateFollowedUserLibraryPagination,
  followedLibraryPageHandler({
    fetchPage: (req) =>
      soundcloudClient.getUserLikedPlaylistsPage(
        req.accessToken,
        req.refreshToken,
        req.params.userId,
        followedLibraryPageParams(req)
      ),
    cursorPath: (req) => `/users/${req.params.userId}/likes/playlists`,
    normalizeItem: normalizePlaylistForLibraryBrowser,
    logLabel: 'Get followed user liked playlists error:',
    forbiddenMessage: 'Choose a user you follow to browse their public liked playlists.',
    failureMessage: 'Failed to get followed user liked playlists',
  })
);

router.post(
  '/followings/:userId/likes/playlist',
  authenticateUser,
  heavyOperationRateLimiter,
  validateFollowingUserId,
  validateCreateFromFollowedLikes,
  async (req, res) => {
    try {
      const targetUser = await assertFollowedUser(req, req.params.userId);
      const { mode, targetPlaylistId } = req.body;
      const baseTitle = req.body.title?.trim() || `${targetUser.username || 'Followed user'} Likes`;
      let fetchedTotal;
      let acceptedTotal;
      let trackIds;

      if (mode === 'all') {
        const tracks = await soundcloudClient.getUserLikedTracks(req.accessToken, req.refreshToken, req.params.userId, 200);
        fetchedTotal = tracks.length;
        trackIds = getPlayableTrackIds(tracks);
        acceptedTotal = trackIds.length;
      } else {
        trackIds = uniquePositiveIds(req.body.trackIds);
        fetchedTotal = trackIds.length;
        acceptedTotal = trackIds.length;
      }

      if (trackIds.length === 0) {
        return res.status(400).json({ error: 'No public streamable tracks were available to add.' });
      }

      const result = await createOrAppendTrackIds({
        accessToken: req.accessToken,
        refreshToken: req.refreshToken,
        trackIds,
        title: baseTitle,
        targetPlaylistId,
        description: `Playlist created from ${targetUser.username || 'a followed user'}'s public liked tracks`,
      });

      logOperation({
        userId: req.user.id,
        action: 'followed-likes-to-playlist',
        trackCount: trackIds.length,
        status: result.numPlaylistsCreated && result.numPlaylistsCreated > 1 ? 'split' : 'success',
        trackIds,
        playlistIds: result.playlists
          ? result.playlists.map(p => p.id)
          : [result.playlist?.id, ...(result.overflowPlaylists || []).map(p => p.id)].filter(Boolean),
        targetUserIds: [Number(req.params.userId)],
      });

      invalidatePlaylistState(req.user.id);
      res.json({
        ...result,
        stats: {
          sourceUserId: Number(req.params.userId),
          sourceUsername: targetUser.username,
          fetchedTotal,
          acceptedTotal,
          mode,
        },
      });
    } catch (error) {
      if (error instanceof PlaylistReadIncompleteError || error instanceof PlaylistTooLargeError) {
        return res.status(409).json({ error: error.message });
      }
      invalidatePlaylistState(req.user.id);
      logger.error('Create playlist from followed likes error:', safeError(error));
      // An upstream SoundCloud 403 also carries status 403; only our own
      // authorization check sets NOT_FOLLOWED.
      const status = error?.code === 'NOT_FOLLOWED' ? 403 : 500;
      res.status(status).json({
        error: status === 403 ? 'Choose a user you follow to create from their public likes.' : 'Failed to create playlist from followed user likes',
      });
    }
  }
);

router.post(
  '/followings/:userId/playlists/clone',
  authenticateUser,
  heavyOperationRateLimiter,
  validateFollowingUserId,
  validateCloneFollowedPlaylists,
  async (req, res) => {
    // Set immediately BEFORE each create (see the merge handler): a create
    // that timed out or 502'd may still have landed upstream. Declared above
    // the try so the outer catch sees the real value.
    let writeAttempted = false;
    try {
      const targetUser = await assertFollowedUser(req, req.params.userId);
      const playlistIds = uniquePositiveIds(req.body.playlistIds);
      const titlePrefix = req.body.titlePrefix?.trim();
      const playlists = [];
      const partialPlaylists = [];
      const errors = [];
      const perPlaylistCounts = [];
      let fetchedTotal = 0;
      let acceptedTotal = 0;
      let skippedCount = 0;
      let upstreamFailure = false;

      for (const playlistId of playlistIds) {
        // Read the source first. A failure here wrote nothing for this item.
        let playlist;
        try {
          playlist = await soundcloudClient.getPlaylistWithTracks(req.accessToken, req.refreshToken, playlistId);
          // An empty 2xx body parses to null; that is a failed read, not a crash.
          if (!playlist || typeof playlist !== 'object') throw new Error('Empty playlist response');
        } catch (error) {
          logger.warn('Followed playlist clone read failed:', { playlistId, error: safeError(error) });
          const kind = classifyScError(error);
          if (kind === 'upstream_unavailable') upstreamFailure = true;
          let message = 'Playlist could not be cloned. It may be private or unavailable.';
          if (kind === 'not_found') message = 'This playlist no longer exists or is private.';
          else if (kind === 'upstream_unavailable') message = 'SoundCloud did not respond for this playlist.';
          errors.push({ id: playlistId, error: message });
          continue;
        }

        const allTracks = Array.isArray(playlist.tracks) ? playlist.tracks : [];
        const trackIds = getPlayableTrackIds(allTracks);
        fetchedTotal += allTracks.length;
        acceptedTotal += trackIds.length;
        perPlaylistCounts.push({ id: playlistId, fetched: allTracks.length, accepted: trackIds.length });

        if (trackIds.length === 0) {
          skippedCount += 1;
          errors.push({ id: playlistId, error: 'Playlist has no public streamable tracks to clone.' });
          continue;
        }

        const sourceTitle = playlist.title || `Playlist ${playlistId}`;
        const baseTitle = titlePrefix ? `${titlePrefix} - ${sourceTitle}` : `Clone of ${sourceTitle}`;
        const chunks = splitIntoChunks(trackIds, MAX_TRACKS_PER_PLAYLIST);

        for (let i = 0; i < chunks.length; i++) {
          const playlistTitle = chunks.length > 1 ? `${baseTitle} (${i + 1}/${chunks.length})` : baseTitle;
          try {
            writeAttempted = true;
            const created = await createPlaylistFromTrackIds(
              req.accessToken,
              req.refreshToken,
              chunks[i],
              playlistTitle,
              `Cloned from ${playlist.permalink_url || `${targetUser.username || 'followed user'} playlist ${playlistId}`}`
            );
            playlists.push({
              id: created.id,
              title: playlistTitle,
              permalink_url: created.permalink_url,
              trackCount: chunks[i].length,
              sourcePlaylistId: playlistId,
            });
          } catch (error) {
            logger.warn('Followed playlist clone write failed:', { playlistId, error: safeError(error) });
            if (classifyScError(error) === 'upstream_unavailable') upstreamFailure = true;
            const partial = error?.partialPlaylist;
            const remaining = chunks.length - i - 1;
            const notAttempted = remaining > 0
              ? ` ${remaining} more part${remaining === 1 ? ' was' : 's were'} not attempted.`
              : '';
            if (partial) {
              partialPlaylists.push({
                id: partial.id,
                title: partial.title,
                permalink_url: partial.permalink_url,
                tracksWritten: partial.tracksWritten,
                intendedTrackCount: chunks[i].length,
                sourcePlaylistId: playlistId,
              });
              errors.push({
                id: playlistId,
                partialPlaylistId: partial.id,
                // A lower bound: a PUT that timed out may have landed.
                error: `A copy was created but only partly filled (at least ${partial.tracksWritten} of ${chunks[i].length} tracks). Check it on SoundCloud.${notAttempted}`,
              });
            } else {
              errors.push({
                id: playlistId,
                error: `Copy may not have been created — check your playlists before trying again.${notAttempted}`,
              });
            }
            // Never retry a write. The remaining chunks of this source are not
            // attempted (reported above); other sources still run.
            break;
          }
        }
      }

      // A create may have landed even when it reported failure, so every exit
      // after the first attempt refreshes the cached playlist list.
      if (writeAttempted) invalidatePlaylistState(req.user.id);

      if (playlists.length === 0) {
        const allSkipped = skippedCount === playlistIds.length;
        let status;
        let body;
        let errorCode;
        if (allSkipped) {
          status = 400;
          body = { error: 'No selected playlists had public streamable tracks to clone.', errors };
          errorCode = 'NOTHING_TO_CLONE';
        } else if (partialPlaylists.length > 0 || writeAttempted) {
          status = upstreamFailure ? 502 : 500;
          body = {
            ...(upstreamFailure ? { code: 'SOUNDCLOUD_UNAVAILABLE' } : {}),
            error: 'Some copies may have been partly created — check your playlists before trying again.',
            errors,
            partialPlaylists,
          };
          errorCode = upstreamFailure ? 'SOUNDCLOUD_UNAVAILABLE' : 'CLONE_FAILED';
        } else if (upstreamFailure) {
          status = 502;
          body = {
            code: 'SOUNDCLOUD_UNAVAILABLE',
            error: 'SoundCloud is having trouble right now. Nothing was changed — try again in a minute.',
            errors,
          };
          errorCode = 'SOUNDCLOUD_UNAVAILABLE';
        } else {
          status = 400;
          body = { error: 'None of the selected playlists could be cloned.', errors };
          errorCode = 'ALL_ITEMS_FAILED';
        }
        logOperation({
          userId: req.user.id,
          action: 'followed-playlist-clone',
          itemCount: playlistIds.length,
          trackCount: acceptedTotal,
          status: 'error',
          errorCode,
          playlistIds: [...playlistIds, ...partialPlaylists.map(p => p.id)],
          targetUserIds: [Number(req.params.userId)],
        });
        return res.status(status).json(body);
      }

      logOperation({
        userId: req.user.id,
        action: 'followed-playlist-clone',
        itemCount: playlistIds.length,
        trackCount: acceptedTotal,
        status: errors.length > 0 ? 'partial' : 'success',
        playlistIds: [...playlistIds, ...playlists.map(p => p.id), ...partialPlaylists.map(p => p.id)],
        targetUserIds: [Number(req.params.userId)],
      });

      res.status(errors.length > 0 ? 207 : 200).json({
        playlists,
        partialPlaylists: partialPlaylists.length > 0 ? partialPlaylists : undefined,
        errors: errors.length > 0 ? errors : undefined,
        stats: {
          sourceUserId: Number(req.params.userId),
          sourceUsername: targetUser.username,
          sourcePlaylists: playlistIds.length,
          fetchedTotal,
          acceptedTotal,
          numPlaylistsCreated: playlists.length,
          perPlaylistCounts,
        },
      });
    } catch (error) {
      logger.error('Clone followed playlists error:', safeError(error));
      // An upstream SoundCloud 403 also carries status 403; only our own
      // authorization check sets NOT_FOLLOWED.
      if (error?.code === 'NOT_FOLLOWED') {
        return res.status(403).json({ error: 'Choose a user you follow to clone their public playlists.' });
      }
      // Per-item failures are handled in the loop, but an unforeseen throw
      // after a create must not claim nothing changed or skip the refresh.
      if (writeAttempted) invalidatePlaylistState(req.user.id);
      const mapped = scErrorResponse(error, { writeAttempted });
      if (mapped) return res.status(mapped.status).json(mapped.body);
      res.status(500).json({ error: 'Failed to clone followed user playlists' });
    }
  }
);

/**
 * POST /api/playlists/from-likes
 * Create playlist(s) from liked tracks, or append to an existing playlist.
 * Uses 100-track batches. If >500 tracks, creates multiple playlists.
 */
router.post('/playlists/from-likes', authenticateUser, heavyOperationRateLimiter, validateCreateFromLikes, markRunStart('from-likes'), async (req, res) => {
  // Set immediately BEFORE each create or PUT (see the merge handler).
  let writeAttempted = false;
  try {
    const { title, trackIds, targetPlaylistId } = req.body;

    // ── ADD TO EXISTING PLAYLIST ──────────────────────────────────────────────
    if (targetPlaylistId) {
      // Fetch existing target playlist tracks (guarded: all access levels,
      // short read refused — see readPlaylistForRewrite).
      const { playlist: targetPlaylist, ids: existingIds } = await readPlaylistForRewrite(
        soundcloudClient, req.accessToken, req.refreshToken, targetPlaylistId,
      ).catch(tagPlaylistReadFailure(targetPlaylistId));
      assertAppendable(existingIds);
      const existingTrackCount = existingIds.length;

      // Merge: preserve existing order, append new unique tracks
      const { mergedIds, addedCount } = mergeIntoExisting(existingIds, trackIds);

      // Split into 500-track chunks
      const chunks = splitIntoChunks(mergedIds, MAX_TRACKS_PER_PLAYLIST);
      const targetChunk = chunks[0] || [];
      const overflowChunks = chunks.slice(1);

      // Grow the target from its existing length, never from zero, so a failed
      // later write cannot leave it shorter than it was (see writeGrowingPrefix).
      await writeGrowingPrefix({
        ids: targetChunk,
        floor: existingIds.length,
        batchSize: 100,
        write: (prefix) => {
          writeAttempted = true;
          return soundcloudClient.addTracksToPlaylist(
            req.accessToken,
            req.refreshToken,
            targetPlaylistId,
            prefix
          );
        },
      });

      // Create overflow playlists for tracks beyond 500
      const overflowPlaylists = [];
      const baseTitle = targetPlaylist.title || 'Playlist';
      for (let j = 0; j < overflowChunks.length; j++) {
        await sleep(SC_PLAYLIST_PACING_MS);
        const overflowTitle = `${baseTitle} (overflow ${j + 1})`;
        writeAttempted = true;
        const overflowPlaylist = await createPlaylistFromTrackIds(
          req.accessToken,
          req.refreshToken,
          overflowChunks[j],
          overflowTitle,
          `Overflow from adding likes to "${baseTitle}"`
        );
        overflowPlaylists.push({ id: overflowPlaylist.id, title: overflowTitle, permalink_url: overflowPlaylist.permalink_url, trackCount: overflowChunks[j].length });
      }

      logOperation({
        userId: req.user.id,
        action: 'from-likes',
        trackCount: addedCount,
        status: 'success',
        playlistIds: [targetPlaylistId, ...overflowPlaylists.map(p => p.id)],
        trackIds,
      });
      // Client sends bare IDs — the catalog learns their names via enrichment
      piggybackEnrichment(trackIds, req.accessToken, req.refreshToken);
      invalidatePlaylistState(req.user.id);

      return res.json({
        playlist: { id: targetPlaylistId, title: targetPlaylist.title },
        overflowPlaylists: overflowPlaylists.length > 0 ? overflowPlaylists : undefined,
        totalTracks: mergedIds.length,
        addedCount,
        existingTrackCount,
      });
    }
    // ── END ADD TO EXISTING ───────────────────────────────────────────────────

    const baseTitle = title?.trim() || `My Liked Tracks - ${new Date().toLocaleDateString()}`;

    if (trackIds.length <= MAX_TRACKS_PER_PLAYLIST) {
      writeAttempted = true;
      const newPlaylist = await createPlaylistFromTrackIds(
        req.accessToken,
        req.refreshToken,
        trackIds,
        baseTitle,
        `Playlist created from ${trackIds.length} liked tracks`
      );
      res.json({
        playlistId: newPlaylist.id,
        permalink_url: newPlaylist.permalink_url,
        playlist: { id: newPlaylist.id, title: baseTitle, permalink_url: newPlaylist.permalink_url },
        totalTracks: trackIds.length
      });
      logOperation({
        userId: req.user.id,
        action: 'from-likes',
        trackCount: trackIds.length,
        status: 'success',
        playlistIds: [newPlaylist.id],
        trackIds,
      });
      piggybackEnrichment(trackIds, req.accessToken, req.refreshToken);
      invalidatePlaylistState(req.user.id);
      return;
    }

    const numPlaylists = Math.ceil(trackIds.length / MAX_TRACKS_PER_PLAYLIST);
    const createdPlaylists = [];

    for (let i = 0; i < numPlaylists; i++) {
      const startIdx = i * MAX_TRACKS_PER_PLAYLIST;
      const endIdx = Math.min(startIdx + MAX_TRACKS_PER_PLAYLIST, trackIds.length);
      const chunk = trackIds.slice(startIdx, endIdx);
      const playlistTitle = numPlaylists > 1
        ? `${baseTitle} (${i + 1}/${numPlaylists})`
        : baseTitle;
      const description = `Playlist created from liked tracks${numPlaylists > 1 ? ` - Part ${i + 1} of ${numPlaylists}` : ''}`;

      writeAttempted = true;
      const newPlaylist = await createPlaylistFromTrackIds(
        req.accessToken,
        req.refreshToken,
        chunk,
        playlistTitle,
        description
      );

      createdPlaylists.push({
        id: newPlaylist.id,
        title: playlistTitle,
        permalink_url: newPlaylist.permalink_url,
        trackCount: chunk.length
      });

      if (i < numPlaylists - 1) await sleep(SC_PLAYLIST_PACING_MS);
    }

    res.json({
      playlists: createdPlaylists,
      totalTracks: trackIds.length,
      numPlaylistsCreated: numPlaylists
    });
    logOperation({
      userId: req.user.id,
      action: 'from-likes',
      trackCount: trackIds.length,
      status: 'split',
      playlistIds: createdPlaylists.map(p => p.id),
      trackIds,
    });
    piggybackEnrichment(trackIds, req.accessToken, req.refreshToken);
    invalidatePlaylistState(req.user.id);
    return;
  } catch (error) {
    if (error instanceof PlaylistReadIncompleteError || error instanceof PlaylistTooLargeError) {
      return res.status(409).json({ error: error.message });
    }
    invalidatePlaylistState(req.user.id);
    logger.error('Create playlist from likes error:', safeError(error));
    // Only the target read is tagged, so a 404 on a write stays a 500.
    const mapped = scErrorResponse(error, {
      writeAttempted,
      notFound: error?.scPlaylistId != null && !writeAttempted
        ? {
          status: 409,
          playlistId: error.scPlaylistId,
          error: 'The playlist you chose no longer exists on SoundCloud. Your playlist list has been refreshed — pick again. Nothing was changed.',
        }
        : null,
    });
    if (mapped) return res.status(mapped.status).json(mapped.body);
    res.status(500).json({ error: 'Failed to create playlist from likes' });
  }
});

/**
 * POST /api/sort/apply — Sort Likes: file marked tracks into ONE destination.
 *
 * Sort Likes is admin-only for now (Cole, 2026-11-16): all three of its
 * routes run adminAuth right after authenticateUser, and the page renders
 * nothing for other accounts.
 *
 * Body: `{ playlistId }` for an existing playlist or `{ title, description? }`
 * for a new one, plus `trackIds`. The client calls this once per destination,
 * in turn, and records each success in its saved session, so a commit that is
 * interrupted resumes without writing a destination twice.
 *
 * Existing targets go through the same guards as every append writer:
 * readPlaylistForRewrite (all-access read, short read refused),
 * assertAppendable (over 500 refused before any write) and writeGrowingPrefix
 * with the existing length as floor. Tracks already present are not written
 * and count as filed. What does not fit under 500 goes into new playlists
 * "<title> (2)", "(3)", … (planSortApply).
 *
 * `filedTrackIds` is the set the client may unlike: every id now in the
 * target or an overflow. On a failure after some writes, the 502 carries the
 * playlists finished so far and the ids they hold, so nothing written is
 * forgotten and nothing unwritten is unliked.
 *
 * Middleware order: validator before limiter, so a cross-site form post (an
 * empty body under express.json()) dies at the validator and cannot spend a
 * real user's budget. sortCommitLimiter is per user and must follow
 * authenticateUser.
 */
router.post('/sort/apply', authenticateUser, adminAuth, validateSortApply, sortCommitLimiter, async (req, res) => {
  const elapsed = startOperationTimer();
  let writeAttempted = false;
  const playlists = [];
  const filed = [];
  try {
    const { playlistId, title, description } = req.body;
    let existingIds = [];
    let target = null;
    if (playlistId) {
      ({ playlist: target, ids: existingIds } = await readPlaylistForRewrite(
        soundcloudClient, req.accessToken, req.refreshToken, playlistId,
      ).catch(tagPlaylistReadFailure(playlistId)));
      assertAppendable(existingIds);
    }

    const plan = planSortApply({ existingIds, trackIds: req.body.trackIds });
    const baseTitle = target ? (target.title || 'Playlist') : title;
    const newDescription = description || SORT_DEFAULT_DESCRIPTION;

    if (target) {
      if (plan.intoTarget.length > 0) {
        await writeGrowingPrefix({
          ids: [...existingIds, ...plan.intoTarget],
          floor: existingIds.length,
          batchSize: 100,
          write: (prefix) => {
            writeAttempted = true;
            return soundcloudClient.addTracksToPlaylist(req.accessToken, req.refreshToken, playlistId, prefix);
          },
        });
      }
      filed.push(...plan.alreadyPresent, ...plan.intoTarget);
      playlists.push({
        id: playlistId,
        title: baseTitle,
        permalink_url: target.permalink_url ?? null,
        trackCount: plan.intoTarget.length,
        created: false,
      });
    } else {
      writeAttempted = true;
      const created = await createPlaylistFromTrackIds(
        req.accessToken, req.refreshToken, plan.intoTarget, baseTitle, newDescription,
      );
      filed.push(...plan.intoTarget);
      playlists.push({
        id: created.id,
        title: baseTitle,
        permalink_url: created.permalink_url ?? null,
        trackCount: plan.intoTarget.length,
        created: true,
      });
    }

    for (let i = 0; i < plan.overflowChunks.length; i++) {
      await sleep(SC_PLAYLIST_PACING_MS);
      const chunk = plan.overflowChunks[i];
      const overflowTitle = sortOverflowTitle(baseTitle, i);
      writeAttempted = true;
      const created = await createPlaylistFromTrackIds(
        req.accessToken, req.refreshToken, chunk, overflowTitle,
        description || `Overflow from "${baseTitle}" (500-track limit)`,
      );
      filed.push(...chunk);
      playlists.push({ id: created.id, title: overflowTitle, permalink_url: created.permalink_url ?? null, trackCount: chunk.length, created: true });
    }

    const added = playlists.reduce((sum, p) => sum + p.trackCount, 0);
    invalidatePlaylistState(req.user.id);
    logOperation({
      req,
      action: 'sort-likes-apply',
      itemCount: playlists.length,
      trackCount: added,
      status: 'success',
      durationMs: elapsed(),
      playlistIds: playlists.map((p) => p.id),
      trackIds: filed,
      metadata: { newPlaylist: !target, alreadyPresent: plan.alreadyPresent.length, overflow: plan.overflowChunks.length },
    });
    res.json({ playlists, added, alreadyPresent: plan.alreadyPresent.length, filedTrackIds: filed });
  } catch (error) {
    if (writeAttempted) invalidatePlaylistState(req.user.id);
    logger.error('Sort apply error:', safeError(error));
    logOperation({
      req,
      action: 'sort-likes-apply',
      status: 'error',
      durationMs: elapsed(),
      playlistIds: playlists.map((p) => p.id),
      trackIds: filed.length ? filed : undefined,
      errorCode: error?.code || error?.name || 'SORT_APPLY_FAILED',
      errorMessage: safeError(error).message,
    });
    if (error instanceof PlaylistReadIncompleteError) {
      return res.status(409).json({ code: 'PLAYLIST_READ_INCOMPLETE', error: error.message });
    }
    if (error instanceof PlaylistTooLargeError) {
      return res.status(409).json({ code: 'PLAYLIST_TOO_LARGE', error: error.message });
    }
    const partial = error?.partialPlaylist;
    if (playlists.length > 0 || partial) {
      return res.status(502).json({
        code: 'PARTIAL_APPLY',
        error: partial
          ? `SoundCloud stopped partway through. "${partial.title}" was created with the first ${partial.tracksWritten} tracks — check it before trying again.`
          : 'SoundCloud stopped partway through. The playlists listed were finished; the rest were not.',
        playlists,
        partialPlaylist: partial ?? null,
        filedTrackIds: filed,
      });
    }
    const mapped = scErrorResponse(error, {
      writeAttempted,
      notFound: error?.scPlaylistId != null && !writeAttempted
        ? {
          status: 409,
          playlistId: error.scPlaylistId,
          error: 'That playlist no longer exists on SoundCloud. Nothing was changed.',
        }
        : null,
    });
    if (mapped) return res.status(mapped.status).json(mapped.body);
    res.status(500).json({ error: 'Failed to add the tracks' });
  }
});

/**
 * POST /api/sort/unlike — Sort Likes: unlike tracks that were filed.
 *
 * ≤100 per call, sequential, paced with SC_BULK_PACING_MS like bulk-unlike.
 * Unlike bulk-unlike it stops at the first 429 that survives scRequest's own
 * retries and returns the untried tracks as `skipped` with `rateLimited`, so
 * the client stops too instead of spending ~4.6 s per doomed call. It also
 * stops when the client disconnects. The client only ever sends ids the
 * server reported as filed (`filedTrackIds` from /sort/apply).
 */
router.post('/sort/unlike', authenticateUser, adminAuth, validateSortUnlike, sortCommitLimiter, async (req, res) => {
  const userId = req.user.id;
  const elapsed = startOperationTimer();
  let clientDisconnected = false;
  res.on('close', () => {
    if (!res.writableEnded) clientDisconnected = true;
  });
  try {
    const trackIds = [...new Set(req.body.trackIds)];
    const results = [];
    let rateLimited = false;
    // Kept for the server log; each result carries fixed text only.
    let firstError;
    let anyFailed = false;
    for (let i = 0; i < trackIds.length; i++) {
      const trackId = trackIds[i];
      if (rateLimited || clientDisconnected) {
        results.push({ trackId, status: 'skipped' });
        continue;
      }
      try {
        await soundcloudClient.unlikeTrack(req.accessToken, req.refreshToken, trackId);
        results.push({ trackId, status: 'ok' });
      } catch (err) {
        if (!anyFailed) firstError = err;
        anyFailed = true;
        results.push({ trackId, status: 'error', error: scItemErrorText(err, 'Unlike failed') });
        if (scErrorStatus(err) === 429) {
          rateLimited = true;
          continue;
        }
      }
      if (i < trackIds.length - 1) await sleep(SC_BULK_PACING_MS);
    }

    const removed = results.filter((r) => r.status === 'ok').map((r) => r.trackId);
    if (!clientDisconnected) res.json({ results, rateLimited });
    const failed = results.filter((r) => r.status === 'error').length;
    logOperation({
      userId,
      action: 'sort-likes-unlike',
      trackCount: removed.length,
      itemCount: results.length,
      status: failed > 0 && removed.length === 0 ? 'error' : 'success',
      durationMs: elapsed(),
      clientInfo: extractClientInfo(req),
      trackIds: removed,
      errorCode: failed > 0 && removed.length === 0 ? (rateLimited ? 'RATE_LIMITED' : 'ALL_ITEMS_FAILED') : undefined,
      metadata: { total: results.length, removed: removed.length, failed, ...(rateLimited && { rateLimited: true }) },
    });
    const cachedLikes = requestCache.get('likes', userId, 'default');
    if (Array.isArray(cachedLikes?.collection)) {
      const processed = new Set(removed);
      harvestTracks(cachedLikes.collection.filter((t) => t && processed.has(t.id)));
    }
    invalidateUserCollections(userId, ['likes']);
    if (anyFailed) logFailure('Sort unlike: items failed', { failed }, { first: firstError });
  } catch (error) {
    logger.error('Sort unlike error:', safeError(error));
    invalidateUserCollections(userId, ['likes']);
    if (!res.headersSent) res.status(500).json({ error: 'Unlike failed' });
  }
});

/**
 * GET /api/tracks/:id/stream — a playable CDN link for the Sort Likes
 * preview player (option B). See soundcloudClient.getStreamLink for the
 * format order and the host checks. The link is signed and short-lived, so
 * the client asks for it just before playing, never ahead of time.
 * Per-user trackStreamLimiter (600/hour): sorting is listening.
 */
router.get('/tracks/:id/stream', authenticateUser, adminAuth, validateTrackStream, trackStreamLimiter, instrumentRead('track-stream'), async (req, res) => {
  try {
    const link = await soundcloudClient.getStreamLink(req.accessToken, req.refreshToken, req.params.id);
    res.set('Cache-Control', 'no-store');
    res.json(link);
  } catch (error) {
    if (error?.code === 'NO_STREAM') {
      return res.status(404).json({ code: 'NO_STREAM', error: 'SoundCloud has no playable stream for this track.' });
    }
    if (error?.code === 'STREAM_HOST') {
      logger.warn('Track stream refused: unexpected host');
      return res.status(502).json({ code: 'STREAM_HOST', error: 'SoundCloud answered with a stream we do not play. Try the embed player.' });
    }
    logger.error('Track stream error:', safeError(error));
    const mapped = scErrorResponse(error, { writeAttempted: false });
    if (mapped) return res.status(mapped.status).json(mapped.body);
    res.status(500).json({ error: 'Failed to get a stream for this track' });
  }
});

/**
 * Split by genre (admin-only for now, like Sort Likes; see
 * .claude/rules/genre-split.md).
 *
 * POST /api/genres/classify — which group each track belongs to, from its
 * `genre` and `tag_list` text. Pure: no SoundCloud call, nothing stored. The
 * rules live on the server so the browser never carries a second copy.
 */
router.post('/genres/classify', authenticateUser, adminAuth, validateGenreClassify, genreClassifyLimiter, (req, res) => {
  res.json(classifyTracks(req.body.tracks));
});

const SPLIT_DESCRIPTION = 'Split by genre';
const SPLIT_NOTHING_AVAILABLE = 'None of these tracks can be played on SoundCloud any more';
const SPLIT_GROUP_FAILED = 'SoundCloud refused this playlist';

/**
 * POST /api/playlists/split — create one new private playlist per group.
 * Body: { groups: [{ title, trackIds }], source?, run? }
 *
 * Only ever creates: it never writes to a playlist that existed before the
 * call and never unlikes, so the source is untouched whatever happens.
 *
 * Every id is read back first; one SoundCloud no longer serves (deleted, or
 * blocked where the user is) is counted as `missing` instead of silently
 * shortening a playlist. Groups are written in order, one playlist at a
 * time, a group past 500 tracks as "(i/n)" parts. One row per group:
 *   created      every part exists;
 *   failed       with a fixed phrase, and any playlists that do exist
 *                (`incomplete` marks a half-filled one). Later groups still run;
 *   not_started  the rate limit or an outage stopped the run before it.
 * Always 200 once the read succeeded: the rows are the answer.
 */
router.post('/playlists/split', authenticateUser, adminAuth, validateGenreSplit, genreSplitLimiter, markRunStart('split-by-genre'), async (req, res) => {
  const elapsed = startOperationTimer();
  const { groups, source = null } = req.body;
  let writeAttempted = false;
  const results = [];
  try {
    const found = new Set();
    const allIds = [...new Set(groups.flatMap((g) => g.trackIds))];
    const tracksRead = [];
    await mapWithConcurrency(splitIntoChunks(allIds, 50), SC_READ_CONCURRENCY, async (ids) => {
      const got = await soundcloudClient.getTracksByIds(req.accessToken, req.refreshToken, ids);
      for (const track of got) {
        const id = extractNumericId(track?.id ?? track?.urn);
        if (id != null && track.access !== 'blocked') {
          found.add(id);
          tracksRead.push(track);
        }
      }
    });
    harvestTracks(tracksRead);

    let stopped = null;
    for (const group of groups) {
      const available = group.trackIds.filter((id) => found.has(id));
      const row = {
        title: group.title,
        status: 'not_started',
        playlists: [],
        added: 0,
        missing: group.trackIds.length - available.length,
      };
      results.push(row);
      if (stopped) continue;
      if (available.length === 0) {
        row.status = 'failed';
        row.error = SPLIT_NOTHING_AVAILABLE;
        continue;
      }
      try {
        for (const part of planGroupParts(group.title, available)) {
          if (writeAttempted) await sleep(SC_PLAYLIST_PACING_MS);
          writeAttempted = true;
          const created = await createPlaylistFromTrackIds(
            req.accessToken, req.refreshToken, part.trackIds, part.title, SPLIT_DESCRIPTION, { sharing: 'private' },
          );
          row.playlists.push({
            id: created.id,
            title: part.title,
            permalink_url: created.permalink_url ?? null,
            trackCount: part.trackIds.length,
            trackIds: part.trackIds,
          });
          row.added += part.trackIds.length;
        }
        row.status = 'created';
      } catch (error) {
        logger.error('Split by genre group error:', safeError(error));
        const partial = error?.partialPlaylist;
        if (partial) {
          row.playlists.push({
            id: partial.id,
            title: partial.title,
            permalink_url: partial.permalink_url ?? null,
            trackCount: partial.tracksWritten,
            incomplete: true,
          });
          row.added += partial.tracksWritten;
        }
        row.status = 'failed';
        row.error = scItemErrorText(error, SPLIT_GROUP_FAILED);
        const kind = classifyScError(error);
        if (kind === 'rate_limited' || kind === 'upstream_unavailable') stopped = kind;
      }
    }

    if (writeAttempted) invalidatePlaylistState(req.user.id);
    const made = results.flatMap((r) => r.playlists);
    const count = (status) => results.filter((r) => r.status === status).length;
    logOperation({
      req,
      action: 'split-by-genre',
      itemCount: made.length,
      trackCount: results.reduce((sum, r) => sum + r.added, 0),
      status: made.length > 0 ? 'success' : 'error',
      durationMs: elapsed(),
      playlistIds: made.map((p) => p.id),
      trackIds: made.flatMap((p) => p.trackIds ?? []),
      ...(made.length === 0 && { errorCode: stopped ? `SPLIT_${stopped.toUpperCase()}` : 'SPLIT_NOTHING_CREATED' }),
      metadata: {
        source,
        groups: groups.length,
        created: count('created'),
        failed: count('failed'),
        notStarted: count('not_started'),
        missing: results.reduce((sum, r) => sum + r.missing, 0),
      },
    });
    res.json({
      results: results.map((r) => ({
        ...r,
        playlists: r.playlists.map(({ trackIds: _ids, ...rest }) => rest),
      })),
      rateLimited: stopped === 'rate_limited',
      stopped: stopped !== null,
    });
  } catch (error) {
    // Only the read of the track ids throws here: nothing was written.
    logger.error('Split by genre error:', safeError(error));
    logOperation({
      req,
      action: 'split-by-genre',
      status: 'error',
      durationMs: elapsed(),
      errorCode: error?.code || error?.name || 'SPLIT_READ_FAILED',
      metadata: { source, groups: groups.length },
    });
    const mapped = scErrorResponse(error, { writeAttempted: false });
    if (mapped) return res.status(mapped.status).json(mapped.body);
    res.status(500).json({ error: 'Failed to check the tracks. Nothing was created.' });
  }
});

/**
 * DELETE /api/playlists/:id
 * Delete a user-owned playlist via the SoundCloud API
 */
router.delete('/playlists/:id', authenticateUser, validateDeletePlaylist, async (req, res) => {
  try {
    const playlistId = req.params.id;
    await soundcloudClient.deletePlaylist(req.accessToken, req.refreshToken, playlistId);
    logOperation({ userId: req.user.id, action: 'delete-playlist', itemCount: 1, status: 'success', playlistIds: [playlistId] });
    invalidatePlaylistState(req.user.id);
    res.json({ ok: true });
  } catch (error) {
    logger.error('Delete playlist error:', safeError(error));
    const status = error?.status || error?.statusCode || 500;
    res.status(typeof status === 'number' && status >= 400 && status < 600 ? status : 500)
      .json({ error: 'Failed to delete playlist' });
  }
});

/**
 * GET /api/tracks/search
 * Search SoundCloud tracks by genre, tags, and other filters
 */
router.get('/tracks/search', authenticateUser, validateTrackSearch, async (req, res) => {
  try {
    const { genres, tags, q, bpm_from, bpm_to, duration_from, duration_to, limit, offset } = req.query;
    const params = {};
    if (genres) params.genres = genres;
    if (tags) params.tags = tags;
    if (q) params.q = q;
    if (bpm_from) params.bpm_from = Number(bpm_from);
    if (bpm_to) params.bpm_to = Number(bpm_to);
    if (duration_from) params.duration_from = Number(duration_from);
    if (duration_to) params.duration_to = Number(duration_to);
    params.limit = limit ? Math.min(Number(limit), 200) : 50;
    if (offset) params.offset = Number(offset);

    const data = await soundcloudClient.searchTracks(req.accessToken, req.refreshToken, params);
    harvestTracks(Array.isArray(data.collection) ? data.collection : []);
    const collection = (Array.isArray(data.collection) ? data.collection : [])
      .map(normalizeResource)
      .filter(Boolean);

    logOperation({
      userId: req.user.id,
      action: 'genre-search',
      itemCount: collection.length,
      status: 'success',
      trackIds: collection.map(t => t.id).filter(id => id != null),
      // The search intent itself is signal: what users look for, not just what they got
      metadata: {
        ...(genres ? { genres } : {}),
        ...(tags ? { tags } : {}),
        ...(q ? { q } : {}),
        ...(bpm_from ? { bpmFrom: Number(bpm_from) } : {}),
        ...(bpm_to ? { bpmTo: Number(bpm_to) } : {}),
      },
    });

    res.json({
      collection,
      next_href: data.next_href || null,
      total_results: data.total_results || null,
    });
  } catch (error) {
    logger.error('Track search error:', safeError(error));
    res.status(500).json({ error: 'Failed to search tracks' });
  }
});

/**
 * What the set → playlist page needs to know about a SoundCloud track to rank
 * it against a tracklist line and show it for review. `access` is kept so a
 * 30-second preview is never pre-selected.
 */
function setlistCandidate(track) {
  const id = extractNumericId(track?.id ?? track?.urn);
  if (id == null) return null;
  return {
    id,
    title: String(track.title ?? ''),
    user: { username: String(track.user?.username ?? '') },
    duration: Number.isFinite(track.duration) ? track.duration : null,
    access: track.access ?? null,
    permalink_url: track.permalink_url ?? null,
    artwork_url: track.artwork_url ?? null,
  };
}

/**
 * POST /api/setlists/match
 *
 * One SoundCloud read per tracklist line: a search (`query`) or a resolve
 * (`url`). The tracklist itself was pasted by the user — 1001Tracklists
 * answers server fetches with a captcha, so nothing here requests that site
 * (docs/internal/STATE.md, 2026-11-02). Returns up to five candidates per
 * line; the client ranks them and the user confirms before anything is
 * written. ≤25 lines per call keeps it a bounded read on the 60/hour library
 * budget, like /library/audit. A line that fails reports its own error.
 */
router.post('/setlists/match', authenticateUser, instrumentRead('setlist-match'), validateSetlistMatch, libraryReadRateLimiter, async (req, res) => {
  try {
    const { entries } = req.body;
    const harvested = [];
    const results = await mapWithConcurrency(entries, SC_READ_CONCURRENCY, async (entry) => {
      try {
        if (entry.url) {
          const cleaned = sanitizeUrl(entry.url);
          if (!cleaned) return { position: entry.position, candidates: [], error: 'Not a SoundCloud link' };
          const resource = await soundcloudClient.resolveAny(req.accessToken, req.refreshToken, cleaned);
          if (resource?.kind !== 'track') return { position: entry.position, candidates: [], error: 'That link is not a track' };
          harvested.push(resource);
          return { position: entry.position, candidates: [setlistCandidate(resource)].filter(Boolean) };
        }
        const data = await soundcloudClient.searchTracks(req.accessToken, req.refreshToken, { q: entry.query, limit: 5 });
        const tracks = Array.isArray(data?.collection) ? data.collection : [];
        harvested.push(...tracks);
        return { position: entry.position, candidates: tracks.map(setlistCandidate).filter(Boolean) };
      } catch (error) {
        const kind = classifyScError(error);
        logger.warn('Setlist match line failed', { kind, ...safeError(error) });
        const message = kind === 'not_found'
          ? 'Not found on SoundCloud, or private'
          : 'SoundCloud did not answer for this line — try matching again';
        return { position: entry.position, candidates: [], error: message };
      }
    });
    harvestTracks(harvested);
    res.json({ results });
  } catch (error) {
    logger.error('Setlist match error:', safeError(error));
    res.status(500).json({ error: 'Failed to match the tracklist' });
  }
});

/**
 * POST /api/setlists/playlist
 *
 * Creates one playlist from the tracks the user confirmed, in set order, with
 * the tracklist ("Artist - Title" per line) as its description. The
 * description lists exactly what went in: duplicates keep their first
 * position, and every id is re-read first so a track deleted since the review
 * is reported as missing instead of named in a description it is not in.
 */
router.post('/setlists/playlist', authenticateUser, validateSetlistPlaylist, heavyOperationRateLimiter, async (req, res) => {
  let writeAttempted = false;
  try {
    const { title, sourceUrl, tracks } = req.body;
    const { kept, duplicates } = dedupeTracks(tracks);

    // Default access (playable,preview): a track blocked where the user is
    // cannot be played from their playlist, so it is reported, not added.
    const found = new Map();
    const chunks = splitIntoChunks(kept.map((t) => t.id), 50);
    await mapWithConcurrency(chunks, SC_READ_CONCURRENCY, async (ids) => {
      const got = await soundcloudClient.getTracksByIds(req.accessToken, req.refreshToken, ids);
      for (const track of got) {
        const id = extractNumericId(track?.id ?? track?.urn);
        if (id != null && track.access !== 'blocked') found.set(id, track);
      }
    });
    harvestTracks([...found.values()]);

    const added = kept.filter((t) => found.has(t.id));
    const missing = kept.filter((t) => !found.has(t.id)).map(({ id, label }) => ({ id, label }));
    if (added.length === 0) {
      return res.status(409).json({
        code: 'SETLIST_NOTHING_AVAILABLE',
        error: 'None of these tracks can be played on SoundCloud any more. Nothing was created.',
        missing,
      });
    }

    const { description, omitted } = buildSetlistDescription(added.map((t) => t.label), {
      sourceUrl: sourceUrl || null,
      reserve: TRACK_TOOLKIT_PLAYLIST_FOOTER.length + 2,
    });

    writeAttempted = true;
    const playlist = await createPlaylistFromTrackIds(
      req.accessToken,
      req.refreshToken,
      added.map((t) => t.id),
      title,
      description,
    );

    logOperation({
      userId: req.user.id,
      action: 'setlist-to-playlist',
      trackCount: added.length,
      status: 'success',
      playlistIds: [playlist.id],
      trackIds: added.map((t) => t.id),
      metadata: {
        source: sourceUrl ? '1001tracklists' : null,
        requested: tracks.length,
        missing: missing.length,
        duplicates: duplicates.length,
        descriptionOmitted: omitted,
      },
    });
    invalidatePlaylistState(req.user.id);

    res.json({
      playlist: { id: playlist.id, title, permalink_url: playlist.permalink_url ?? null },
      added: added.length,
      missing,
      duplicates: duplicates.map(({ id, label }) => ({ id, label })),
      descriptionOmitted: omitted,
    });
  } catch (error) {
    invalidatePlaylistState(req.user.id);
    logger.error('Setlist playlist error:', safeError(error));
    const partial = error?.partialPlaylist;
    if (partial) {
      return res.status(502).json({
        code: 'PARTIAL_PLAYLIST',
        error: `SoundCloud stopped partway through. "${partial.title}" was created with the first ${partial.tracksWritten} tracks — check it before trying again.`,
        partialPlaylist: partial,
      });
    }
    const mapped = scErrorResponse(error, { writeAttempted });
    if (mapped) return res.status(mapped.status).json(mapped.body);
    res.status(500).json({ error: 'Failed to create the playlist' });
  }
});

/**
 * POST /api/playlists/deduplicate
 * Remove duplicates from a playlist
 */
// Smart Deduplication removed

/**
 * POST /api/resolve/batch
 * Resolve multiple SoundCloud URLs at once
 */
router.post('/resolve/batch', authenticateUser, heavyOperationRateLimiter, validateBatchResolve, async (req, res) => {
  try {
    const useV2 = isResolveV2(req);
    const { urls } = req.body;
    const results = [];
    // v1-normalized resources for logging + harvest, regardless of response version
    const resolvedResources = [];

    // Bounded concurrency rather than one-at-a-time. These resolves are
    // independent, and the previous serial loop cost up to 50 round trips
    // (each potentially a 302 double-hop) inside a single request.
    const settled = await mapWithConcurrency(urls, SC_READ_CONCURRENCY, async (rawUrl, index) => {
      const url = sanitizeUrl(rawUrl);
      if (!url) {
        return { result: { url: rawUrl, status: 'error', error: 'Invalid SoundCloud URL' }, index };
      }

      // Check cache first. Entries are { v1, v2 }, both built from the raw
      // resource when it was cached (see resolve-cache.js); v2 cannot be
      // rebuilt from v1, which carries `type`, not `kind`.
      const cached = getCachedResolve(url);
      if (cached) {
        const cachedData = useV2 ? (cached.v2 || cached.v1) : cached.v1;
        return { result: { url: rawUrl, status: 'ok', data: cachedData }, index, resource: cached.v1 };
      }

      // What the attempt with the user's token threw, if it threw. It picks
      // the phrase when the public retry fails too, and the run's log lines
      // describe it: as `failure.first` on a link that failed, as `covered`
      // on one the public retry resolved.
      let authFailure = null;
      try {
        let resource;
        try {
          resource = await soundcloudClient.resolveAny(req.accessToken, req.refreshToken, url);
        } catch (authErr) {
          authFailure = { error: authErr };
          // Only retry publicly when a public resolve could plausibly succeed.
          // Retrying on a 429 or a timeout doubles the cost of exactly the
          // situation that produced the failure.
          if (!shouldRetryPublicly(authErr)) throw authErr;
          resource = await soundcloudClient.resolvePublic(url);
        }
        const normalizedV1 = normalizeResource(resource);
        if (normalizedV1) {
          if (normalizedV1.type === 'track') harvestTracks([resource]);
          else if (normalizedV1.type === 'playlist') harvestPlaylists([resource]);
          const normalizedV2 = normalizeResourceV2(resource);
          // Shared, URL-keyed cache: public resources and user profiles only.
          if (isShareableResolve(resource)) {
            setCachedResolve(url, { v1: normalizedV1, v2: normalizedV2 });
          }
          const payload = useV2 ? normalizedV2 : normalizedV1;
          return { result: { url: rawUrl, status: 'ok', data: payload }, index, resource: normalizedV1, covered: authFailure };
        }
        return {
          result: { url: rawUrl, status: 'error', error: 'Could not parse resource' },
          index,
          failure: authFailure ? { first: authFailure.error, public: null } : undefined,
        };
      } catch (err) {
        // `err` is the public attempt's failure when one was made and it is
        // not the error just caught above; otherwise it is the only failure.
        const firstErr = authFailure ? authFailure.error : err;
        const publicErr = authFailure && err !== authFailure.error ? { error: err } : null;
        return {
          // Fixed text, chosen from the first failure (see batchResolveErrorText).
          result: { url: rawUrl, status: 'error', error: batchResolveErrorText(firstErr, publicErr?.error) },
          index,
          // For the operation log, unchanged: the message of the last error.
          rawError: rawErrorMessage(err, 'Resolve failed'),
          failure: { first: firstErr, public: publicErr },
        };
      }
    });

    // mapWithConcurrency preserves input order, so results and the harvest list
    // come out in request order regardless of which resolve finished first.
    let firstErrorMessage;
    for (const entry of settled) {
      if (entry.result.status === 'error') firstErrorMessage ??= entry.rawError ?? entry.result.error;
      if (entry.resource) resolvedResources.push(entry.resource);
      results.push(useV2 ? { ...entry.result, index: entry.index } : entry.result);
    }

    const failures = results.filter(r => r.status === 'error').length;

    const resolvedTrackIds = resolvedResources
      .filter(r => r?.type === 'track' && r.id != null)
      .map(r => r.id);
    const resolvedPlaylistIds = resolvedResources
      .filter(r => r?.type === 'playlist' && r.id != null)
      .map(r => r.id);
    if (!useV2) {
      res.json({ results });
    } else {
      res.json({
        results,
        summary: {
          total: results.length,
          ok: results.length - failures,
          error: failures
        },
        meta: {
          version: '2',
          resolved_at: nowIso()
        }
      });
    }
    logOperation({
      userId: req.user.id,
      action: 'batch-resolve',
      itemCount: urls.length,
      status: failures > 0 && failures === results.length ? 'error' : 'success',
      trackIds: resolvedTrackIds,
      playlistIds: resolvedPlaylistIds,
      errorCode: failures > 0 && failures === results.length ? 'ALL_ITEMS_FAILED' : undefined,
      errorMessage: failures > 0 && failures === results.length ? firstErrorMessage : undefined,
      metadata: { total: results.length, succeeded: results.length - failures, failed: failures },
    });

    // Last, and unable to throw. Neither line carries a link or any text a
    // thrower wrote (see safeErrorBrief).
    if (failures > 0) {
      // The first failed link on which something was thrown, with what each
      // of its attempts threw. A link whose resource could not be parsed may
      // have thrown nothing, so a run of only those has the counts alone.
      const firstThrown = settled.find((entry) => entry.failure)?.failure;
      const errors = {};
      if (firstThrown) {
        errors.first = firstThrown.first;
        if (firstThrown.public) errors.firstPublic = firstThrown.public.error;
      }
      logFailure('Batch resolve: links failed', { failed: failures, total: results.length }, errors);
    }
    // Links that resolved, but only publicly, after the signed-in attempt
    // failed with no HTTP status. A 401, 403 or 404 there is the ordinary
    // reason for the retry; no status means a token refresh, the database or
    // the network, which nothing else reports once the link has resolved.
    const covered = settled.filter((entry) => entry.covered && resolveFailureStatus(entry.covered.error) === null);
    if (covered.length > 0) {
      logFailure(
        'Batch resolve: public retry covered a failed signed-in attempt',
        { covered: covered.length, total: results.length },
        { first: covered[0].covered.error },
      );
    }
  } catch (error) {
    logger.error('Batch resolve error:', safeError(error));
    // The response may be out already: the bookkeeping runs after it.
    if (!res.headersSent) res.status(500).json({ error: 'Batch resolve failed' });
  }
});

/**
 * GET /api/activities
 * Get the user's activity/stream feed
 */
router.get('/activities', authenticateUser, instrumentRead('activities'), validateActivities, async (req, res) => {
  try {
    const limit = req.query.limit || 200;
    const payload = await getCachedUserPayload(
      'activities',
      req.user.id,
      `limit=${limit}`,
      async () => {
        const activities = await soundcloudClient.getActivities(req.accessToken, req.refreshToken, limit);
        logger.info(`[/api/activities] Fetched ${activities.length} raw activities`);

        const trackActivities = activities.map(item => {
          if (!item.origin || item.origin.kind !== 'track') return null;
          const normalized = normalizeResource(item.origin);
          if (!normalized || normalized.type !== 'track') return null;

          return {
            type: item.type,
            created_at: item.created_at,
            reposter: item.reposter || null,
            origin: {
              ...normalized,
              duration: normalized.duration_ms,
              user: {
                ...normalized.user,
                username: normalized.user?.username || normalized.username || 'Unknown User'
              }
            }
          };
        }).filter(Boolean);

        logger.info(`[/api/activities] Returning ${trackActivities.length} valid track activities`);
        harvestTracks(trackActivities.map(a => a.origin));
        return { collection: trackActivities };
      },
      CACHE_TTL.activities,
    );
    res.json(payload);
  } catch (error) {
    logger.error('Get activities error:', safeError(error));
    res.status(500).json({ error: 'Failed to fetch activities' });
  }
});

/** One bulk unlike per user at a time (see server/lib/bulk-write.js). */
const bulkUnlikeLock = createUserRunLock();

/**
 * POST /api/likes/tracks/bulk-unlike
 * Unlike up to 100 tracks. Sequential and paced; stops at the first exhausted
 * 429 and treats a 404 as already unliked (runBulkDelete in lib/bulk-write.js).
 */
router.post('/likes/tracks/bulk-unlike', authenticateUser, heavyOperationRateLimiter, validateBulkUnlike, markRunStart('bulk-unlike'), async (req, res) => {
  const userId = req.user.id;
  if (!bulkUnlikeLock.tryAcquire(userId)) {
    return res.status(409).json({ error: 'An unlike is already running for your account. Wait for it to finish.' });
  }
  let clientDisconnected = false;
  res.on('close', () => {
    if (!res.writableEnded) clientDisconnected = true;
  });

  const elapsed = startOperationTimer();
  try {
    const { trackIds } = req.body;
    const { results, rateLimited, aborted, firstError, firstErrorMessage } = await runBulkDelete({
      ids: trackIds,
      idKey: 'trackId',
      write: (trackId) => soundcloudClient.unlikeTrack(req.accessToken, req.refreshToken, trackId),
      failLabel: 'Unlike failed',
      isAborted: () => clientDisconnected,
    });

    if (!clientDisconnected) res.json({ results, rateLimited });
    const { succeeded, failed, skipped, alreadyGone } = summarizeBulk(results);
    const allFailed = failed > 0 && succeeded === 0;
    const unlikedIds = results.filter(r => r.status === 'ok' && !r.alreadyGone).map(r => r.trackId);
    logOperation({
      userId,
      action: 'bulk-unlike',
      trackCount: unlikedIds.length,
      itemCount: results.length,
      status: allFailed ? 'error' : 'success',
      durationMs: elapsed(),
      clientInfo: extractClientInfo(req),
      trackIds: unlikedIds,
      errorCode: allFailed ? (rateLimited ? 'RATE_LIMITED' : 'ALL_ITEMS_FAILED') : undefined,
      errorMessage: allFailed ? firstErrorMessage : undefined,
      metadata: {
        total: results.length,
        succeeded,
        failed,
        ...(skipped > 0 && { skipped }),
        ...(alreadyGone > 0 && { alreadyGone }),
        ...(rateLimited && { rateLimited: true }),
        ...(aborted && { clientDisconnected: true }),
      },
    });
    // Invalidate AFTER identity is captured — the likes cache holds the full
    // track objects harvesting needs. Same tick as res.json, so no stale reads.
    const cachedLikes = requestCache.get('likes', userId, 'default');
    if (Array.isArray(cachedLikes?.collection)) {
      const processed = new Set(trackIds);
      harvestTracks(cachedLikes.collection.filter(t => t && processed.has(t.id)));
    }
    invalidateUserCollections(userId, ['likes']);
    // Cold-cache IDs still get names via enrichment (no-ops when already known)
    piggybackEnrichment(trackIds, req.accessToken, req.refreshToken);
    // Last, and unable to throw. The response carries fixed text and the
    // operation log a message only when no item succeeded, so this line is
    // what a partly failed run leaves behind.
    if (failed > 0) logFailure('Bulk unlike: items failed', { failed }, { first: firstError });
  } catch (error) {
    logger.error('Bulk unlike error:', safeError(error));
    logOperation({
      userId,
      action: 'bulk-unlike',
      status: 'error',
      durationMs: elapsed(),
      clientInfo: extractClientInfo(req),
      trackIds: Array.isArray(req.body?.trackIds) ? req.body.trackIds : undefined,
      errorCode: error.name || 'BULK_UNLIKE_FAILED',
      errorMessage: safeError(error).message,
    });
    if (!res.headersSent) res.status(500).json({ error: 'Bulk unlike failed' });
  } finally {
    bulkUnlikeLock.release(userId);
  }
});

/**
 * Users with a bulk-like currently running. One at a time per user: on
 * 2026-09-22 one account had eight 100-track batches in flight at once, each
 * spending ~460s retrying 429s. In-process is enough because the app is pinned
 * to one worker (see infra/main.bicep and server/lib/social-cache.js).
 */
const bulkLikeInFlight = new Set();

/**
 * POST /api/likes/tracks/bulk-like
 * Like multiple tracks at once (e.g. "like every track in a playlist").
 * Capped at 100 per request; clients chunk larger sets.
 *
 * Stops at the first 429 that survives scRequest's own retries: once
 * SoundCloud's like limit is hit every later track fails the same way, and
 * trying them only adds ~4.6s each and more pressure on the limit. The
 * untried tracks come back as `skipped` with `rateLimited: true` so the
 * client can stop too. Also stops when the client disconnects.
 */
router.post('/likes/tracks/bulk-like', authenticateUser, heavyOperationRateLimiter, validateBulkLike, markRunStart('bulk-like'), async (req, res) => {
  const userId = req.user.id;
  if (bulkLikeInFlight.has(userId)) {
    return res.status(409).json({ error: 'A bulk like is already running for your account. Wait for it to finish.' });
  }
  bulkLikeInFlight.add(userId);

  let clientDisconnected = false;
  res.on('close', () => {
    if (!res.writableEnded) clientDisconnected = true;
  });

  const elapsed = startOperationTimer();
  try {
    const { trackIds } = req.body;
    const results = [];
    let rateLimited = false;
    // What the first failed like threw, for the server log and (its message,
    // when no item succeeded) the operation log. Each result carries fixed
    // text (scItemErrorText).
    let firstError;
    let anyFailed = false;

    // Process sequentially to avoid SoundCloud rate limits.
    // NOTE: likeTrack is id-first (accessToken/refreshToken follow) — the
    // opposite of unlikeTrack. Getting this order wrong silently no-ops.
    for (const trackId of trackIds) {
      if (rateLimited || clientDisconnected) {
        results.push({ trackId, status: 'skipped' });
        continue;
      }
      try {
        await soundcloudClient.likeTrack(trackId, req.accessToken, req.refreshToken);
        results.push({ trackId, status: 'ok' });
      } catch (err) {
        if (!anyFailed) firstError = err;
        anyFailed = true;
        results.push({ trackId, status: 'error', error: scItemErrorText(err, 'Like failed') });
        if (scErrorStatus(err) === 429) {
          rateLimited = true;
          continue;
        }
      }
      await sleep(SC_BULK_PACING_MS);
    }

    if (!clientDisconnected) res.json({ results, rateLimited });
    const succeeded = results.filter(r => r.status === 'ok').length;
    const skipped = results.filter(r => r.status === 'skipped').length;
    const failed = results.length - succeeded - skipped;
    const allFailed = failed > 0 && succeeded === 0;
    logOperation({
      userId,
      action: 'bulk-like',
      trackCount: succeeded,
      itemCount: results.length,
      status: allFailed ? 'error' : 'success',
      durationMs: elapsed(),
      clientInfo: extractClientInfo(req),
      trackIds: results.filter(r => r.status === 'ok').map(r => r.trackId),
      errorCode: allFailed ? (rateLimited ? 'RATE_LIMITED' : 'ALL_ITEMS_FAILED') : undefined,
      errorMessage: allFailed ? rawErrorMessage(firstError, 'Like failed') : undefined,
      metadata: {
        total: results.length,
        succeeded,
        failed,
        ...(skipped > 0 && { skipped }),
        ...(rateLimited && { rateLimited: true }),
        ...(clientDisconnected && { clientDisconnected: true }),
      },
    });
    const cachedLikes = requestCache.get('likes', userId, 'default');
    if (Array.isArray(cachedLikes?.collection)) {
      const processed = new Set(trackIds);
      harvestTracks(cachedLikes.collection.filter(t => t && processed.has(t.id)));
    }
    invalidateUserCollections(userId, ['likes']);
    piggybackEnrichment(trackIds, req.accessToken, req.refreshToken);
    if (failed > 0) logFailure('Bulk like: items failed', { failed }, { first: firstError });
  } catch (error) {
    logger.error('Bulk like error:', safeError(error));
    logOperation({
      userId,
      action: 'bulk-like',
      status: 'error',
      durationMs: elapsed(),
      clientInfo: extractClientInfo(req),
      trackIds: Array.isArray(req.body?.trackIds) ? req.body.trackIds : undefined,
      errorCode: error.name || 'BULK_LIKE_FAILED',
      errorMessage: safeError(error).message,
    });
    if (!res.headersSent) res.status(500).json({ error: 'Bulk like failed' });
  } finally {
    bulkLikeInFlight.delete(userId);
  }
});

/**
 * GET /api/followers
 * Get the user's followers list
 */
router.get('/followers', authenticateUser, instrumentRead('followers'), async (req, res) => {
  try {
    const payload = await loadCachedFollowers(req);
    res.json(payload);
  } catch (error) {
    logger.error('Get followers error:', safeError(error));
    res.status(500).json({ error: 'Failed to fetch followers' });
  }
});

/**
 * GET /api/followings
 * Get the user's followings list
 */
router.get('/followings', authenticateUser, instrumentRead('followings'), async (req, res) => {
  try {
    const payload = await loadCachedFollowings(req);
    res.json(payload);
  } catch (error) {
    logger.error('Get followings error:', safeError(error));
    res.status(500).json({ error: 'Failed to fetch followings' });
  }
});

/** One bulk unfollow per user at a time (see server/lib/bulk-write.js). */
const bulkUnfollowLock = createUserRunLock();

/**
 * POST /api/followings/bulk-unfollow
 * Unfollow up to 100 users. Same loop as bulk unlike: stops at the first
 * exhausted 429, and a 404 means the follow is already gone.
 */
router.post('/followings/bulk-unfollow', authenticateUser, heavyOperationRateLimiter, validateBulkUnfollow, markRunStart('bulk-unfollow'), async (req, res) => {
  const ownerId = req.user.id;
  if (!bulkUnfollowLock.tryAcquire(ownerId)) {
    return res.status(409).json({ error: 'An unfollow is already running for your account. Wait for it to finish.' });
  }
  let clientDisconnected = false;
  res.on('close', () => {
    if (!res.writableEnded) clientDisconnected = true;
  });

  const elapsed = startOperationTimer();
  try {
    const { userIds } = req.body;
    const { results, rateLimited, aborted, firstError, firstErrorMessage } = await runBulkDelete({
      ids: userIds,
      idKey: 'userId',
      write: (userId) => soundcloudClient.unfollowUser(req.accessToken, req.refreshToken, userId),
      failLabel: 'Unfollow failed',
      isAborted: () => clientDisconnected,
    });

    if (!clientDisconnected) res.json({ results, rateLimited });
    const { succeeded, failed, skipped, alreadyGone } = summarizeBulk(results);
    const allFailed = failed > 0 && succeeded === 0;
    const unfollowedIds = results.filter(r => r.status === 'ok' && !r.alreadyGone).map(r => r.userId);
    logOperation({
      userId: ownerId,
      action: 'bulk-unfollow',
      itemCount: unfollowedIds.length,
      status: allFailed ? 'error' : 'success',
      durationMs: elapsed(),
      clientInfo: extractClientInfo(req),
      targetUserIds: unfollowedIds,
      errorCode: allFailed ? (rateLimited ? 'RATE_LIMITED' : 'ALL_ITEMS_FAILED') : undefined,
      errorMessage: allFailed ? firstErrorMessage : undefined,
      metadata: {
        total: results.length,
        succeeded,
        failed,
        ...(skipped > 0 && { skipped }),
        ...(alreadyGone > 0 && { alreadyGone }),
        ...(rateLimited && { rateLimited: true }),
        ...(aborted && { clientDisconnected: true }),
      },
    });
    invalidateUserCollections(ownerId, ['followings']);
    if (failed > 0) logFailure('Bulk unfollow: items failed', { failed }, { first: firstError });
  } catch (error) {
    logger.error('Bulk unfollow error:', safeError(error));
    logOperation({
      userId: ownerId,
      action: 'bulk-unfollow',
      status: 'error',
      durationMs: elapsed(),
      clientInfo: extractClientInfo(req),
      targetUserIds: Array.isArray(req.body?.userIds) ? req.body.userIds : undefined,
      errorCode: error.name || 'BULK_UNFOLLOW_FAILED',
      errorMessage: safeError(error).message,
    });
    if (!res.headersSent) res.status(500).json({ error: 'Bulk unfollow failed' });
  } finally {
    bulkUnfollowLock.release(ownerId);
  }
});

/**
 * GET /api/reposts
 * Get the authenticated user's reposts (tracks + playlists) via activity feed.
 */
router.get('/reposts', authenticateUser, instrumentRead('reposts'), async (req, res) => {
  try {
    const payload = await loadUserCollection(
      req,
      'reposts',
      () => soundcloudClient.getReposts(req.accessToken, req.refreshToken),
      (reposts) => ({ collection: reposts, total_results: reposts.length }),
    );
    res.json(payload);
  } catch (error) {
    logger.error('Get reposts error:', safeError(error));
    res.status(500).json({ error: 'Failed to fetch reposts' });
  }
});

/**
 * GET /api/recently-played
 * Get the authenticated user's recently played tracks.
 */
router.get('/recently-played', authenticateUser, instrumentRead('recently-played'), async (req, res) => {
  try {
    const payload = await getCachedUserPayload(
      'recently-played',
      req.user.id,
      'default',
      async () => {
        const recentlyPlayed = await soundcloudClient.getRecentlyPlayed(req.accessToken, req.refreshToken);
        logger.info(`[GET /api/recently-played] returning ${recentlyPlayed.length} tracks`);
        harvestTracks(recentlyPlayed);
        return { collection: recentlyPlayed };
      },
      60 * 1000 // 1 minute TTL
    );
    res.json(payload);
  } catch (error) {
    logger.error('Get recently played error:', safeError(error));
    res.status(500).json({ error: 'Failed to fetch recently played tracks' });
  }
});

/**
 * GET /api/users/:userUrn/related
 * Get related artists for a user.
 */
router.get('/users/:userUrn/related', authenticateUser, validateUserUrnParam, async (req, res) => {
  try {
    const { userUrn } = req.params;
    // A numeric id or soundcloud:users:N — validateUserUrnParam refuses
    // anything else, because this segment goes straight into the SoundCloud
    // path (`../tracks/N/streams?` used to reach another endpoint).
    const payload = await getCachedUserPayload(
      'related-artists',
      req.user.id,
      userUrn,
      async () => {
        const related = await soundcloudClient.getRelatedArtists(userUrn, req.accessToken, req.refreshToken);
        logger.info(`[GET /api/users/:userUrn/related] returning ${related.length} artists for ${userUrn}`);
        return { collection: related };
      },
      5 * 60 * 1000 // 5 minute TTL
    );
    res.json(payload);
  } catch (error) {
    logger.error('Get related artists error:', safeError(error));
    res.status(500).json({ error: 'Failed to fetch related artists' });
  }
});



/**
 * POST /api/reposts/bulk-remove
 * Remove multiple reposts at once.
 * Body: { items: Array<{ id: number; resourceType: 'track' | 'playlist' }> }
 */
router.post('/reposts/bulk-remove', authenticateUser, heavyOperationRateLimiter, validateBulkUnrepost, markRunStart('bulk-remove-reposts'), async (req, res) => {
  try {
    const { items } = req.body;
    const results = [];
    // What the first failed removal threw: see bulk-like.
    let firstError;
    let anyFailed = false;

    // Process sequentially to avoid SoundCloud rate limits
    for (const item of items) {
      try {
        await soundcloudClient.deleteRepost(req.accessToken, req.refreshToken, item.id, item.resourceType);
        results.push({ id: item.id, resourceType: item.resourceType, status: 'ok' });
      } catch (err) {
        if (!anyFailed) firstError = err;
        anyFailed = true;
        results.push({ id: item.id, resourceType: item.resourceType, status: 'error', error: scItemErrorText(err, 'Remove failed') });
      }
      // Paced like the other bulk loops: an unpaced 100-item DELETE run was
      // the most 429-prone path in the app.
      await sleep(SC_BULK_PACING_MS);
    }

    res.json({ results });
    const succeeded = results.filter(r => r.status === 'ok').length;
    const failed = results.length - succeeded;
    logOperation({
      userId: req.user.id,
      action: 'bulk-remove-reposts',
      itemCount: items.length,
      status: failed > 0 && succeeded === 0 ? 'error' : 'success',
      trackIds: results.filter(r => r.status === 'ok' && r.resourceType === 'track').map(r => r.id),
      playlistIds: results.filter(r => r.status === 'ok' && r.resourceType === 'playlist').map(r => r.id),
      errorCode: failed > 0 && succeeded === 0 ? 'ALL_ITEMS_FAILED' : undefined,
      errorMessage: failed > 0 && succeeded === 0 ? rawErrorMessage(firstError, 'Remove failed') : undefined,
      metadata: { total: results.length, succeeded, failed },
    });
    const cachedReposts = requestCache.get('reposts', req.user.id, 'default');
    if (Array.isArray(cachedReposts?.collection)) {
      const processedIds = new Set(items.map(i => i.id));
      // getReposts coerces missing titles to 'Unknown' — strip that so the
      // catalog row stays pending and enrichment fetches the real title
      const touched = cachedReposts.collection
        .filter(r => r && processedIds.has(r.id))
        .map(r => (r.title === 'Unknown' ? { ...r, title: null } : r));
      harvestTracks(touched.filter(r => r.resourceType === 'track'));
      harvestPlaylists(touched.filter(r => r.resourceType === 'playlist'));
    }
    invalidateUserCollections(req.user.id, ['reposts']);
    piggybackEnrichment(items.filter(i => i.resourceType === 'track').map(i => i.id), req.accessToken, req.refreshToken);
    if (failed > 0) logFailure('Repost removal: items failed', { failed }, { first: firstError });
  } catch (error) {
    logger.error('Bulk unrepost error:', safeError(error));
    logOperation({
      userId: req.user.id,
      action: 'bulk-remove-reposts',
      status: 'error',
      trackIds: Array.isArray(req.body?.items)
        ? req.body.items.filter(i => i?.resourceType === 'track').map(i => i.id)
        : undefined,
      errorCode: error.name || 'BULK_UNREPOST_FAILED',
      errorMessage: safeError(error).message,
    });
    // The response may be out already: the bookkeeping runs after it.
    if (!res.headersSent) res.status(500).json({ error: 'Bulk unrepost failed' });
  }
});


/**
 * GET /api/users/:id/profile
 * Get any user's profile
 */
router.get('/users/:id/profile', authenticateUser, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ error: 'Invalid user ID' });
    }
    const profile = await soundcloudClient.getUserProfile(id, req.accessToken, req.refreshToken);
    res.json(profile);
  } catch (error) {
    logger.error(`Get user profile error for ${req.params.id}:`, safeError(error));
    res.status(500).json({ error: 'Failed to fetch user profile' });
  }
});

/**
 * GET /api/users/:id/tracks
 * Get any user's tracks
 */
router.get('/users/:id/tracks', authenticateUser, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ error: 'Invalid user ID' });
    }
    const limit = req.query.limit ? parseInt(req.query.limit, 10) : 10;
    const tracks = await soundcloudClient.getUserTracks(id, req.accessToken, req.refreshToken, limit);
    res.json({ collection: tracks });
  } catch (error) {
    logger.error(`Get user tracks error for ${req.params.id}:`, safeError(error));
    res.status(500).json({ error: 'Failed to fetch user tracks' });
  }
});

/**
 * POST /api/events
 * Lightweight feature-usage event. Records a "user opened feature X" signal
 * into the operation log (namespaced `view:<feature>`) for internal product
 * analytics. No SoundCloud content or request metadata is recorded.
 */
router.post('/events', authenticateUser, validateEvent, async (req, res) => {
  // Fire-and-forget; never block or fail the client.
  void logOperation({
    userId: req.user.id,
    action: `view:${req.body.feature}`,
    status: 'success',
  });
  res.status(204).end();
});

export default router;
