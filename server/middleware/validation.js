import { body, param, query, validationResult } from 'express-validator';
import { parseKeywords } from '../lib/playlist-search.js';
import { parseCoverIds, PLAYLIST_COVERS_MAX_IDS } from '../lib/playlist-covers.js';
import { isAllowedDownloadUrl } from '../lib/download-utils.js';
import { GATE_ACTIONS, GATE_OUTCOMES, GATE_RESULTS_MAX, GATE_SITES } from '../lib/gate-results.js';
import { GENRE_FOCUS_SLUGS } from '../lib/genres.js';
import { isSoundCloudApiUrl } from '../lib/sc-cursor.js';
import { isAllowedSourceUrl } from '../lib/setlist.js';
import { runField } from '../lib/run-info.js';

function validateSoundCloudUrl(value) {
  if (!value) return true;
  const normalized = value.startsWith('http') ? value : `https://${value}`;
  try {
    const url = new URL(normalized);
    const host = url.hostname.toLowerCase();
    if (!/(^|\.)soundcloud\.com$/.test(host) && host !== 'on.soundcloud.com') {
      throw new Error('URL must be a SoundCloud domain');
    }
    return true;
  } catch {
    throw new Error('Invalid URL format');
  }
}

/**
 * An id that will be interpolated into a SoundCloud path (`/playlists/${id}`,
 * `/users/${id}/followers`, ...) must be a whole positive safe integer and
 * nothing else. Two traps this exists to close:
 *
 * - `parseInt` reads the leading digits and ignores the rest, so a check built
 *   on it let `"2/../../me/followings/777?"` through and the raw string
 *   reached the path. `.isInt()` matches the whole string; leading zeroes are
 *   refused so one id has one spelling.
 * - express-validator applies `.isInt()` element-wise to an array, so on a
 *   scalar field `[1]` passes and then fails every `===`/`!==` comparison
 *   downstream (the merge's "never delete the target" filter among them).
 *   `.custom()` sees the whole value, so it leads.
 *
 * `.toInt()` hands the route a number, so every comparison after this is
 * number-to-number.
 */
const ID_INT_OPTIONS = { min: 1, max: Number.MAX_SAFE_INTEGER, allow_leading_zeroes: false };

/**
 * The same checks applied to a chain the caller already built, for a field
 * that is not a plain `body(field)`: a conditional `body(f).if(...)`, or a
 * query parameter (`?playlistId=1&playlistId=2` arrives as an array too).
 * `.optional()` is chain-wide, so callers may add it before or after.
 */
function wholeId(chain, message) {
  return chain
    .custom((value) => {
      if (Array.isArray(value) || (typeof value !== 'number' && typeof value !== 'string')) {
        throw new Error(message);
      }
      return true;
    })
    .bail()
    .isInt(ID_INT_OPTIONS)
    .withMessage(message)
    .toInt();
}

function scalarIdField(field, message) {
  return wholeId(body(field), message);
}

/**
 * The same rule for one element of a large id array checked in a `.custom()`
 * loop (`tracks`, `remove`, from-likes `trackIds`: up to 5,000 elements, too
 * many for a `field.*` chain each). A JSON number or a digits-only string
 * that is a whole positive safe integer; returns the number, or null.
 * `parseInt` is what this replaces: it accepted `"12abc"` as 12.
 */
function wholeIdValue(value) {
  let n = null;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) n = Number(value);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/**
 * Middleware to handle validation errors
 */
export const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: 'Validation failed',
      details: errors.array().map(err => ({
        field: err.path || err.param,
        message: err.msg,
        value: err.value
      }))
    });
  }
  next();
};

/**
 * Validation rules for playlist ID parameter
 */
export const validatePlaylistId = [
  param('id')
    .isInt({ min: 1 })
    .withMessage('Playlist ID must be a positive integer')
    .toInt(),
  handleValidationErrors
];

/**
 * Validation rules for pagination query parameters
 */
export const validatePagination = [
  query('limit')
    .optional()
    .isInt({ min: 1, max: 200 })
    .withMessage('Limit must be between 1 and 200')
    .toInt(),
  query('offset')
    .optional()
    .isInt({ min: 0 })
    .withMessage('Offset must be a non-negative integer')
    .toInt(),
  handleValidationErrors
];

/**
 * Validation rules for resolve endpoint
 */
export const validateResolve = [
  body('url')
    .optional()
    .trim()
    .isLength({ min: 1, max: 2048 })
    .withMessage('URL must be between 1 and 2048 characters')
    .custom((value) => validateSoundCloudUrl(value)),
  query('url')
    .optional()
    .trim()
    .isLength({ min: 1, max: 2048 })
    .withMessage('URL must be between 1 and 2048 characters')
    .custom((value) => validateSoundCloudUrl(value)),
  handleValidationErrors
];

/**
 * Validation rules for merge playlists endpoint
 */
export const validateMergePlaylists = [
  body('sourcePlaylistIds')
    .isArray({ min: 2 })
    .withMessage('At least 2 playlist IDs are required')
    .custom((value) => {
      if (!Array.isArray(value) || value.length < 2) {
        throw new Error('sourcePlaylistIds must be an array with at least 2 items');
      }
      if (value.length > 20) {
        throw new Error('Cannot merge more than 20 playlists at once');
      }
      return true;
    }),
  // Each id reaches `/playlists/${id}` (and DELETE with deleteAfterMerge).
  // scalarIdField, not a bare .isInt(): a nested `[[2], 3]` would otherwise
  // pass element-wise one level down.
  scalarIdField('sourcePlaylistIds.*', 'All playlist IDs must be positive integers'),
  scalarIdField('targetPlaylistId', 'targetPlaylistId must be a positive integer').optional(),
  body('deleteAfterMerge')
    .optional()
    .isBoolean()
    .withMessage('deleteAfterMerge must be a boolean')
    .toBoolean(),
  body('title')
    .optional()
    .trim()
    .isLength({ min: 1, max: 200 })
    .withMessage('Title must be between 1 and 200 characters')
    .escape(),
  // Custom: title is required when targetPlaylistId is absent
  body('title').custom((value, { req }) => {
    if (!req.body.targetPlaylistId && !value) {
      throw new Error('title is required when targetPlaylistId is not provided');
    }
    return true;
  }),
  // Custom: targetPlaylistId must not appear in sourcePlaylistIds (Requirement 1.6)
  // Both sides are numbers by now (the chains above ran .toInt()); Number()
  // keeps the comparison honest even if a chain above is ever reordered.
  body('targetPlaylistId').custom((value, { req }) => {
    if (value && Array.isArray(req.body.sourcePlaylistIds)) {
      const sourceIds = req.body.sourcePlaylistIds.map(Number);
      if (sourceIds.includes(Number(value))) {
        throw new Error('targetPlaylistId must not be one of the sourcePlaylistIds');
      }
    }
    return true;
  }),
  runField,
  handleValidationErrors
];

/**
 * GET /playlists/:id — `access=all` asks for blocked tracks as well. The only
 * accepted value is `all`; `.isString()` leads because express-validator
 * applies a validator element-wise to an array, so `?access=all&access=all`
 * would otherwise satisfy `.isIn`.
 */
export const validateGetPlaylist = [
  param('id')
    .isInt({ min: 1 })
    .withMessage('Playlist ID must be a positive integer')
    .toInt(),
  query('access')
    .optional()
    .isString()
    .isIn(['all'])
    .withMessage('access must be "all" when provided'),
  handleValidationErrors
];

/**
 * Validation rules for update playlist endpoint
 */
export const validateUpdatePlaylist = [
  param('id')
    .isInt({ min: 1 })
    .withMessage('Playlist ID must be a positive integer')
    .toInt(),
  body('tracks')
    .isArray()
    .withMessage('tracks must be an array')
    .custom((value) => {
      if (!Array.isArray(value)) {
        throw new Error('tracks must be an array');
      }
      if (value.length === 0) {
        throw new Error('tracks array cannot be empty');
      }
      if (value.length > 500) {
        throw new Error('Cannot have more than 500 tracks');
      }
      // Validate each track ID is a whole positive integer
      for (const trackId of value) {
        if (wholeIdValue(trackId) === null) {
          throw new Error('All track IDs must be positive integers');
        }
      }
      return true;
    }),
  // The ids the client is deliberately taking out of the playlist. The route
  // refuses a write that would drop anything the server read that is in
  // neither `tracks` nor `remove`.
  body('remove')
    .optional()
    .isArray({ max: 500 })
    .withMessage('remove must be an array of at most 500 track IDs')
    .custom((value, { req }) => {
      for (const trackId of value) {
        if (wholeIdValue(trackId) === null) {
          throw new Error('All remove IDs must be positive integers');
        }
      }
      // `tracks` has its own check above; an element that fails it maps to
      // null here and matches nothing.
      const keep = new Set(
        (Array.isArray(req.body.tracks) ? req.body.tracks : []).map(wholeIdValue),
      );
      if (value.some((trackId) => keep.has(wholeIdValue(trackId)))) {
        throw new Error('A track cannot be in both tracks and remove');
      }
      return true;
    }),
  body('title')
    .optional()
    .trim()
    .isLength({ min: 1, max: 200 })
    .withMessage('Title must be between 1 and 200 characters')
    .escape(),
  handleValidationErrors
];

/**
 * POST /api/playlists/transfer-track — move or duplicate one track between playlists
 */
export const validatePlaylistTrackTransfer = [
  body('action')
    .isIn(['move', 'duplicate'])
    .withMessage('action must be move or duplicate'),
  // All three ids are whole values: `sourcePlaylistId: [1]` would pass a bare
  // .isInt() element-wise and then never `===` the target, slipping past
  // moveTrackBetweenPlaylists' same-playlist guard.
  scalarIdField('trackId', 'trackId must be a positive integer'),
  wholeId(
    body('sourcePlaylistId').if(body('action').equals('move')),
    'sourcePlaylistId is required for move action and must be a positive integer',
  ),
  wholeId(
    body('sourcePlaylistId').if(body('action').not().equals('move')),
    'sourcePlaylistId must be a positive integer',
  ).optional(),
  scalarIdField('targetPlaylistId', 'targetPlaylistId must be a positive integer'),
  handleValidationErrors
];

/**
 * Validation rules for create playlist from likes endpoint
 */
export const validateCreateFromLikes = [
  body('trackIds')
    .isArray({ min: 1 })
    .withMessage('At least one track ID is required')
    .custom((value) => {
      if (!Array.isArray(value) || value.length === 0) {
        throw new Error('trackIds must be a non-empty array');
      }
      if (value.length > 5000) {
        throw new Error('Cannot have more than 5000 tracks in one request');
      }
      // Validate each track ID is a whole positive integer
      for (const trackId of value) {
        if (wholeIdValue(trackId) === null) {
          throw new Error('All track IDs must be positive integers');
        }
      }
      return true;
    })
    // The route dedupes against the playlist's numeric ids and builds URNs
    // from these, so it gets numbers: `"5"` is the 5 already in the playlist.
    .customSanitizer((value) => (Array.isArray(value) ? value.map((id) => wholeIdValue(id) ?? id) : value)),
  scalarIdField('targetPlaylistId', 'targetPlaylistId must be a positive integer').optional(),
  body('title')
    .optional()
    .trim()
    .isLength({ min: 1, max: 200 })
    .withMessage('Title must be between 1 and 200 characters')
    .escape(),
  // Custom: title is required when targetPlaylistId is absent
  body('title').custom((value, { req }) => {
    if (!req.body.targetPlaylistId && !value) {
      throw new Error('title is required when targetPlaylistId is not provided');
    }
    return true;
  }),
  runField,
  handleValidationErrors
];

/**
 * Validation rules for likes pagination
 */
/**
 * Offset pagination for collections that have no upstream cursor (reposts,
 * which we assemble ourselves from two crawls).
 */
export const validateOffsetPagination = [
  query('limit')
    .optional()
    .isInt({ min: 1, max: 200 })
    .withMessage('Limit must be between 1 and 200')
    .toInt(),
  query('offset')
    .optional()
    .isInt({ min: 0, max: 100000 })
    .withMessage('Offset must be between 0 and 100000')
    .toInt(),
  handleValidationErrors,
];

export const validateLikesPagination = [
  query('limit')
    .optional()
    .isInt({ min: 1, max: 200 })
    .withMessage('Limit must be between 1 and 200')
    .toInt(),
  query('next')
    .optional()
    .trim()
    .isLength({ min: 1, max: 2048 })
    .withMessage('Next cursor must be a valid URL')
    .custom((value) => {
      if (!value) return true;
      // A SoundCloud API next_href and nothing else; the route also checks it
      // continues the same request (lib/sc-cursor.js).
      if (!isSoundCloudApiUrl(value)) throw new Error('Next cursor must be a SoundCloud API URL');
      return true;
    }),
  handleValidationErrors
];

/**
 * Validation rules for followed-user library routes.
 */
export const validateFollowingUserId = [
  param('userId')
    .isInt({ min: 1 })
    .withMessage('User ID must be a positive integer')
    .toInt(),
  handleValidationErrors
];

export const validateFollowedUserLibraryPagination = [
  query('limit')
    .optional()
    .isInt({ min: 1, max: 200 })
    .withMessage('Limit must be between 1 and 200')
    .toInt(),
  query('next')
    .optional()
    .trim()
    .isLength({ min: 1, max: 2048 })
    .withMessage('Next cursor must be a valid URL')
    .custom((value) => {
      if (!value) return true;
      // A SoundCloud API next_href and nothing else; the route also checks it
      // continues the same request (lib/sc-cursor.js).
      if (!isSoundCloudApiUrl(value)) throw new Error('Next cursor must be a SoundCloud API URL');
      return true;
    }),
  handleValidationErrors
];

export const validateCreateFromFollowedLikes = [
  body('mode')
    .isIn(['selected', 'all'])
    .withMessage('mode must be selected or all'),
  body('trackIds')
    .optional()
    .isArray({ min: 1, max: 5000 })
    .withMessage('trackIds must be an array with 1-5000 items'),
  scalarIdField('trackIds.*', 'Each trackId must be a positive integer').optional(),
  scalarIdField('targetPlaylistId', 'targetPlaylistId must be a positive integer').optional(),
  body('title')
    .optional()
    .trim()
    .isLength({ min: 1, max: 200 })
    .withMessage('Title must be between 1 and 200 characters')
    .escape(),
  body('trackIds').custom((value, { req }) => {
    if (req.body.mode === 'selected' && (!Array.isArray(value) || value.length === 0)) {
      throw new Error('trackIds is required when mode is selected');
    }
    return true;
  }),
  body('title').custom((value, { req }) => {
    if (!req.body.targetPlaylistId && !value) {
      throw new Error('title is required when targetPlaylistId is not provided');
    }
    return true;
  }),
  handleValidationErrors
];

export const validateCloneFollowedPlaylists = [
  body('playlistIds')
    .isArray({ min: 1, max: 20 })
    .withMessage('playlistIds must be an array with 1-20 items'),
  scalarIdField('playlistIds.*', 'Each playlistId must be a positive integer'),
  body('titlePrefix')
    .optional()
    .trim()
    .isLength({ min: 1, max: 200 })
    .withMessage('Title prefix must be between 1 and 200 characters')
    .escape(),
  handleValidationErrors
];

/**
 * Validate batch resolve request
 */
export const validateBatchResolve = [
  body('urls')
    .isArray({ min: 1, max: 50 })
    .withMessage('urls must be an array with 1-50 items'),
  body('urls.*')
    .isString()
    .trim()
    .isLength({ min: 1, max: 2048 })
    .withMessage('Each URL must be a non-empty string')
    .custom((value) => validateSoundCloudUrl(value)),
  handleValidationErrors
];

/**
 * Validate clone playlist request
 */
export const validateClonePlaylist = [
  body('url')
    .isString()
    .trim()
    .isLength({ min: 1, max: 2048 })
    .withMessage('url must be a valid SoundCloud URL string')
    .custom((value) => validateSoundCloudUrl(value)),
  // Plain text, never `.escape()`: SoundCloud stores the title as given, so
  // "Rock & Roll" must not arrive as "Rock &amp; Roll". `.isString()` leads
  // (array bypass), and control characters go before the length is measured.
  body('title')
    .optional()
    .isString()
    .withMessage('Title must be text')
    .customSanitizer((value) => stripControlChars(value))
    .trim()
    .isLength({ min: 1, max: 200 })
    .withMessage('Title must be between 1 and 200 characters'),
  runField,
  handleValidationErrors
];

/**
 * Validate clone-a-user's-likes request. `.isString()` leads (array bypass);
 * the title is plain text, never `.escape()`.
 */
export const validateCloneUserLikes = [
  body('url')
    .isString()
    .trim()
    .isLength({ min: 1, max: 2048 })
    .withMessage('url must be a valid SoundCloud profile URL')
    .custom((value) => validateSoundCloudUrl(value)),
  body('title')
    .optional()
    .isString()
    .withMessage('Title must be text')
    .customSanitizer((value) => stripControlChars(value))
    .trim()
    .isLength({ min: 1, max: 200 })
    .withMessage('Title must be between 1 and 200 characters'),
  handleValidationErrors
];

/**
 * Validate activities request
 */
export const validateActivities = [
  query('limit')
    .optional()
    .isInt({ min: 1, max: 500 })
    .withMessage('Limit must be between 1 and 500')
    .toInt(),
  handleValidationErrors
];

/**
 * Validate bulk unlike request
 */
export const validateBulkUnlike = [
  body('trackIds')
    .isArray({ min: 1, max: 100 })
    .withMessage('trackIds must be an array with 1-100 items'),
  scalarIdField('trackIds.*', 'Each trackId must be a positive integer'),
  runField,
  handleValidationErrors
];

/**
 * Validate bulk like request
 */
export const validateBulkLike = [
  body('trackIds')
    .isArray({ min: 1, max: 100 })
    .withMessage('trackIds must be an array with 1-100 items'),
  scalarIdField('trackIds.*', 'Each trackId must be a positive integer'),
  runField,
  handleValidationErrors
];

/**
 * POST /api/downloads/links — up to 10 SoundCloud track download URLs per
 * call. Small on purpose: the CDN links that come back are signed and
 * short-lived, so the queue asks just before it uses them. `.isString()`
 * first, as everywhere: express-validator applies validators element-wise.
 */
export const validateDownloadLinks = [
  body('urls')
    .isArray({ min: 1, max: 10 })
    .withMessage('urls must be an array with 1-10 items'),
  body('urls.*')
    .isString()
    .bail()
    .custom((value) => isAllowedDownloadUrl(value))
    .withMessage('Each url must be a SoundCloud track download URL'),
  handleValidationErrors
];

/**
 * POST /api/downloads/gate-results — how each gate in a run ended, as the
 * extension reported it to the page. `.isString()` leads every text field
 * (express-validator applies a validator element-wise to an array), and the
 * free text is plain: control characters go before the length is measured,
 * and nothing is `.escape()`d because it is stored, never rendered as HTML.
 */
export const validateGateResults = [
  body('runId')
    .isString()
    .bail()
    .matches(/^[A-Za-z0-9_-]{1,64}$/)
    .withMessage('runId must be 1-64 letters, digits, - or _'),
  body('results')
    .isArray({ min: 1, max: GATE_RESULTS_MAX })
    .withMessage(`results must be an array with 1-${GATE_RESULTS_MAX} items`),
  scalarIdField('results.*.id', 'Each result needs a positive integer id'),
  body('results.*.site')
    .isString()
    .bail()
    .isIn(GATE_SITES)
    .withMessage('Unknown gate site'),
  body('results.*.status')
    .isString()
    .bail()
    .isIn(GATE_OUTCOMES)
    .withMessage('status must be done or failed'),
  ...['reason', 'title', 'artist'].map((field) =>
    body(`results.*.${field}`)
      .optional({ nullable: true })
      .isString()
      .withMessage(`${field} must be text`)
      .customSanitizer((value) => stripControlChars(value))
      .trim()
      .isLength({ max: field === 'reason' ? 300 : 200 })
      .withMessage(`${field} is too long`),
  ),
  body('results.*.actions')
    .optional({ nullable: true })
    .isArray({ max: GATE_ACTIONS.length })
    .withMessage('actions must be a short list'),
  body('results.*.actions.*')
    .isString()
    .bail()
    .isIn(GATE_ACTIONS)
    .withMessage('Unknown gate action'),
  handleValidationErrors
];

/**
 * GET /api/users/:userUrn/related — the segment is interpolated into a
 * SoundCloud path, so only a numeric id or soundcloud:users:N gets through.
 */
export const validateUserUrnParam = [
  param('userUrn')
    .matches(/^(?:soundcloud:users:)?\d{1,20}$/)
    .withMessage('userUrn must be a SoundCloud user id'),
  handleValidationErrors
];

/**
 * Validate bulk unfollow request
 */
export const validateBulkUnfollow = [
  body('userIds')
    .isArray({ min: 1, max: 100 })
    .withMessage('userIds must be an array with 1-100 items'),
  scalarIdField('userIds.*', 'Each userId must be a positive integer'),
  runField,
  handleValidationErrors
];

/**
 * Validate bulk unrepost request
 */
export const validateBulkUnrepost = [
  body('items')
    .isArray({ min: 1, max: 100 })
    .withMessage('items must be an array with 1-100 items'),
  // Reaches `/reposts/{tracks,playlists}/${id}` (a DELETE): whole value, so
  // `{ id: [5, 6] }` cannot pass element-wise.
  scalarIdField('items.*.id', 'Each item id must be a positive integer'),
  body('items.*.resourceType')
    .isIn(['track', 'playlist'])
    .withMessage('Each item resourceType must be track or playlist'),
  runField,
  handleValidationErrors
];

/**
 * Validation rules for track search endpoint (GET /api/tracks/search)
 */
export const validateTrackSearch = [
  query('genres')
    .optional()
    .trim()
    .isLength({ max: 200 })
    .withMessage('genres must be at most 200 characters'),
  query('tags')
    .optional()
    .trim()
    .isLength({ max: 200 })
    .withMessage('tags must be at most 200 characters'),
  query('q')
    .optional()
    .trim()
    .isLength({ max: 200 })
    .withMessage('q must be at most 200 characters'),
  query('bpm_from')
    .optional()
    .isInt({ min: 1, max: 300 })
    .withMessage('bpm_from must be an integer between 1 and 300')
    .toInt(),
  query('bpm_to')
    .optional()
    .isInt({ min: 1, max: 300 })
    .withMessage('bpm_to must be an integer between 1 and 300')
    .toInt(),
  query('duration_from')
    .optional()
    .isInt({ min: 0 })
    .withMessage('duration_from must be a non-negative integer')
    .toInt(),
  query('duration_to')
    .optional()
    .isInt({ min: 0 })
    .withMessage('duration_to must be a non-negative integer')
    .toInt(),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 200 })
    .withMessage('limit must be between 1 and 200')
    .toInt(),
  query('offset')
    .optional()
    .isInt({ min: 0 })
    .withMessage('offset must be a non-negative integer')
    .toInt(),
  // Require at least one of genres, tags, or q
  query('genres').custom((value, { req }) => {
    if (!value && !req.query.tags && !req.query.q) {
      throw new Error('At least one of genres, tags, or q is required');
    }
    return true;
  }),
  // Validate bpm_from <= bpm_to when both provided
  query('bpm_from').custom((value, { req }) => {
    if (value && req.query.bpm_to) {
      const from = Number(value);
      const to = Number(req.query.bpm_to);
      if (from > to) {
        throw new Error('bpm_from must be less than or equal to bpm_to');
      }
    }
    return true;
  }),
  // Validate duration_from <= duration_to when both provided
  query('duration_from').custom((value, { req }) => {
    if (value && req.query.duration_to) {
      const from = Number(value);
      const to = Number(req.query.duration_to);
      if (from > to) {
        throw new Error('duration_from must be less than or equal to duration_to');
      }
    }
    return true;
  }),
  handleValidationErrors
];

/**
 * Validation rules for delete playlist endpoint (DELETE /api/playlists/:id)
 */
export const validateDeletePlaylist = [
  param('id')
    .isInt({ min: 1 })
    .withMessage('Playlist ID must be a positive integer')
    .toInt(),
  handleValidationErrors
];

/**
 * Validation rules for monetization survey submission
 */
export const validateSurveySubmit = [
  body('preference')
    .isIn(['ads', 'pro', 'donation', 'none', 'other'])
    .withMessage('preference must be one of: ads, pro, donation, none, other'),
  body('lifetimeInterest')
    .optional({ nullable: true })
    .isIn(['interested', 'not_interested', 'maybe'])
    .withMessage('lifetimeInterest must be interested, not_interested, or maybe'),
  body('comment')
    .optional({ nullable: true })
    .isString()
    .isLength({ max: 2000 })
    .withMessage('comment must be a string of at most 2000 characters'),
  body('context')
    .isIn(['dashboard', 'post-merge', 'post-from-likes'])
    .withMessage('context must be dashboard, post-merge, or post-from-likes'),
  body('trackCount')
    .optional({ nullable: true })
    .isInt({ min: 0, max: 100000 })
    .withMessage('trackCount must be an integer between 0 and 100000')
    .toInt(),
  handleValidationErrors
];

/**
 * POST /api/experiments/exposure — `{ key }`, a flag key from lib/flags.js.
 *
 * `.isString()` first, like every other validator here: express-validator
 * applies a validator element-wise to an array, so `{ key: ['x'] }` would
 * otherwise satisfy `.matches()`. An unknown key is not an error (the route
 * answers "not enrolled"), so this only checks the shape.
 */
export const validateExperimentExposure = [
  body('key')
    .isString()
    .matches(/^[a-z0-9-]{2,60}$/)
    .withMessage('key must be a flag key (a-z, 0-9, dashes; 2-60 chars)'),
  handleValidationErrors
];

/**
 * Validation for lightweight feature-usage events (POST /api/events).
 * `feature` is a short slug; the route namespaces it as `view:<feature>`.
 */
export const validateEvent = [
  body('feature')
    .isString()
    .trim()
    .matches(/^[a-z0-9-]{2,40}$/)
    .withMessage('feature must be a slug (a-z, 0-9, dashes; 2-40 chars)'),
  handleValidationErrors
];

/**
 * Validation for the SongSwipe beta signup / feedback survey
 * (POST /api/feedback/survey). Email is required only when wantsBeta is true.
 */
/**
 * Rebrand name vote — now closed (routes/feedback.js answers 410), kept so
 * the POST still fails closed at the validator for non-JSON bodies. The
 * slugs are the shortlist voters saw; REBRAND_NAME_ORDER in the admin page
 * mirrors it for the read-only tally. The client modal is gone.
 */
export const REBRAND_NAME_SLUGS = [
  'tracktidy',
  'tracktoolkit',
  'deckdig',
  'sortwave',
  'deckhaul',
  'none',
];

/**
 * Library audit paging. The audit fetches every playlist's full track list, so
 * the page size stays small; offset is what lets a user walk a library larger
 * than one page (playlists 20-40, 40-60, and so on).
 */
export const validateLibraryAudit = [
  query('limit')
    .optional()
    .isInt({ min: 1, max: 50 })
    .withMessage('limit must be between 1 and 50')
    .toInt(),
  query('offset')
    .optional()
    .isInt({ min: 0, max: 10000 })
    .withMessage('offset must be between 0 and 10000')
    .toInt(),
  handleValidationErrors
];

/**
 * GET /api/playlists/covers?ids=1,2,3 — the ids reach /playlists/${id}/tracks,
 * so the whole value is checked (a repeated parameter arrives as an array)
 * and each id must be a whole positive integer. The route parses it again
 * with the same function, so it never depends on a sanitized req.query.
 */
export const validatePlaylistCovers = [
  query('ids')
    .custom((value) => parseCoverIds(value) !== null)
    .withMessage(`ids must be 1 to ${PLAYLIST_COVERS_MAX_IDS} comma-separated playlist ids`),
  handleValidationErrors,
];

/**
 * Keyword search across playlist track lists. Same paging shape as the audit,
 * for the same reason — each page pulls full track lists from SoundCloud.
 */
export const validatePlaylistTrackSearch = [
  query('q')
    .isString()
    .withMessage('q is required')
    .trim()
    .isLength({ min: 2, max: 200 })
    .withMessage('q must be 2-200 characters')
    // The whole-string bound above is not the bound that matters: "a,b" is
    // four characters and passes it, then splits into two one-character terms
    // that match most of the library. Each term has to clear the floor.
    .custom((q) => parseKeywords(q).every((keyword) => keyword.length >= 2))
    .withMessage('each keyword must be at least 2 characters'),
  // Reaches /playlists/${id}; a repeated query parameter arrives as an array.
  wholeId(query('playlistId'), 'playlistId must be a positive integer')
    .optional({ nullable: true, checkFalsy: true }),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 50 })
    .withMessage('limit must be between 1 and 50')
    .toInt(),
  query('offset')
    .optional()
    .isInt({ min: 0, max: 10000 })
    .withMessage('offset must be between 0 and 10000')
    .toInt(),
  handleValidationErrors
];

/**
 * Bulk removal of tracks from playlists. Capped at 20 playlists and 200 track
 * removals per request: each playlist costs a read plus a paced write, so a
 * larger batch would sit past any sane request timeout.
 */
export const validateBulkRemovePlaylistTracks = [
  body('items')
    .isArray({ min: 1, max: 20 })
    .withMessage('items must be an array with 1-20 entries'),
  scalarIdField('items.*.playlistId', 'Each playlistId must be a positive integer'),
  body('items.*.trackIds')
    .isArray({ min: 1, max: 500 })
    .withMessage('Each trackIds must be an array with 1-500 items'),
  scalarIdField('items.*.trackIds.*', 'Each trackId must be a positive integer'),
  body('items').custom((items) => {
    const total = items.reduce(
      (sum, item) => sum + (Array.isArray(item?.trackIds) ? item.trackIds.length : 0),
      0
    );
    if (total > 200) {
      throw new Error('Cannot remove more than 200 tracks in one request');
    }
    const seen = new Set();
    for (const item of items) {
      const id = String(item?.playlistId);
      if (seen.has(id)) {
        throw new Error('Each playlist may appear only once per request');
      }
      seen.add(id);
    }
    return true;
  }),
  handleValidationErrors
];

/**
 * Bulk copy of tracks into one existing playlist.
 */
export const validateBulkAddPlaylistTracks = [
  scalarIdField('targetPlaylistId', 'targetPlaylistId must be a positive integer'),
  body('trackIds')
    .isArray({ min: 1, max: 200 })
    .withMessage('trackIds must be an array with 1-200 items'),
  scalarIdField('trackIds.*', 'Each trackId must be a positive integer'),
  handleValidationErrors
];

export const validateRebrandVote = [
  body('nameChoice')
    .isIn(REBRAND_NAME_SLUGS)
    .withMessage('nameChoice is not one of the shortlisted names'),
  body('nameIdea')
    .optional({ nullable: true })
    .isString()
    .isLength({ max: 120 })
    .withMessage('nameIdea must be at most 120 characters'),
  body('featureIdea')
    .optional({ nullable: true })
    .isString()
    .isLength({ max: 2000 })
    .withMessage('featureIdea must be at most 2000 characters'),
  body('context')
    .isIn(['dashboard', 'post-merge', 'post-from-likes'])
    .withMessage('context must be dashboard, post-merge, or post-from-likes'),
  handleValidationErrors
];

/**
 * Validation rules for discover suggested follows (POST /api/growth/discover)
 */
export const validateGrowthDiscover = [
  body('inspirationUserIds')
    .isArray({ min: 1, max: 5 })
    .withMessage('inspirationUserIds must be an array of 1 to 5 items'),
  // Each id reaches `/users/${id}/followers` and friends; see ID_INT_OPTIONS.
  scalarIdField('inspirationUserIds.*', 'All inspiration user IDs must be positive integers'),
  body('limit')
    .optional()
    .isInt({ min: 1, max: 100 })
    .withMessage('limit must be an integer between 1 and 100')
    .toInt(),
  body('strategy')
    .optional()
    .isIn(['followers', 'followings', 'both'])
    .withMessage('strategy must be one of: followers, followings, both'),
  // .isString() leads: express-validator applies validators element-wise to
  // an array, so `genre: ['house']` would otherwise satisfy .isIn().
  body('genre')
    .optional()
    .isString()
    .withMessage('genre must be a string')
    .isIn(GENRE_FOCUS_SLUGS)
    .withMessage('genre must be one of the supported genre focus options'),
  handleValidationErrors
];

/** Validation rules for a scoped or full follow-back check. */
export const validateGrowthCheckFollowbacks = [
  body('sessionId')
    .optional({ nullable: true })
    .isString()
    .trim()
    .isLength({ min: 1, max: 120 })
    .withMessage('sessionId must be a string between 1 and 120 characters'),
  handleValidationErrors
];

/**
 * Validation rules for engagement batches (POST /api/growth/engage)
 */
export const validateGrowthEngageBatch = [
  body('targets')
    .isArray({ min: 1, max: 50 })
    .withMessage('targets must be an array of 1 to 50 items'),
  // Reach /me/followings/${id} and /likes/tracks/${id}: whole values.
  scalarIdField('targets.*.userId', 'Each target userId must be a positive integer'),
  scalarIdField('targets.*.likeTrackId', 'likeTrackId must be a positive integer')
    .optional({ nullable: true }),
  body('targets.*.targetName')
    .optional({ nullable: true })
    .trim()
    .isLength({ min: 1, max: 200 })
    .withMessage('targetName must be at most 200 characters'),
  body('targets.*.targetAvatar')
    .optional({ nullable: true })
    .trim()
    .isLength({ min: 1, max: 2048 })
    .withMessage('targetAvatar must be a valid URL'),
  body('targets.*.targetFollowers')
    .optional({ nullable: true })
    .isInt({ min: 0 })
    .toInt(),
  body('targets.*.targetFollowings')
    .optional({ nullable: true })
    .isInt({ min: 0 })
    .toInt(),
  body('likeTracks')
    .optional()
    .isBoolean()
    .withMessage('likeTracks must be a boolean')
    .toBoolean(),
  body('sessionLabel')
    .optional({ nullable: true })
    .trim()
    .isLength({ min: 1, max: 200 })
    .withMessage('sessionLabel must be at most 200 characters'),
  body('inspirationIds')
    .optional({ nullable: true })
    .trim()
    .isLength({ min: 1, max: 200 })
    .withMessage('inspirationIds must be at most 200 characters'),
  body('inspirationNames')
    .optional({ nullable: true })
    .trim()
    .isLength({ min: 1, max: 500 })
    .withMessage('inspirationNames must be at most 500 characters'),
  handleValidationErrors
];

/**
 * Validation rules for reversing growth actions (POST /api/growth/reverse)
 */
export const GROWTH_REVERSE_MAX = 100;

export const validateReverseGrowthActions = [
  body('actionIds')
    .optional()
    .isArray({ min: 1, max: GROWTH_REVERSE_MAX })
    .withMessage(`actionIds must be an array with 1-${GROWTH_REVERSE_MAX} items`),
  body('filter')
    .optional()
    .isObject()
    .withMessage('filter must be an object'),
  body('filter.sessionId')
    .optional()
    .isString()
    .notEmpty()
    .withMessage('filter.sessionId must be a non-empty string'),
  body('filter.followedBack')
    .optional()
    .isBoolean()
    .withMessage('filter.followedBack must be a boolean'),
  body('filter.actionType')
    .optional()
    .isIn(['follow', 'like'])
    .withMessage('filter.actionType must be follow or like'),
  // Custom check: require either actionIds or filter
  body().custom((value) => {
    if (!value.actionIds && !value.filter) {
      throw new Error('Either actionIds or filter must be provided');
    }
    // A filter that names none of these would match every action the user has.
    const { sessionId, actionType, followedBack } = value.filter || {};
    if (value.filter && !sessionId && !actionType && followedBack === undefined) {
      throw new Error('filter must name a sessionId, actionType or followedBack');
    }
    return true;
  }),
  handleValidationErrors
];

/**
 * The in-app feedback vocabulary. Exported so the routes, the admin patch
 * validator and the Prisma model's comments all agree on one list instead of
 * three drifting copies — the columns are plain strings, so nothing at the
 * database level enforces these.
 */
export const FEEDBACK_TYPES = ['bug', 'feature', 'other'];
export const FEEDBACK_STATUSES = ['new', 'seen', 'done', 'spam'];

/**
 * Every C0 control character except the two that are legitimate in a
 * multi-line message: \n (0x0A) and \t (0x09). \r (0x0D) IS stripped, so a
 * CRLF body normalizes to LF — otherwise the identical report pasted from a
 * Windows client would hash differently and slip past the duplicate check.
 */
const C0_CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F]/g;

/**
 * Remove control characters from a submitted string.
 *
 * Used as an express-validator sanitizer so it runs BEFORE the length check:
 * otherwise a message of ten control characters satisfies `min: 10`, then
 * strips down to the empty string and is stored as a blank row. The route
 * applies it again as belt-and-braces, since it is the last thing standing
 * between user text and the database.
 */
export function stripControlChars(value) {
  if (typeof value !== 'string') return value;
  return value.replace(C0_CONTROL_CHARS, '');
}

/**
 * Validation rules for POST /api/feedback.
 *
 * This runs BEFORE the per-user rate limiters on the route, for the same
 * reason validateRebrandVote runs before the closed-campaign gate: a
 * cross-site form-encoded post parses to an empty req.body under
 * express.json(), and the validator is what turns that into a 400. Moving it
 * behind the limiters would spend a user's feedback budget on requests they
 * never made.
 *
 * `website` is the honeypot. It validates successfully — the route, not the
 * validator, decides what a filled-in one means, so a bot gets the same
 * shaped answer as a human rather than a 400 that tells it which field to
 * leave alone next time.
 *
 * Every field leads with `.isString()`, including the two that look like they
 * do not need it. express-validator 7 applies a validator element-wise to an
 * array, so `{ type: ['bug'] }` satisfies `.isIn(FEEDBACK_TYPES)` and
 * `{ email: ['a@b.co'] }` satisfies `.isEmail()` — both would then reach
 * Prisma as arrays and 500 on a type error. `.isString()` checks the value as
 * a whole and is the only thing that closes that door.
 */
export const validateFeedback = [
  body('type')
    .isString()
    .withMessage('type must be a string')
    .isIn(FEEDBACK_TYPES)
    .withMessage(`type must be one of: ${FEEDBACK_TYPES.join(', ')}`),
  body('message')
    .isString()
    .withMessage('message must be a string')
    // Strip BEFORE measuring, or ten control characters pass `min: 10` and
    // then collapse to an empty stored message.
    .customSanitizer(stripControlChars)
    .trim()
    .isLength({ min: 10, max: 2000 })
    .withMessage('message must be between 10 and 2000 characters'),
  body('page')
    // checkFalsy: an untouched optional input posts '' rather than being
    // absent, and an empty route is "no route", not a malformed one.
    .optional({ nullable: true, checkFalsy: true })
    .isString()
    .withMessage('page must be a string')
    .trim()
    .matches(/^\/[a-z0-9\-\/]{0,199}$/)
    .withMessage('page must be an app route path'),
  body('email')
    .optional({ nullable: true, checkFalsy: true })
    .isString()
    .withMessage('email must be a string')
    .isEmail()
    .withMessage('email must be a valid email address')
    .normalizeEmail()
    .isLength({ max: 254 })
    .withMessage('email must be at most 254 characters'),
  body('website')
    .optional()
    .isString()
    .withMessage('website must be a string')
    .isLength({ max: 200 })
    .withMessage('website must be at most 200 characters'),
  handleValidationErrors
];

/**
 * Validation rules for PATCH /api/admin/feedback-items/:id — triage only.
 * Nothing the user wrote is editable from here; status and adminNote are the
 * only two columns this route may touch.
 */
export const validateFeedbackPatch = [
  param('id')
    .isString()
    .withMessage('id must be a string')
    .trim()
    .isLength({ min: 1, max: 64 })
    .withMessage('id must be between 1 and 64 characters'),
  body('status')
    .optional()
    // .isString() FIRST, as everywhere else in this file: express-validator 7
    // applies a validator element-wise to an array, so `{ status: ['new'] }`
    // satisfies .isIn() and then reaches Prisma as an array.
    .isString()
    .withMessage('status must be a string')
    .isIn(FEEDBACK_STATUSES)
    .withMessage(`status must be one of: ${FEEDBACK_STATUSES.join(', ')}`),
  body('adminNote')
    .optional({ nullable: true })
    .isString()
    .withMessage('adminNote must be a string')
    .isLength({ max: 2000 })
    .withMessage('adminNote must be at most 2000 characters'),
  handleValidationErrors
];

/**
 * Admin catalog re-resolve: an explicit list of track ids to refetch from
 * SoundCloud. Capped at 200 (four enrichment batches) so one click cannot
 * queue an unbounded crawl.
 */
export const validateAdminReResolve = [
  body('trackIds')
    .isArray({ min: 1, max: 200 })
    .withMessage('trackIds must be an array with 1-200 items'),
  scalarIdField('trackIds.*', 'Each trackId must be a positive integer'),
  handleValidationErrors
];

/** Entries per POST /api/setlists/match: one SoundCloud read each. */
export const SETLIST_MATCH_MAX_ENTRIES = 25;

/**
 * Validation rules for POST /api/setlists/match.
 *
 * Mounted BEFORE the rate limiter, like validateFeedback: a cross-site
 * form-encoded post parses to an empty body and dies here with a 400 instead
 * of spending the user's read budget. Each entry carries exactly one of
 * `query` (search text) or `url` (a SoundCloud link to resolve), and both
 * lead with `.isString()` — express-validator applies a validator
 * element-wise to an array, so an array would otherwise pass the length check.
 */
export const validateSetlistMatch = [
  body('entries')
    .isArray({ min: 1, max: SETLIST_MATCH_MAX_ENTRIES })
    .withMessage(`entries must be an array with 1-${SETLIST_MATCH_MAX_ENTRIES} items`),
  body('entries.*.position')
    .isInt({ min: 1, max: 1000 })
    .withMessage('Each entry needs a position between 1 and 1000')
    .toInt(),
  body('entries.*.query')
    .optional()
    .isString()
    .withMessage('query must be a string')
    .customSanitizer(stripControlChars)
    .trim()
    .isLength({ min: 1, max: 300 })
    .withMessage('query must be 1-300 characters'),
  body('entries.*.url')
    .optional()
    .isString()
    .withMessage('url must be a string')
    .trim()
    .isLength({ min: 1, max: 2048 })
    .custom((value) => validateSoundCloudUrl(value)),
  body('entries.*').custom((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Each entry must be an object');
    if ((entry.query == null) === (entry.url == null)) throw new Error('Each entry needs exactly one of query or url');
    return true;
  }),
  handleValidationErrors
];

/**
 * Validation rules for POST /api/setlists/playlist.
 *
 * `label` is the "Artist - Title" line the description prints; it is plain
 * text for SoundCloud, so it is stripped of control characters and NOT
 * HTML-escaped (escaping is what turned "A & B" into "A &amp; B" in the
 * followed-clone titles). `sourceUrl` is printed in the description and never
 * fetched; only 1001Tracklists hosts are accepted.
 */
export const validateSetlistPlaylist = [
  body('title')
    .isString()
    .withMessage('title must be a string')
    .customSanitizer(stripControlChars)
    .trim()
    .isLength({ min: 1, max: 100 })
    .withMessage('title must be 1-100 characters'),
  body('sourceUrl')
    .optional({ nullable: true, checkFalsy: true })
    .isString()
    .withMessage('sourceUrl must be a string')
    .trim()
    .custom((value) => {
      if (!isAllowedSourceUrl(value)) throw new Error('sourceUrl must be an https link on 1001tracklists.com or 1001.tl');
      return true;
    }),
  body('tracks')
    .isArray({ min: 1, max: 500 })
    .withMessage('tracks must be an array with 1-500 items'),
  scalarIdField('tracks.*.id', 'Each track id must be a positive integer'),
  body('tracks.*.label')
    .isString()
    .withMessage('Each track label must be a string')
    .customSanitizer(stripControlChars)
    .trim()
    .isLength({ min: 1, max: 300 })
    .withMessage('Each track label must be 1-300 characters'),
  handleValidationErrors
];

/**
 * POST /api/sort/apply — one Sort Likes destination: an existing playlist
 * (`playlistId`) or a new one (`title`, optional `description` from the
 * destination's note). Exactly one of the two. `.isString()` leads every text
 * field so an array cannot satisfy the length check element-wise; text is
 * plain (stripControlChars), never `.escape()`d.
 */
export const SORT_APPLY_MAX_TRACKS = 2000;

export const validateSortApply = [
  scalarIdField('playlistId', 'playlistId must be a positive integer')
    .optional({ nullable: true }),
  body('title')
    .optional({ nullable: true })
    .isString()
    .withMessage('title must be a string')
    .customSanitizer((value) => stripControlChars(value))
    .trim()
    .isLength({ min: 1, max: 100 })
    .withMessage('title must be 1-100 characters'),
  body('description')
    .optional({ nullable: true, checkFalsy: true })
    .isString()
    .withMessage('description must be a string')
    .customSanitizer((value) => stripControlChars(value))
    .trim()
    .isLength({ max: 1000 })
    .withMessage('description must be at most 1000 characters'),
  body()
    .custom((value) => {
      const hasId = value?.playlistId != null;
      const hasTitle = value?.title != null;
      if (hasId === hasTitle) throw new Error('Send either playlistId or title, not both');
      return true;
    }),
  body('trackIds')
    .isArray({ min: 1, max: SORT_APPLY_MAX_TRACKS })
    .withMessage(`trackIds must be an array with 1-${SORT_APPLY_MAX_TRACKS} items`),
  scalarIdField('trackIds.*', 'Each trackId must be a positive integer'),
  handleValidationErrors
];

/** POST /api/sort/unlike — at most 100 per call, like bulk-unlike. */
export const validateSortUnlike = [
  body('trackIds')
    .isArray({ min: 1, max: 100 })
    .withMessage('trackIds must be an array with 1-100 items'),
  scalarIdField('trackIds.*', 'Each trackId must be a positive integer'),
  handleValidationErrors
];

/** GET /api/tracks/:id/stream */
export const validateTrackStream = [
  param('id')
    .isInt({ min: 1 })
    .withMessage('Track id must be a positive integer')
    .toInt(),
  handleValidationErrors
];

/**
 * Split by genre. Both bodies are checked whole in one `.custom()`: they are
 * arrays of objects (up to 2,000 tracks, or groups holding up to 5,000 ids),
 * and express-validator's per-field chains run element by element, which is
 * both slow at that size and the reason an array passes a string check.
 */
export const GENRE_CLASSIFY_MAX_TRACKS = 2000;
export const GENRE_CLASSIFY_MAX_GENRE = 300;
export const GENRE_CLASSIFY_MAX_TAGS = 5000;
export const GENRE_SPLIT_MAX_GROUPS = 10;
export const GENRE_SPLIT_MAX_TRACKS = 5000;
export const GENRE_SPLIT_TITLE_MAX = 100;
export const GENRE_SPLIT_SOURCES = ['likes', 'playlist'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalText(value, max, name) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error(`Each track ${name} must be a string or null`);
  if (value.length > max) throw new Error(`Each track ${name} must be at most ${max} characters`);
  return value;
}

/** POST /api/genres/classify — `{ tracks: [{ id, genre, tag_list }] }`. */
export const validateGenreClassify = [
  body('tracks')
    .custom((value) => {
      if (!Array.isArray(value) || value.length < 1 || value.length > GENRE_CLASSIFY_MAX_TRACKS) {
        throw new Error(`tracks must be an array with 1-${GENRE_CLASSIFY_MAX_TRACKS} items`);
      }
      for (const track of value) {
        if (!isPlainObject(track)) throw new Error('Each track must be an object');
        if (wholeIdValue(track.id) === null) throw new Error('Each track id must be a positive integer');
        optionalText(track.genre, GENRE_CLASSIFY_MAX_GENRE, 'genre');
        optionalText(track.tag_list, GENRE_CLASSIFY_MAX_TAGS, 'tag_list');
      }
      return true;
    })
    .bail()
    .customSanitizer((value) => value.map((track) => ({
      id: wholeIdValue(track.id),
      genre: track.genre ?? null,
      tag_list: track.tag_list ?? null,
    }))),
  handleValidationErrors
];

/**
 * POST /api/playlists/split — `{ groups: [{ title, trackIds }], source?, run? }`.
 * Titles are plain text for SoundCloud (stripControlChars, never `.escape()`);
 * ids become numbers and a repeat inside one group is dropped.
 */
export const validateGenreSplit = [
  body('groups')
    .custom((value) => {
      if (!Array.isArray(value) || value.length < 1 || value.length > GENRE_SPLIT_MAX_GROUPS) {
        throw new Error(`groups must be an array with 1-${GENRE_SPLIT_MAX_GROUPS} items`);
      }
      let total = 0;
      for (const group of value) {
        if (!isPlainObject(group)) throw new Error('Each group must be an object');
        if (typeof group.title !== 'string') throw new Error('Each group title must be a string');
        const title = stripControlChars(group.title).trim();
        if (title.length < 1 || title.length > GENRE_SPLIT_TITLE_MAX) {
          throw new Error(`Each group title must be 1-${GENRE_SPLIT_TITLE_MAX} characters`);
        }
        if (!Array.isArray(group.trackIds) || group.trackIds.length < 1) {
          throw new Error('Each group needs at least one track id');
        }
        total += group.trackIds.length;
        if (total > GENRE_SPLIT_MAX_TRACKS) {
          throw new Error(`At most ${GENRE_SPLIT_MAX_TRACKS} track ids per request`);
        }
        for (const id of group.trackIds) {
          if (wholeIdValue(id) === null) throw new Error('Each trackId must be a positive integer');
        }
      }
      return true;
    })
    .bail()
    .customSanitizer((value) => value.map((group) => ({
      title: stripControlChars(group.title).trim(),
      trackIds: [...new Set(group.trackIds.map(wholeIdValue))],
    }))),
  body('source')
    .optional({ nullable: true })
    .isString()
    .withMessage('source must be a string')
    .isIn(GENRE_SPLIT_SOURCES)
    .withMessage('source must be likes or playlist'),
  runField,
  handleValidationErrors
];
