import dotenv from 'dotenv';
dotenv.config();
import { createHash } from 'crypto';
import { encrypt, decrypt } from './crypto.js';
import logger from './logger.js';
import prisma from './prisma.js';
import { getTokenContext, countScCall } from './token-context.js';
import { runInTokenLane, clearTokenLanes } from './token-lane.js';
import { invalidateCachedAuth } from './auth-cache.js';
import { sleep } from './pacing.js';
import { isAllowedDownloadUrl, isAllowedDownloadRedirectTarget, isAllowedStreamUrl } from './download-utils.js';
import { cursorEndpoint } from './sc-cursor.js';
import { extractSecretToken, redactSecretToken } from './secret-link.js';

/**
 * Safely parse a fetch Response body as JSON.
 * Reads the body as text first so empty bodies (common for DELETEs, and for
 * SoundCloud hiccups that return empty 2xx responses) don't throw the opaque
 * "Unexpected end of JSON input" error. On a non-empty/unparseable body, logs the
 * real status plus a short snippet and throws a clear, sanitized error.
 */
async function parseScJson(response, { context = 'SoundCloud API', allowEmpty = true } = {}) {
  const text = await response.text();
  if (!text || text.trim() === '') {
    if (allowEmpty) return null;            // empty 2xx — fatal only where a body is required
    logger.warn(`[${context}] empty response body (status ${response.status})`);
    throw new Error(`${context}: empty response (status ${response.status})`);
  }
  try {
    return JSON.parse(text);
  } catch {
    // A body can echo the request (a secret_uri, an error page quoting the
    // URL), so the snippet is redacted like the context.
    const snippet = redactSecretToken(text.length > 200 ? `${text.slice(0, 200)}…` : text);
    logger.warn(`[${context}] non-JSON response (status ${response.status}): ${snippet}`);
    throw new Error(`${context}: invalid JSON response (status ${response.status})`);
  }
}

/**
 * Attach the secret token a resolve revealed — from the redirect Location, or
 * failing that the resource's own `secret_uri`/`uri` — as a non-enumerable
 * `secretToken`, so JSON.stringify and spreads never carry it anywhere.
 */
function withSecretToken(resource, location) {
  if (!resource || typeof resource !== 'object') return resource;
  const token = extractSecretToken(location)
    || extractSecretToken(resource.secret_uri)
    || extractSecretToken(resource.uri);
  if (token) {
    Object.defineProperty(resource, 'secretToken', { value: token, enumerable: false, configurable: true });
  }
  return resource;
}

const SC_FETCH_TIMEOUT_MS = Number(process.env.SC_FETCH_TIMEOUT_MS) || 30_000;

/** Re-applies params to a next_href: its contents are SoundCloud's, so a param
 * that must hold for the whole crawl cannot rely on being carried across. */
function withQueryParams(href, params) {
  const entries = Object.entries(params);
  if (entries.length === 0) return href;
  const url = new URL(href);
  for (const [name, value] of entries) url.searchParams.set(name, value);
  return url.toString();
}

/** Default ceilings for a full paginate() crawl. At the 200-item page size the
 * client uses everywhere, 200 pages is 40,000 items — far beyond any real
 * library, so these bound pathological cases without truncating normal ones. */
const SC_MAX_CRAWL_PAGES = Number(process.env.SC_MAX_CRAWL_PAGES) || 200;
const SC_MAX_CRAWL_MS = Number(process.env.SC_MAX_CRAWL_MS) || 120_000;

/** fetch that cannot hang: aborts after timeoutMs. SoundCloud has no SLA on
 * slow sockets; without this a single stuck request holds the response open
 * indefinitely. */
export async function fetchWithTimeout(url, options = {}, timeoutMs = SC_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  countScCall();
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    // Our own deadline fired. Re-throw with the same name and message (callers
    // match on both) plus a shape routes can recognise without string-matching.
    // A fresh Error, because DOMException's `code` is a read-only getter.
    if (controller.signal.aborted && error?.name === 'AbortError') {
      throw Object.assign(new Error(error.message), {
        name: 'AbortError',
        code: 'SC_TIMEOUT',
        status: 504,
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Gateway-class statuses worth ONE retry, on reads only. */
const SC_RETRYABLE_GATEWAY_STATUSES = new Set([502, 503, 504]);
const SC_GATEWAY_RETRY_MIN_MS = Number(process.env.SC_GATEWAY_RETRY_MIN_MS) || 300;
const SC_GATEWAY_RETRY_MAX_MS = Number(process.env.SC_GATEWAY_RETRY_MAX_MS) || 800;

/**
 * fetchWithTimeout, plus one jittered retry when a GET comes back 502/503/504.
 * Never used for a write: a duplicated create or rewrite is worse than an
 * error, so any method other than GET passes straight through.
 * `deadlineAt` (epoch ms) suppresses the retry when waiting would overrun it.
 */
async function fetchWithGatewayRetry(url, options = {}, { deadlineAt = null } = {}) {
  const response = await fetchWithTimeout(url, options);
  const method = String(options.method || 'GET').toUpperCase();
  if (method !== 'GET' || !SC_RETRYABLE_GATEWAY_STATUSES.has(response.status)) return response;
  const span = Math.max(0, SC_GATEWAY_RETRY_MAX_MS - SC_GATEWAY_RETRY_MIN_MS);
  const delay = SC_GATEWAY_RETRY_MIN_MS + Math.random() * span;
  // A crawl past its deadline is worse than reporting the 5xx now.
  if (deadlineAt !== null && Date.now() + delay >= deadlineAt) return response;
  // Drain the discarded response so its socket is released.
  try { await response.body?.cancel?.(); } catch { /* best effort */ }
  await new Promise((resolve) => setTimeout(resolve, delay));
  return fetchWithTimeout(url, options);
}

/** Sign-out is best-effort courtesy on a path the user is already leaving.
 *  It gets its own short deadline so a slow SoundCloud cannot hold a
 *  disconnect or an account deletion open for the full 30s fetch budget. */
const SC_SIGN_OUT_TIMEOUT_MS = 5_000;

/**
 * Tell SoundCloud to invalidate this access token (`POST /sign-out`), so
 * disconnecting here also drops the grant on their side rather than only
 * forgetting it on ours.
 *
 * Never throws. Every caller is already committed to tearing the local session
 * down; a failure upstream must not turn a successful disconnect into a 500.
 * Returns whether SoundCloud acknowledged it, for logging only.
 */
export async function signOut(accessToken) {
  if (!accessToken) return false;
  try {
    const response = await fetchWithTimeout('https://api.soundcloud.com/sign-out', {
      method: 'POST',
      headers: {
        'Authorization': `OAuth ${accessToken}`,
        'Accept': 'application/json',
      },
    }, SC_SIGN_OUT_TIMEOUT_MS);

    if (!response.ok) {
      // 401 here is a success in disguise: the token was already dead.
      logger.warn(`[account] SoundCloud sign-out returned ${response.status}`);
      return false;
    }
    return true;
  } catch (error) {
    // Includes the AbortError from the 5s deadline.
    logger.warn(`[account] SoundCloud sign-out failed: ${error?.name || 'Error'}`);
    return false;
  }
}

/**
 * Does this failed token-endpoint response mean the authorization is gone for
 * good, as opposed to SoundCloud having a bad minute?
 *
 * Exactly two things count:
 *   - a 400 or 401 whose JSON body says `{"error": "invalid_grant"}`;
 *   - a 401 with an *empty* body (SoundCloud returns one for a revoked grant).
 *
 * A 401 with a non-empty body that is not JSON does NOT count. That shape is
 * far more likely to be an HTML error page from a proxy or WAF in front of the
 * token endpoint than a revocation, and acting on it would delete a live
 * user's tokens because of someone else's infrastructure.
 *
 * Network errors, timeouts, 429 and every 5xx are likewise excluded:
 * disconnecting a user because SoundCloud was briefly down would log them out
 * and destroy their tokens over a transient blip.
 */
export function isInvalidGrantResponse(status, bodyText) {
  if (status !== 400 && status !== 401) return false;

  const text = typeof bodyText === 'string' ? bodyText.trim() : '';
  // Empty body: unambiguous on a 401, meaningless on a 400.
  if (!text) return status === 401;

  try {
    return JSON.parse(text)?.error === 'invalid_grant';
  } catch {
    // Non-empty and not JSON — an error page, not an OAuth error.
    return false;
  }
}

/**
 * The result of the most recent successful refresh for a user, kept for a
 * short while after the exchange settles and tagged with the refresh token(s)
 * that were spent to produce it.
 *
 * The lane (token-lane.js) only shares refreshes that OVERLAP. The common
 * case is sequential: `authenticateUser` captures `req.accessToken` /
 * `req.refreshToken` once and every `scRequest` a route makes is handed that
 * same pair, so at an access-token expiry boundary the first call refreshes
 * and the second re-presents the refresh token the first one already spent.
 * SoundCloud answers a spent refresh token with `invalid_grant` — the same
 * thing it says about a revoked grant. This memo means the second call never
 * asks: it is handed the pair the first call obtained.
 *
 * Per-process, bounded, and short-lived, matching the auth memo it sits
 * beside — and, like that one, dropped the moment the connection is torn down
 * (`forgetRecentRotation`, called from `disconnectUser`).
 */
const recentRotations = new Map();
const ROTATION_MEMO_TTL_MS = Number(process.env.SC_ROTATION_MEMO_TTL_MS) || 60_000;
const ROTATION_MEMO_MAX_ENTRIES = 1000;

/** How much life an access token must have left before it is worth reusing. */
const ACCESS_TOKEN_SKEW_MS = 60_000;

function rememberRotation(userId, consumedTokens, tokens) {
  if (!userId || !tokens?.access_token) return;
  const consumed = new Set((consumedTokens || []).filter(Boolean));
  if (consumed.size === 0) return;
  recentRotations.delete(userId);
  recentRotations.set(userId, { consumed, tokens, expiresAt: Date.now() + ROTATION_MEMO_TTL_MS });
  while (recentRotations.size > ROTATION_MEMO_MAX_ENTRIES) {
    const oldest = recentRotations.keys().next();
    if (oldest.done) break;
    recentRotations.delete(oldest.value);
  }
}

function readRecentRotation(userId, presentedRefreshToken) {
  const entry = recentRotations.get(userId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    recentRotations.delete(userId);
    return null;
  }
  return entry.consumed.has(presentedRefreshToken) ? entry.tokens : null;
}

/**
 * Rotated pairs that could not be saved, keyed by userId:
 * `{ consumed: Set<sha256(refresh token)>, tokens, expiresAt }`.
 *
 * The exchange rotates the refresh token upstream BEFORE the save runs, so a
 * save that fails for good (a P2024 pool timeout, a reset connection) leaves
 * the row holding a token SoundCloud has already spent. The next request
 * presents it, is refused with invalid_grant, and `_resolveInvalidGrant` —
 * finding the stored token equal to the one presented — would conclude
 * "revoked" and tear a live user down. Holding the new pair here is what
 * stops that: a caller presenting a consumed token is handed the held pair
 * (and the save is tried again) instead of being sent upstream or classified.
 *
 * Unlike the rotation memo this has no TTL, because the danger it covers does
 * not expire: the row stays wrong until a save succeeds. An entry is dropped
 * on the first successful save and by `forgetRecentRotation` (disconnect,
 * account deletion). Only hashes of the consumed tokens are kept; the pair
 * itself is plaintext, like the rotation memo, for the same reason.
 *
 * One entry per user. Operations for a user run one at a time (see
 * `token-lane.js`), so an entry is only ever replaced by the result of a
 * later exchange. As a second line each pair carries the `sequence` of its
 * exchange (`nextRotationSequence`, larger is later): an older pair never
 * replaces a newer held one, and a save drops the held pair only if that pair
 * is the one saved or older.
 *
 * **It does not survive a restart.** A process that dies holding a pair
 * leaves the row on the spent token, and that user's next request is torn
 * down exactly as before. Nothing in this table can fix that: the pair is
 * held because the database would not take a write. See CLAUDE.md, Account
 * lifecycle, for what would (checking the row is writable before spending
 * the token, and a marker column for the crash in between).
 */
const unsavedRotations = new Map();

function hashRefreshToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

/** Order of exchange results within this process: a later exchange gets a larger number. */
let rotationSequence = 0;
function nextRotationSequence() {
  rotationSequence += 1;
  return rotationSequence;
}

function holdUnsavedRotation(userId, consumedTokens, tokens, sequence) {
  if (!userId || !tokens?.access_token || !tokens?.refresh_token) return;
  // Merge with an earlier entry: if a held pair was itself exchanged and that
  // save failed too, every token spent along the way still maps to the newest
  // pair.
  const existing = unsavedRotations.get(userId);
  const consumed = new Set(existing?.consumed || []);
  for (const token of consumedTokens || []) {
    if (token) consumed.add(hashRefreshToken(token));
  }
  if (consumed.size === 0) return;
  // Never backwards: a pair from a later exchange is already held.
  if (existing && existing.sequence > sequence) {
    existing.consumed = consumed;
    return;
  }
  unsavedRotations.set(userId, {
    consumed,
    tokens,
    sequence,
    expiresAt: Date.now() + ((tokens.expires_in || 3600) * 1000),
  });
}

/**
 * The pair with this `sequence` reached the row, so a held pair that is the
 * same one, or older, is no longer needed. A held pair from a later exchange
 * means the row is behind again already, and stays.
 */
function dropUnsavedRotationAfterSave(userId, sequence) {
  const entry = unsavedRotations.get(userId);
  if (entry && entry.sequence <= sequence) unsavedRotations.delete(userId);
}

/**
 * A resume found its held pair superseded: the row holds something the pair
 * did not replace. Forget that pair and what the rotation memo says about it,
 * and nothing else. A held pair from a later exchange is not this one's to
 * drop, and no generation is bumped: nothing happened to the user's
 * connection, one pair turned out to be stale.
 */
function forgetSupersededRotation(userId, held) {
  dropUnsavedRotationAfterSave(userId, held.sequence);
  const remembered = recentRotations.get(userId);
  if (remembered && remembered.tokens.refresh_token === held.tokens.refresh_token) {
    recentRotations.delete(userId);
  }
}

function readUnsavedRotation(userId, presentedRefreshToken) {
  const entry = unsavedRotations.get(userId);
  if (!entry || !presentedRefreshToken) return null;
  return entry.consumed.has(hashRefreshToken(presentedRefreshToken)) ? entry : null;
}

/** The held pair with `expires_in` counted from now, not from the exchange,
 *  so re-saving or re-holding it does not push its expiry forward. */
function heldTokensNow(entry) {
  return {
    ...entry.tokens,
    expires_in: Math.max(0, Math.floor((entry.expiresAt - Date.now()) / 1000)),
  };
}

/**
 * Forget-generations for users with a token operation in progress:
 * userId → `{ generation, active }`.
 *
 * A login, a disconnect and an account deletion each end with
 * `forgetRecentRotation`, and each waits in the lane (token-lane.js) for a
 * running refresh, so in the ordinary course none of them completes inside a
 * save. This is for when one does: it gave up waiting (the lane's wait is
 * bounded for them), or something forgets without the lane. Each save and
 * each resume takes a watch before its first await; `forgetRecentRotation`
 * bumps the generation. Once a watch has seen a forget:
 *
 *   - every further write is a compare-and-swap: the row is read, has to hold
 *     a token this pair replaced, and is written only if it is still that
 *     ciphertext (`_swapStoredTokens`). A row that is gone ends the save
 *     (P2025) without a write, so a login inserting a new row a moment later
 *     is not written over;
 *   - nothing is held, remembered or returned, even if the write had already
 *     landed when the forget ran and only its acknowledgement came late.
 *
 * Bounded: an entry exists only while an operation for that user is running,
 * and is deleted when the last watch ends. A forget with nothing in flight has
 * nothing to tell and records nothing.
 *
 * What this cannot see is a write to the row that made no forget, or has not
 * made it yet, and anything that happened before the save began (during the
 * exchange). A save in that position is the ordinary unconditional update and
 * writes over whatever is there (pinned as a `test.failing` in
 * tests/token-save-cas.test.js). The lane is what keeps a login out of that
 * position.
 */
const persistWatches = new Map();

/** What `_readStoredTokens` returns, when asked, for a read that failed. */
const STORED_UNREADABLE = Symbol('stored-tokens-unreadable');

function beginPersistWatch(userId) {
  let watch = persistWatches.get(userId);
  if (!watch) {
    watch = { generation: 0, active: 0 };
    persistWatches.set(userId, watch);
  }
  watch.active += 1;
  const start = watch.generation;
  return {
    forgotten: () => watch.generation !== start,
    end: () => {
      watch.active -= 1;
      if (watch.active === 0 && persistWatches.get(userId) === watch) persistWatches.delete(userId);
    },
  };
}

/**
 * Forget a user's last rotation, and any rotated pair still waiting to be
 * saved. Called wherever the stored tokens stop being what this process thinks
 * they are — the same contract as `invalidateCachedAuth`, and for the same
 * reason. Both maps hold plaintext tokens. A save in flight for the user is
 * told too (`persistWatches`), so it cannot re-create what this just dropped.
 */
export function forgetRecentRotation(userId) {
  if (userId != null) {
    recentRotations.delete(userId);
    unsavedRotations.delete(userId);
    const watch = persistWatches.get(userId);
    if (watch) watch.generation += 1;
  }
}

/** Test seam: how many users have a save being watched for a forget. */
export function persistWatchCount() {
  return persistWatches.size;
}

/** Drop every remembered rotation and held pair, and anything a test left
 *  running or waiting in the lane. Tests only. */
export function clearRecentRotations() {
  recentRotations.clear();
  unsavedRotations.clear();
  persistWatches.clear();
  clearTokenLanes();
}

function tokenSaveSuperseded() {
  return Object.assign(
    new Error('Token save abandoned: the stored pair changed during the save'),
    { code: 'TOKEN_SAVE_SUPERSEDED' },
  );
}

/** The row is gone: what `update` says on its own, for the paths that do not call it. */
function tokenRowGone() {
  return Object.assign(new Error('Token save abandoned: the stored pair is gone'), { code: 'P2025' });
}

/**
 * Retries for saving a rotated pair, after the first attempt. Short, because a
 * request is waiting on them; the held pair above covers a longer outage.
 */
const PERSIST_RETRY_DELAYS_MS = [50, 150, 400];

class SoundCloudClient {
  constructor() {
    this.baseUrl = 'https://api.soundcloud.com';
    this.clientId = process.env.SOUNDCLOUD_CLIENT_ID;
    this.clientSecret = process.env.SOUNDCLOUD_CLIENT_SECRET;
    this.redirectUri = process.env.SOUNDCLOUD_REDIRECT_URI;
    this.encryptionKey = process.env.ENCRYPTION_KEY;

    if (!this.clientId || !this.clientSecret || !this.redirectUri || !this.encryptionKey) {
      throw new Error('Missing required SoundCloud environment variables');
    }
  }

  /**
   * Exchange authorization code for access tokens
   */
  async exchangeCodeForTokens(code, codeVerifier) {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: this.redirectUri,
      code,
      code_verifier: codeVerifier
    });

    const response = await fetchWithTimeout('https://secure.soundcloud.com/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString()
    });

    if (!response.ok) {
      const errorText = await response.text();
      // Sanitize error - don't include full response body which might contain tokens
      const sanitizedError = errorText.length > 200 
        ? errorText.substring(0, 200) + '...' 
        : errorText;
      throw new Error(`Token exchange failed: ${response.status}`);
    }

    return parseScJson(response, { context: 'Token exchange', allowEmpty: false });
  }

  /**
   * Refresh access tokens using refresh token
   */
  async refreshTokens(refreshToken) {
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: refreshToken
    });

    const response = await fetchWithTimeout('https://secure.soundcloud.com/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString()
    });

    if (!response.ok) {
      const errorText = await response.text();
      // Sanitize error - don't include full response body
      const error = new Error(`Token refresh failed: ${response.status}`);
      // Flag (rather than re-encode in the message) so the caller can tell a
      // revoked authorization from a transient failure without string-matching
      // a message that is deliberately kept free of response detail.
      error.invalidGrant = isInvalidGrantResponse(response.status, errorText);
      throw error;
    }

    return parseScJson(response, { context: 'Token refresh', allowEmpty: false });
  }

  async refreshTokensAndPersist(refreshToken) {
    const context = getTokenContext();
    const userId = context?.userId;

    // No user context => nothing to collide on (and nothing to persist).
    if (!userId) return this._refreshAndPersistNow(refreshToken, null);

    // One token operation per user at a time (see token-lane.js): the whole
    // decision below, a resume of a held pair included, not only the
    // exchange. A caller presenting the same token shares the running
    // refresh; one presenting another token waits its turn and then decides
    // for itself, because the running answer was computed for another token.
    return runInTokenLane(userId, () => this._refreshOnce(refreshToken, userId), { shareKey: refreshToken });
  }

  /** One refresh decision for one user. Runs as a lane operation. */
  async _refreshOnce(refreshToken, userId) {
    // An earlier exchange spent this token and its replacement never reached
    // the database. Checked before the rotation memo, because only this path
    // tries the save again. Its access token still good: serve it. Expired:
    // the held refresh token is the live one upstream, so exchange that one.
    const held = readUnsavedRotation(userId, refreshToken);
    if (held) {
      if (held.expiresAt - Date.now() > ACCESS_TOKEN_SKEW_MS) {
        const resumed = await this._resumeUnsavedRotation(userId, held);
        if (resumed) return resumed;
        // null: the held pair is not the user's any more (a login, a
        // disconnect). It was dropped, and with it what the rotation memo
        // said about it, so the ordinary path below settles the presented
        // token against the database.
      } else {
        refreshToken = held.tokens.refresh_token;
      }
    }

    // Sequential case: an earlier call in this same request (or one a moment
    // ago) already spent this exact refresh token. Presenting it again would
    // be answered `invalid_grant`, which upstream is indistinguishable from a
    // revoked grant. Hand back what that exchange produced instead.
    const alreadyRotated = readRecentRotation(userId, refreshToken);
    if (alreadyRotated) return alreadyRotated;

    return this._refreshAndPersistNow(refreshToken, userId);
  }

  /** The original, un-deduplicated refresh+persist. Do not call directly. */
  async _refreshAndPersistNow(refreshToken, userId) {
    if (!userId) {
      // Refuse, rather than exchange and throw the result away.
      //
      // A context-free refresh can only ever strand the caller. The exchange
      // rotates the refresh token upstream, there is no userId to persist the
      // replacement against, and the row is left holding a token SoundCloud
      // has already consumed. The user's next request presents it, is refused
      // with invalid_grant, and — because the stored token really IS the one
      // presented — `_resolveInvalidGrant` correctly concludes "revoked" and
      // deletes their tokens. So the quiet version of this turns into an
      // account teardown one request later, which is how it reached a
      // Critical: `growth-scheduler.js` ran from a boot-time timer with no
      // AsyncLocalStorage store and did exactly this, daily.
      //
      // The old behaviour exchanged first and warned afterwards
      // ("Token refresh completed without user context; refreshed tokens were
      // not persisted"), then carried on. That line is what to grep for in
      // logs predating this change — it means somebody was stranded.
      //
      // Every SoundCloud caller either runs inside `authenticateUser` (which
      // opens the context) or must open one itself with `runWithTokenContext`.
      logger.warn('Token refresh without user context: refusing the exchange, because the refreshed tokens could not be persisted');
      throw new Error('Token refresh failed: no user context');
    }

    let newTokens;
    try {
      newTokens = await this.refreshTokens(refreshToken);
    } catch (error) {
      // `invalid_grant` is what SoundCloud says about a revoked grant AND what
      // it says about a refresh token that has simply already been spent. Only
      // one of those should destroy the connection, so ask which it is.
      if (error?.invalidGrant && userId) {
        const recovered = await this._resolveInvalidGrant(refreshToken, userId);
        // A pair came back: the token presented was stale, not revoked. Hand it
        // to the caller so its retry succeeds.
        if (recovered) return recovered;
      }
      // Rethrow either way: scRequest still converts this into the generic
      // "Token refresh failed" the caller has always seen.
      throw error;
    }

    await this._persistRefreshedTokens(userId, newTokens, [refreshToken], {
      sequence: nextRotationSequence(),
    });
    return newTokens;
  }

  /**
   * Store a freshly exchanged pair and tell the rest of the process about it.
   *
   * `consumedTokens` are the refresh tokens this exchange spent. Each one is
   * now dead upstream, so a later caller that presents one is served from the
   * rotation memo instead of being reported as revoked.
   *
   * The save is retried (`PERSIST_RETRY_DELAYS_MS`), except on P2025: the row
   * is gone because a disconnect or an account deletion won the race, and the
   * pair must die with it. If every attempt fails the pair is held in
   * `unsavedRotations` rather than dropped — see there for why dropping it
   * gets the user torn down — and the error is rethrown.
   *
   * Which statement an attempt issues:
   *   - with no forget seen and no `expectedRefresh`, the unconditional
   *     update it has always been. An ordinary refresh makes no extra query.
   *   - with `expectedRefresh` (the resume passes the ciphertext it compared),
   *     a compare-and-swap on it (`_swapStoredTokens`).
   *   - once `watch` has seen a forget, on any attempt including the first:
   *     read the row, then compare-and-swap on what was read. Gone: P2025, no
   *     write. Holding this pair already: saved. Holding anything the pair
   *     did not replace, or unreadable: superseded, no write.
   *
   * After the write, a forget seen at any point means nothing is remembered,
   * held or returned: the save ends as superseded, whether or not it landed.
   *
   * `sequence` orders this pair among exchange results (`unsavedRotations`).
   * `stillReplaces(token)` says whether the row may hold `token` and still be
   * written; it defaults to "is one of `consumedTokens`".
   */
  async _persistRefreshedTokens(userId, newTokens, consumedTokens, {
    sequence = nextRotationSequence(),
    expectedRefresh = null,
    stillReplaces = null,
    watch: callerWatch = null,
  } = {}) {
    if (!userId || !newTokens?.access_token || !newTokens?.refresh_token) return false;

    const expiresAt = new Date(Date.now() + ((newTokens.expires_in || 3600) * 1000));
    const data = {
      encrypted: encrypt(newTokens.access_token, this.encryptionKey),
      refresh: encrypt(newTokens.refresh_token, this.encryptionKey),
      expiresAt,
    };
    const replaced = new Set((consumedTokens || []).filter(Boolean));
    const replaces = stillReplaces || ((token) => replaced.has(token));
    // Ciphertext the row must still hold for the write to go ahead.
    let expected = expectedRefresh;
    const watch = callerWatch || beginPersistWatch(userId);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          if (watch.forgotten()) {
            // A disconnect, deletion or login completed since this operation
            // began. Write only over a row known to still hold a token this
            // pair replaced, and only if it is still that row at the write.
            const stored = await this._readStoredTokens(userId, { distinguishUnreadable: true });
            // Unreadable may be a login's fresh pair: never written over.
            if (stored === STORED_UNREADABLE) throw tokenSaveSuperseded();
            // Gone. Not left to `update` to report: a login can insert its
            // row between this read and that write.
            if (!stored) throw tokenRowGone();
            // An earlier attempt landed although it reported failure.
            if (stored.refresh === newTokens.refresh_token) break;
            if (!replaces(stored.refresh)) throw tokenSaveSuperseded();
            expected = stored.refreshCiphertext;
          }
          const values = { ...data, updatedAt: new Date() };
          if (expected) await this._swapStoredTokens(userId, expected, values, newTokens.refresh_token, replaces);
          else await prisma.token.update({ where: { userId }, data: values });
          break;
        } catch (error) {
          if (error?.code === 'P2025' || error?.code === 'TOKEN_SAVE_SUPERSEDED') throw error;
          // The row was rewritten with a token this pair still replaces (a
          // re-encryption): the next attempt swaps against the new ciphertext.
          if (error?.code === 'TOKEN_ROW_REWRITTEN') expected = error.refreshCiphertext;
          if (attempt < PERSIST_RETRY_DELAYS_MS.length) {
            await sleep(PERSIST_RETRY_DELAYS_MS[attempt]);
            continue;
          }
          // Forgotten while saving: holding now would re-create, after the
          // forget, the plaintext pair it just dropped.
          if (watch.forgotten()) throw error;
          // Every attempt failed. The tokens in `consumedTokens` are spent
          // upstream and `newTokens` is the only live pair; keep it.
          logger.error(`[auth] could not save a rotated token pair after ${attempt + 1} attempts; holding it in memory`);
          holdUnsavedRotation(userId, consumedTokens, newTokens, sequence);
          invalidateCachedAuth(userId);
          rememberRotation(userId, consumedTokens, newTokens);
          throw error;
        }
      }

      // The auth memo is now holding the tokens we just replaced. SoundCloud
      // rotates the refresh token on every exchange, so serving the memo after
      // this point would hand out a refresh token that no longer works.
      invalidateCachedAuth(userId);
      // The write landed, but a disconnect, deletion or login completed before
      // its acknowledgement was handled here. The stored pair is theirs to
      // describe now: remember nothing, serve nothing.
      if (watch.forgotten()) throw tokenSaveSuperseded();
      // Saved: the row is the source of truth again.
      dropUnsavedRotationAfterSave(userId, sequence);
      rememberRotation(userId, consumedTokens, newTokens);
      return true;
    } finally {
      if (!callerWatch) watch.end();
    }
  }

  /**
   * Compare-and-swap for the token row: write `values` only if the row's
   * `refresh` column is still byte-for-byte `expectedRefresh`, the ciphertext
   * a caller read and compared a moment ago. One UPDATE ... WHERE, so the
   * check and the write are one statement and nothing can land between them.
   *
   * It needs no version column because the ciphertext already is one:
   * `encrypt()` draws a fresh random nonce, and every writer of this table
   * (the login upsert, this save, the key-rotation script) writes `refresh`
   * anew, so any write at all changes it, even one storing the same token.
   * `server/scripts/rotate-encryption-key.js` guards its writes the same way.
   *
   * When nothing was swapped the row is read again to say why:
   *   - gone: a disconnect or deletion won. Thrown as P2025, like `update`.
   *   - already holding this pair: an earlier attempt landed although it
   *     reported failure. Saved.
   *   - holding a token this pair still replaces, under another ciphertext:
   *     the row was re-encrypted. Thrown as TOKEN_ROW_REWRITTEN with the new
   *     ciphertext, and the save tries again against that.
   *   - anything else: superseded. Never written over.
   * A re-read that fails throws as an ordinary save failure and is retried:
   * it is not evidence of anything.
   */
  async _swapStoredTokens(userId, expectedRefresh, values, newRefreshToken, replaces) {
    const { count } = await prisma.token.updateMany({
      where: { userId, refresh: expectedRefresh },
      data: values,
    });
    if (count > 0) return;

    const stored = await this._readStoredTokens(userId, { distinguishUnreadable: true });
    if (stored === STORED_UNREADABLE) {
      throw new Error('Token save not confirmed: the stored pair could not be re-read');
    }
    if (!stored) throw tokenRowGone();
    if (stored.refresh === newRefreshToken) return;
    if (replaces(stored.refresh)) {
      throw Object.assign(
        new Error('Token save not applied: the stored pair was rewritten unchanged'),
        { code: 'TOKEN_ROW_REWRITTEN', refreshCiphertext: stored.refreshCiphertext },
      );
    }
    throw tokenSaveSuperseded();
  }

  /**
   * Serve a held pair (see `unsavedRotations`) and try once more to save it.
   * A save that fails again keeps the pair held and still returns it: the
   * pair is live upstream whether or not the row has caught up.
   *
   * The save only overwrites a row that still holds a token this pair
   * replaced. A row that has moved on to something else was written by a
   * later login (the callback forgets the held pair too, but this does not
   * rely on it), and writing the held pair over it would replace a fresh
   * grant with an older one. Then the held pair is forgotten, and with it
   * what the rotation memo says about it (`forgetSupersededRotation`), and
   * null is returned: the memo would otherwise go on handing out the held
   * pair for the token just presented.
   *
   * The read and the write are separated by an await, so the write is a
   * compare-and-swap on the ciphertext that was read (`_swapStoredTokens`):
   * whatever lands in between changes that ciphertext and the write does
   * nothing. Other token operations for this user wait in the lane meanwhile,
   * so this covers the one that did not.
   *
   * Null also when any of those completed during the resume, whatever the
   * save did: the pair is not served after a forget.
   */
  async _resumeUnsavedRotation(userId, held) {
    const watch = beginPersistWatch(userId);
    try {
      const tokens = await this._resumeUnsavedRotationNow(userId, held, watch);
      return watch.forgotten() ? null : tokens;
    } finally {
      watch.end();
    }
  }

  async _resumeUnsavedRotationNow(userId, held, watch) {
    const tokens = heldTokensNow(held);
    const stored = await this._readStoredTokens(userId, { distinguishUnreadable: true });
    // Unreadable: no evidence either way, so do not write. The pair is still
    // live upstream; serve it and leave it held.
    if (stored === STORED_UNREADABLE) return tokens;
    // No row: only a disconnect, a deletion or retention removes one, so the
    // pair is nobody's any more. A save that fails for another reason on a
    // row that has just gone can leave one held (a pool timeout where the
    // update would have said P2025). Same ending as finding it moved on.
    if (!stored) {
      forgetSupersededRotation(userId, held);
      return null;
    }
    if (stored.refresh === held.tokens.refresh_token) {
      // Already saved (an earlier attempt landed although it reported failure).
      dropUnsavedRotationAfterSave(userId, held.sequence);
      return tokens;
    }
    if (!held.consumed.has(hashRefreshToken(stored.refresh))) {
      logger.warn('[auth] dropping a held token pair: the stored pair has moved on since it was held');
      forgetSupersededRotation(userId, held);
      return null;
    }
    try {
      // No consumed tokens to add: the held entry already maps them.
      await this._persistRefreshedTokens(userId, tokens, [], {
        sequence: held.sequence,
        expectedRefresh: stored.refreshCiphertext,
        stillReplaces: (token) => held.consumed.has(hashRefreshToken(token)),
        watch,
      });
    } catch (error) {
      // Superseded: the row changed after the read above, or a forget landed.
      // Same ending as finding it moved on at the read.
      if (error?.code === 'TOKEN_SAVE_SUPERSEDED') {
        forgetSupersededRotation(userId, held);
        return null;
      }
      // P2025: the row went while we held its replacement. Nothing to serve.
      // Dropped by sequence, like every other ending: by the time this is
      // heard, a login may have come and gone and hold a newer pair.
      if (error?.code === 'P2025') {
        dropUnsavedRotationAfterSave(userId, held.sequence);
        throw error;
      }
      // Already logged and still held by _persistRefreshedTokens.
    }
    return tokens;
  }

  /**
   * Read and decrypt the stored token pair. Returns null when there is no row,
   * or when it cannot be read or decrypted. Never throws.
   *
   * "Cannot read" deliberately collapses into the same answer as "no row",
   * because the only thing this is used for is deciding whether to destroy a
   * user's connection. That decision must rest on positive evidence; a
   * database hiccup or a rotated key must never supply it.
   *
   * `distinguishUnreadable` returns `STORED_UNREADABLE` instead of null for a
   * failed read, for the one caller where "missing" and "unknown" lead to
   * different writes (the compare before a save retry).
   */
  async _readStoredTokens(userId, { distinguishUnreadable = false } = {}) {
    try {
      const row = await prisma.token.findUnique({ where: { userId } });
      if (!row?.refresh) return null;
      const expiresAt = row.expiresAt ? new Date(row.expiresAt) : null;
      return {
        refresh: decrypt(row.refresh, this.encryptionKey),
        // As stored. Only ever compared against the column, never decrypted
        // again or logged.
        refreshCiphertext: row.refresh,
        access: row.encrypted ? decrypt(row.encrypted, this.encryptionKey) : null,
        expiresAt: expiresAt && !Number.isNaN(expiresAt.getTime()) ? expiresAt : null,
      };
    } catch {
      // No identifiers, no ciphertext — just the fact.
      logger.warn('[auth] could not read the stored token pair');
      return distinguishUnreadable ? STORED_UNREADABLE : null;
    }
  }

  /**
   * SoundCloud refused a refresh token with `invalid_grant`. That means one of
   * two very different things, and the OAuth error code does not distinguish
   * them:
   *
   *   1. the user revoked this app in SoundCloud's settings — the grant is
   *      gone and the local connection should be torn down; or
   *   2. the refresh token presented had simply already been spent. Every
   *      exchange rotates it, and a route that makes two SoundCloud calls
   *      hands the same captured pair to both, so the second call presents a
   *      token the first consumed. Nothing is wrong: the current pair is in
   *      the database, freshly written.
   *
   * Reading (2) as (1) deletes a live user's tokens and starts the
   * account-deletion clock on an ordinary hourly expiry boundary, so the
   * database settles it. If the stored refresh token is still the one that was
   * presented, nothing has rotated and the grant really is gone. If it has
   * moved on, it is case (2) — and this returns a usable pair so the caller's
   * retry succeeds rather than failing.
   *
   * **This is the load-bearing half of the fix, not the memo.** The memo above
   * only saves a round trip, and only for a spent token re-presented in this
   * process inside its TTL; this is what prevents the teardown in every other
   * case. Do not drop it as redundant.
   *
   * **It assumes one worker, and that assumption is a correctness constraint.**
   * Inside one process the lane (token-lane.js) holds a refresh until its
   * save has completed, so a second caller either shares that promise or
   * reads the rotated row. Across processes there is no such ordering: two
   * instances can present the same token, the loser reads the row before the
   * winner's save lands, sees it still equal to what it presented, and tears
   * a live user down. `infra/main.bicep` pins `numberOfWorkers: 1`; raising it
   * needs a way for this read to tell that another process is mid-rotation
   * (a `rotationStartedAt` marker claimed before the exchange; see CLAUDE.md,
   * Account lifecycle). The conditional write in `_swapStoredTokens` is not
   * that: it protects a save, not this decision.
   *
   * @returns {Promise<object|null>} tokens to continue with, or null to let the
   *   original error propagate (including after a genuine disconnect)
   */
  async _resolveInvalidGrant(presentedRefreshToken, userId) {
    // A token whose replacement is held in memory is spent, not revoked, even
    // though the row still holds it — that is exactly what a failed save
    // looks like below. Never tear it down.
    const held = readUnsavedRotation(userId, presentedRefreshToken);
    if (held) return heldTokensNow(held);

    const stored = await this._readStoredTokens(userId);

    // Nothing readable to compare against: either the row is already gone (a
    // disconnect or an account deletion got there first, and re-running the
    // teardown would only restart the deletion clock) or the database or key
    // is unavailable. Neither is evidence of a revocation.
    if (!stored) return null;

    if (stored.refresh === presentedRefreshToken) {
      // The token presented IS the current one, so nothing rotated it: the
      // grant is gone. The user revoked us from their account settings, or
      // SoundCloud invalidated it. The stored pair is dead weight and every
      // later request would 401 against it, so tear the connection down now.
      // No signOut: there is nothing left to sign out of.
      await this._disconnectRevoked(userId, stored);
      return null;
    }

    // The stored pair has moved on since this caller captured its copy. That
    // is the ordinary expiry-boundary shape, not a revocation.
    logger.warn('[auth] invalid_grant for a superseded refresh token — treated as a spent token, not a revocation');

    if (stored.access && stored.expiresAt
        && stored.expiresAt.getTime() - Date.now() > ACCESS_TOKEN_SKEW_MS) {
      // The stored access token still has life in it; no exchange needed.
      //
      // Deliberately NOT remembered in the rotation memo. The read above and
      // this line are separated by an await, so a disconnect can run to
      // completion in between — delete the row, then `forgetRecentRotation` —
      // and a memo write here would land *after* the forget, serving a live
      // pair for a minute against a row that no longer exists. That is the
      // auth-memo landmine one layer down. What it would have bought is one
      // saved exchange on a *third* call presenting the same stale token,
      // which is not worth a write that happens after the only ordering
      // guarantee has passed. The success-path write in
      // `_persistRefreshedTokens` is safe by construction: its `token.update`
      // throws on a missing row before the memo is touched.
      return {
        access_token: stored.access,
        refresh_token: stored.refresh,
        expires_in: Math.floor((stored.expiresAt.getTime() - Date.now()) / 1000),
      };
    }

    // The stored access token has expired too — a long-running job holding one
    // captured pair for over an hour. One exchange with the CURRENT refresh
    // token; if that also comes back invalid_grant, the grant really is gone.
    // The stored token was itself spent by an exchange whose result never
    // reached the row: the held pair is the live one. Re-exchanging the
    // stored token would be refused with invalid_grant and read as revocation.
    // Unless the token just refused IS the held one: that is the live token
    // being refused on its own merits, which is a revocation.
    const heldForStored = readUnsavedRotation(userId, stored.refresh);
    if (heldForStored) {
      if (heldForStored.tokens.refresh_token !== presentedRefreshToken) {
        return heldTokensNow(heldForStored);
      }
      await this._disconnectRevoked(userId, stored);
      return null;
    }

    let refreshed;
    try {
      refreshed = await this.refreshTokens(stored.refresh);
    } catch (retryError) {
      if (retryError?.invalidGrant) await this._disconnectRevoked(userId, stored);
      return null;
    }
    await this._persistRefreshedTokens(userId, refreshed, [presentedRefreshToken, stored.refresh], {
      sequence: nextRotationSequence(),
    });
    return refreshed;
  }

  /**
   * Tear the connection down after a confirmed revocation. Never throws.
   *
   * `stored` is the row the revocation was judged on. The teardown applies to
   * that row only: by the time it runs, a login that did not wait for this
   * refresh may have stored a new pair, and that one is not ours to delete.
   */
  async _disconnectRevoked(userId, stored) {
    try {
      // Dynamic import: account-lifecycle imports signOut from this module, so
      // a static import here would close the cycle at module-evaluation time.
      const { disconnectUser } = await import('./account-lifecycle.js');
      await disconnectUser(userId, { reason: 'revoked', onlyIfStoredRefresh: stored.refreshCiphertext });
    } catch (disconnectError) {
      logger.error('[account] disconnect after revocation failed:', disconnectError);
    }
  }

  /**
   * Make authenticated request to SoundCloud API with automatic token refresh
   *
   * `shouldAbort` (optional) is asked before every re-send this method makes on
   * its own — after a 401 refresh and after each 429 backoff. A background
   * write (the growth engagement job) passes its cancel flag, so a request
   * waiting out a Retry-After is not sent again once the user has
   * disconnected or deleted the account. The first send cannot be recalled.
   */
  async scRequest(endpoint, accessToken, refreshToken, options = {}) {
    const { max429Retries = 3, retryAttempt = 0, shouldAbort = null, ...fetchOptions } = options;
    const throwIfAborted = () => {
      if (typeof shouldAbort === 'function' && shouldAbort()) {
        throw Object.assign(new Error('SoundCloud request cancelled'), { code: 'SC_CANCELLED' });
      }
    };
    const url = `${this.baseUrl}${endpoint}`;
    // What log lines and error objects may say about this call: a private
    // playlist read carries `secret_token=s-…`, a credential, in the endpoint.
    const logEndpoint = redactSecretToken(endpoint);
    
    const response = await fetchWithGatewayRetry(url, {
      ...fetchOptions,
      headers: {
        'Authorization': `OAuth ${accessToken}`,
        'Accept': 'application/json',
        ...fetchOptions.headers
      }
    });

    // Handle 401 - token expired, try to refresh
    if (response.status === 401) {
      try {
        const newTokens = await this.refreshTokensAndPersist(refreshToken);
        const newAccessToken = newTokens.access_token;
        throwIfAborted();

        // Retry the request with new token
        const retryResponse = await fetchWithTimeout(url, {
          ...fetchOptions,
          headers: {
            'Authorization': `OAuth ${newAccessToken}`,
            'Accept': 'application/json',
            ...fetchOptions.headers
          }
        });

        if (!retryResponse.ok) {
          // Don't include response body in error message
          throw new Error(`API request failed after token refresh: ${retryResponse.status}`);
        }

        return parseScJson(retryResponse, { context: logEndpoint });
      } catch (refreshError) {
        // A cancel (shouldAbort) is not a refresh failure: keep its code so
        // the caller can tell it apart from a broken connection.
        if (refreshError?.code === 'SC_CANCELLED') throw refreshError;
        // Don't expose refresh error details
        throw new Error(`Token refresh failed`);
      }
    }

    // Handle 429 - rate limit, implement exponential backoff
    if (response.status === 429) {
      if (retryAttempt >= max429Retries) {
        // `status` lets a caller stop a loop on the rate limit without
        // string-matching the message (see bulk-like in routes/api.js).
        throw Object.assign(new Error(`API request failed: 429`), { status: 429 });
      }
      const retryAfter = response.headers.get('Retry-After');
      const delay = retryAfter ? parseInt(retryAfter) * 1000 : 1000;
      
      await new Promise(resolve => setTimeout(resolve, delay));
      throwIfAborted();
      return this.scRequest(endpoint, accessToken, refreshToken, {
        ...fetchOptions,
        max429Retries,
        shouldAbort,
        retryAttempt: retryAttempt + 1,
      });
    }

    if (!response.ok) {
      // Don't include response body in error message to prevent secret leakage
      throw Object.assign(new Error(`API request failed: ${response.status}`), {
        status: response.status,
        endpoint: logEndpoint,
        method: String(fetchOptions.method || 'GET').toUpperCase(),
      });
    }

    return parseScJson(response, { context: logEndpoint });
  }

  /**
   * Get current user information
   */
  async getMe(accessToken, refreshToken) {
    return this.scRequest('/me', accessToken, refreshToken);
  }

  /**
   * Get every one of the user's playlists (fully paginated via next_href).
   * `/me/playlists` returns oldest-created playlists first, so a single
   * page silently drops newer playlists once a user has more than `limit`
   * of them — which is why there is no single-page variant here. The one
   * that existed sent `offset`, which this endpoint's own spec marks
   * deprecated in favour of `linked_partitioning`; callers that want a
   * page slice the cached full list instead (see lib/playlist-pages.js).
   */
  async getAllPlaylists(accessToken, refreshToken, limit = 200) {
    // show_tracks defaults to true: without this, every page embeds every track
    // of every playlist, up to 200 x 500 full track objects. Nothing reads them
    // from the list; callers that need tracks fetch a playlist by id.
    return this.paginate('/me/playlists', accessToken, refreshToken, limit, {
      extraParams: { show_tracks: 'false' },
    });
  }

  /**
   * Get a playlist with tracks included.
   *
   * SoundCloud's `access` parameter defaults to `playable,preview`, so by
   * default blocked tracks are left out of `tracks` while `track_count` still
   * counts them. `allAccess` asks for all three levels; anything that will
   * write the list back must use it (see readPlaylistForRewrite).
   */
  async getPlaylistWithTracks(accessToken, refreshToken, playlistId, { allAccess = false, secretToken } = {}) {
    const access = allAccess ? '&access=playable,preview,blocked' : '';
    // A private playlist shared by link is readable only with its secret token.
    const secret = secretToken ? `&secret_token=${encodeURIComponent(secretToken)}` : '';
    return this.scRequest(`/playlists/${playlistId}?show_tracks=true${access}${secret}`, accessToken, refreshToken);
  }

  /**
   * Get user's liked tracks with pagination
   */
  async getLikes(accessToken, refreshToken, limit = 50, offset = 0) {
    const params = new URLSearchParams({
      limit: limit.toString(),
      offset: offset.toString(),
      linked_partitioning: '1'
    });

    // Prefer newer endpoint; fallback to older favorites
    try {
      return await this.scRequest(`/me/likes/tracks?${params.toString()}`, accessToken, refreshToken);
    } catch (e) {
      return this.scRequest(`/me/favorites?${params.toString()}`, accessToken, refreshToken);
    }
  }

  /**
   * Get all items from a paginated endpoint.
   *
   * `limit` is the page size. Pass `options` to bound the crawl:
   *   maxItems      stop once this many items are collected (result is sliced)
   *   maxPages      stop after this many pages (default SC_MAX_CRAWL_PAGES)
   *   deadlineAt    epoch ms; stop and return what's collected once reached
   *                 (defaults to now + SC_MAX_CRAWL_MS)
   *   max429Retries bounded Retry-After retries per page (resets each page)
   *   max401Retries bounded token refreshes for the whole crawl
   *   extraParams   query params sent on every page of the crawl
   *
   * The defaults matter. The per-fetch AbortController deadline resets on every
   * page, so an unbounded crawl of a large library had a worst case measured in
   * minutes while holding one HTTP response open. Bounding pages and total wall
   * time makes a slow SoundCloud degrade into a partial result instead.
   */
  async paginate(endpoint, accessToken, refreshToken, limit = 50, options = {}) {
    const {
      maxItems = Infinity,
      maxPages = SC_MAX_CRAWL_PAGES,
      deadlineAt = Date.now() + SC_MAX_CRAWL_MS,
      max429Retries = 3,
      max401Retries = 2,
      extraParams = {},
    } = options;
    const allItems = [];
    let pagesFetched = 0;
    let retries401 = 0;
    // Prefer cursor-based pagination via next_href to avoid deprecated offset limits
    let nextUrl = `${this.baseUrl}${endpoint}?${new URLSearchParams({
      limit: limit.toString(),
      linked_partitioning: '1',
      ...extraParams
    }).toString()}`;

    let currentAccessToken = accessToken;
    let retries429 = 0;
    // Set when a 429 ends the crawl early (its Retry-After would outlast the
    // deadline). The loop exits with time still on the clock, so the deadline
    // test below would not see it, and a partial list would pass as whole.
    let stoppedOn429 = false;

    while (
      nextUrl
      && allItems.length < maxItems
      && pagesFetched < maxPages
      && (deadlineAt === null || Date.now() < deadlineAt)
    ) {
      const res = await fetchWithGatewayRetry(nextUrl, {
        headers: {
          'Authorization': `OAuth ${currentAccessToken}`,
          'Accept': 'application/json'
        }
      }, { deadlineAt });

      if (res.status === 401) {
        // Bounded: this `continue` retries the same URL without consuming a
        // page, so an endpoint that keeps 401-ing after a successful refresh
        // would otherwise spin forever, burning a token exchange each pass.
        if (retries401 >= max401Retries) {
          throw new Error('API request failed: 401');
        }
        retries401++;
        const refreshed = await this.refreshTokensAndPersist(refreshToken);
        currentAccessToken = refreshed.access_token;
        refreshToken = refreshed.refresh_token || refreshToken;
        continue; // retry loop with same nextUrl
      }

      if (res.status === 429) {
        if (retries429 >= max429Retries) {
          throw Object.assign(new Error(`API request failed: 429`), { status: 429 });
        }
        const retryAfter = res.headers.get('Retry-After');
        const delay = retryAfter ? parseInt(retryAfter) * 1000 : 1000;
        // Sleeping past the deadline is worse than a partial crawl
        if (deadlineAt !== null && Date.now() + delay >= deadlineAt) {
          stoppedOn429 = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, delay));
        retries429++;
        continue; // retry loop with same nextUrl
      }

      if (!res.ok) {
        // Don't include response body in error message
        throw Object.assign(new Error(`API request failed: ${res.status}`), {
          status: res.status,
          endpoint,
          method: 'GET',
        });
      }

      retries429 = 0;
      retries401 = 0;
      pagesFetched++;
      const data = (await parseScJson(res, { context: endpoint })) || {};
      if (Array.isArray(data.collection)) {
        allItems.push(...data.collection);
      }
      nextUrl = data.next_href ? withQueryParams(data.next_href, extraParams) : null;
    }

    const items = maxItems === Infinity ? allItems : allItems.slice(0, maxItems);

    // A crawl that stopped early because it ran out of page budget or wall
    // clock has NOT returned the user's whole library. Callers that render a
    // list must be able to say so rather than silently showing a subset, so
    // the flag rides along on the array: existing callers keep treating this
    // as a plain array (JSON.stringify ignores the extra property), and
    // callers that care can read `.truncated`.
    const hitPageCap = pagesFetched >= maxPages && Boolean(nextUrl);
    const hitDeadline = deadlineAt !== null && Date.now() >= deadlineAt && Boolean(nextUrl);
    const hitRateLimit = stoppedOn429 && Boolean(nextUrl);
    if (hitPageCap || hitDeadline || hitRateLimit) {
      const reason = hitPageCap ? 'page-cap' : (hitRateLimit ? 'rate-limited' : 'deadline');
      Object.defineProperty(items, 'truncated', {
        value: true, enumerable: false, configurable: true,
      });
      Object.defineProperty(items, 'truncatedReason', {
        value: reason, enumerable: false, configurable: true,
      });
      logger.warn('SoundCloud crawl truncated', {
        endpoint, pagesFetched, collected: items.length, reason,
      });
    }
    return items;
  }

  /**
   * Create a new playlist
   */
  async createPlaylist(accessToken, refreshToken, title, description, trackIds = [], { sharing = 'public' } = {}) {
    const payload = {
      playlist: {
        title,
        description: description || '',
        sharing,
        ...(trackIds.length > 0 ? { tracks: trackIds.map(id => ({ urn: `soundcloud:tracks:${id}` })) } : {})
      }
    };

    return this.scRequest('/playlists', accessToken, refreshToken, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
  }

  /**
   * Add tracks to a playlist
   */
  async addTracksToPlaylist(accessToken, refreshToken, playlistId, trackIds) {
    const payload = {
      playlist: {
        tracks: trackIds.map(id => ({ urn: `soundcloud:tracks:${id}` }))
      }
    };

    return this.scRequest(`/playlists/${playlistId}`, accessToken, refreshToken, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
  }

  /**
   * Resolve a SoundCloud URL to get track/playlist information
   */
  async resolveUrl(accessToken, refreshToken, url) {
    const params = new URLSearchParams({
      url,
      client_id: this.clientId
    });

    return this.scRequest(`/resolve?${params.toString()}`, accessToken, refreshToken);
  }

  /**
   * Resolve URL with explicit 302 handling.
   *
   * A secret link — including an `on.soundcloud.com` short link, whose token
   * is not in the URL the user pasted — resolves to an API Location carrying
   * `?secret_token=s-…`. That token is what later reads the playlist, so it
   * rides back on the result as a NON-enumerable `secretToken`: callers that
   * want it read it, and it can never be serialized into a response, a cache
   * entry or a log line by accident. Nothing here logs the Location.
   */
  async resolveAny(accessToken, refreshToken, targetUrl) {
    const doFetch = async (token) => {
      const res = await fetchWithTimeout(`https://api.soundcloud.com/resolve?url=${encodeURIComponent(targetUrl)}`, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'Authorization': `OAuth ${token}`,
          'Accept': 'application/json'
        }
      });
      if (res.status === 302) {
        const location = res.headers.get('location');
        if (!location) throw new Error('Resolve redirect missing location');
        const res2 = await fetchWithTimeout(location, {
          headers: {
            'Authorization': `OAuth ${token}`,
            'Accept': 'application/json'
          }
        });
        if (!res2.ok) {
          // Don't include response body in error message
          throw new Error(`Resolve follow error: ${res2.status}`);
        }
        return withSecretToken(await parseScJson(res2, { context: 'resolve' }), location);
      }
      if (!res.ok) {
        // Don't include response body in error message
        throw new Error(`Resolve error: ${res.status}`);
      }
      return withSecretToken(await parseScJson(res, { context: 'resolve' }));
    };

    try {
      return await doFetch(accessToken);
    } catch (err) {
      if (!String(err?.message || '').includes('401')) throw err;
      const refreshed = await this.refreshTokensAndPersist(refreshToken);
      return doFetch(refreshed.access_token);
    }
  }

  /**
   * Resolve URL using public client_id (no OAuth). Works for public resources.
   */
  async resolvePublic(targetUrl) {
    const base = `https://api.soundcloud.com/resolve?url=${encodeURIComponent(targetUrl)}&client_id=${encodeURIComponent(this.clientId)}`;
    const res = await fetchWithTimeout(base, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'Accept': 'application/json' }
    });
    if (res.status === 302) {
      const location = res.headers.get('location');
      if (!location) throw new Error('Resolve redirect missing location');
      const res2 = await fetchWithTimeout(location, { headers: { 'Accept': 'application/json' } });
      if (!res2.ok) {
        // Don't include response body in error message
        throw new Error(`Resolve follow error: ${res2.status}`);
      }
      return withSecretToken(await parseScJson(res2, { context: 'resolve (public)' }), location);
    }
    if (!res.ok) {
      // Don't include response body in error message
      throw new Error(`Resolve error: ${res.status}`);
    }
    return withSecretToken(await parseScJson(res, { context: 'resolve (public)' }));
  }

  buildPagedEndpoint(endpoint, { limit = 50, next, extraParams = {} } = {}) {
    if (next) {
      // Only ever continues this same endpoint (see lib/sc-cursor.js).
      return cursorEndpoint(next, endpoint);
    }

    const params = new URLSearchParams({
      limit: String(limit),
      linked_partitioning: '1',
      ...extraParams,
    });
    return `${endpoint}?${params.toString()}`;
  }

  /**
   * Get a page of another user's public liked tracks.
   */
  async getUserLikedTracksPage(accessToken, refreshToken, userId, options = {}) {
    const endpoint = this.buildPagedEndpoint(`/users/${userId}/likes/tracks`, options);
    return this.scRequest(endpoint, accessToken, refreshToken);
  }

  /**
   * Get all public liked tracks visible for another user.
   */
  async getUserLikedTracks(accessToken, refreshToken, userId, limit = 200) {
    return this.paginate(`/users/${userId}/likes/tracks`, accessToken, refreshToken, limit);
  }

  /**
   * Get a page of another user's public playlists without embedded tracks.
   */
  async getUserPlaylistsPage(accessToken, refreshToken, userId, options = {}) {
    const endpoint = this.buildPagedEndpoint(`/users/${userId}/playlists`, {
      ...options,
      extraParams: { show_tracks: 'false', ...(options.extraParams || {}) },
    });
    return this.scRequest(endpoint, accessToken, refreshToken);
  }

  /**
   * Get a page of playlists liked by another user when visible via the API.
   */
  async getUserLikedPlaylistsPage(accessToken, refreshToken, userId, options = {}) {
    const endpoint = this.buildPagedEndpoint(`/users/${userId}/likes/playlists`, {
      ...options,
      extraParams: { show_tracks: 'false', ...(options.extraParams || {}) },
    });
    return this.scRequest(endpoint, accessToken, refreshToken);
  }

  /**
   * Get the user's activity/stream feed
   */
  async getActivities(accessToken, refreshToken, limit = 50) {
    // `limit` is how many activities the caller wants, not just the page
    // size. The feed has no end, so without maxItems this crawled until the
    // 200-page or 120 s ceiling: every load took ~2 minutes in production.
    return this.paginate('/me/activities', accessToken, refreshToken, limit, { maxItems: limit });
  }

  /**
   * Unlike a track by its ID.
   * Tokens come first here, but the inverse (likeTrack) takes the ID first.
   */
  async unlikeTrack(accessToken, refreshToken, trackId) {
    return this.scRequest(`/likes/tracks/${trackId}`, accessToken, refreshToken, { method: 'DELETE' });
  }

  /**
   * Get the user's followings list
   */
  async getFollowings(accessToken, refreshToken, limit = 200) {
    return this.paginate('/me/followings', accessToken, refreshToken, limit);
  }

  /**
   * Get the user's followers list
   */
  async getFollowers(accessToken, refreshToken, limit = 200) {
    return this.paginate('/me/followers', accessToken, refreshToken, limit);
  }

  /**
   * Unfollow a user by their ID.
   * Tokens come first here, but the inverse (followUser) takes the ID first.
   */
  async unfollowUser(accessToken, refreshToken, userId) {
    return this.scRequest(`/me/followings/${userId}`, accessToken, refreshToken, { method: 'DELETE' });
  }

  /**
   * Get the user's reposts using SoundCloud's V2 API
   * (same endpoint SC's web app uses for the profile "Reposts" tab).
   * Falls back to the V1 activity feed if the V2 endpoint fails.
   */
  async getReposts(accessToken, refreshToken) {
    try {
      const [trackReposts, playlistReposts] = await Promise.all([
        this.paginate('/me/reposts/tracks', accessToken, refreshToken, 200),
        this.paginate('/me/reposts/playlists', accessToken, refreshToken, 200),
      ]);

      const normalize = (items, resourceType) => {
        return items.map(item => {
          // Some endpoints return { track: {...} }, others return the resource directly
          const resource = item.track || item.playlist || item;
          const id = resource.id ? Number(resource.id) : null;
          if (!id) return null;

          return {
            id,
            urn: resource.urn || `soundcloud:${resourceType}s:${id}`,
            resourceType,
            title: resource.title || 'Unknown',
            user: { username: resource.user?.username || 'Unknown' },
            artwork_url: resource.artwork_url || resource.user?.avatar_url || null,
            permalink_url: resource.permalink_url || null,
            created_at: item.created_at || resource.created_at || null,
          };
        }).filter(Boolean);
      };

      const results = [
        ...normalize(trackReposts, 'track'),
        ...normalize(playlistReposts, 'playlist')
      ];

      // Sort by created_at descending if available
      results.sort((a, b) => {
        if (!a.created_at) return 1;
        if (!b.created_at) return -1;
        return new Date(b.created_at) - new Date(a.created_at);
      });

      logger.info(`[getReposts] returning ${results.length} reposts`);
      return results;
    } catch (e) {
      logger.error('[getReposts] error fetching reposts:', e.message);
      return [];
    }
  }

  /**
   * Get the user's recently played tracks
   */
  async getRecentlyPlayed(accessToken, refreshToken) {
    const data = await this.scRequest('/me/recently-played/tracks', accessToken, refreshToken);
    return data?.collection || [];
  }

  /**
   * Get related artists for a user
   */
  async getRelatedArtists(userUrn, accessToken, refreshToken, limit = 10) {
    const data = await this.scRequest(`/users/${userUrn}/related?limit=${limit}&linked_partitioning=1`, accessToken, refreshToken);
    return data?.collection || [];
  }

  /**
   * Remove a repost. resourceType must be 'track' or 'playlist'.
   */
  async deleteRepost(accessToken, refreshToken, id, resourceType) {
    const path = resourceType === 'playlist'
      ? `/reposts/playlists/${id}`
      : `/reposts/tracks/${id}`;
    return this.scRequest(path, accessToken, refreshToken, { method: 'DELETE' });
  }

  /**
   * Delete a playlist by its ID
   */
  async deletePlaylist(accessToken, refreshToken, playlistId) {
    return this.scRequest(`/playlists/${playlistId}`, accessToken, refreshToken, { method: 'DELETE' });
  }

  /**
   * Search tracks by genre, tags, and other filters
   */
  async searchTracks(accessToken, refreshToken, params = {}) {
    const queryParams = new URLSearchParams();

    if (params.genres) queryParams.set('genres', params.genres);
    if (params.tags) queryParams.set('tags', params.tags);
    if (params.q) queryParams.set('q', params.q);
    if (params.bpm_from) queryParams.set('bpm[from]', String(params.bpm_from));
    if (params.bpm_to) queryParams.set('bpm[to]', String(params.bpm_to));
    if (params.duration_from) queryParams.set('duration[from]', String(params.duration_from));
    if (params.duration_to) queryParams.set('duration[to]', String(params.duration_to));
    if (params.limit) queryParams.set('limit', String(params.limit));
    if (params.offset) queryParams.set('offset', String(params.offset));

    queryParams.set('linked_partitioning', '1');

    return this.scRequest(`/tracks?${queryParams.toString()}`, accessToken, refreshToken);
  }

  /**
   * Fetch full track objects by ID in bulk (GET /tracks?ids=...).
   * Pass at most ~50 IDs per call; returns only the tracks SoundCloud still
   * knows about — missing IDs are simply absent from the result.
   */
  async getTracksByIds(accessToken, refreshToken, trackIds) {
    const ids = (trackIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0);
    if (ids.length === 0) return [];
    const queryParams = new URLSearchParams({
      ids: ids.join(','),
      limit: String(ids.length),
      linked_partitioning: '1',
    });
    const data = await this.scRequest(`/tracks?${queryParams.toString()}`, accessToken, refreshToken);
    if (Array.isArray(data?.collection)) return data.collection;
    return Array.isArray(data) ? data : [];
  }

  /**
   * Get any user's profile
   */
  async getUserProfile(userId, accessToken, refreshToken) {
    return this.scRequest(`/users/${userId}`, accessToken, refreshToken);
  }

  /**
   * Get any user's followers (paginated; see paginate() for crawl options)
   */
  async getUserFollowers(userId, accessToken, refreshToken, limit = 200, options = {}) {
    return this.paginate(`/users/${userId}/followers`, accessToken, refreshToken, limit, options);
  }

  /**
   * Get any user's followings (paginated; see paginate() for crawl options)
   */
  async getUserFollowings(userId, accessToken, refreshToken, limit = 200, options = {}) {
    return this.paginate(`/users/${userId}/followings`, accessToken, refreshToken, limit, options);
  }

  /**
   * Get any user's tracks
   */
  async getUserTracks(userId, accessToken, refreshToken, limit = 10) {
    const data = await this.scRequest(
      `/users/${userId}/tracks?limit=${limit}&linked_partitioning=1`,
      accessToken,
      refreshToken
    );
    return data?.collection || [];
  }

  /**
   * Follow a user
   */
  async followUser(userId, accessToken, refreshToken, { shouldAbort } = {}) {
    return this.scRequest(`/me/followings/${userId}`, accessToken, refreshToken, { method: 'PUT', shouldAbort });
  }

  /**
   * Like a track
   */
  async likeTrack(trackId, accessToken, refreshToken, { shouldAbort } = {}) {
    return this.scRequest(`/likes/tracks/${trackId}`, accessToken, refreshToken, { method: 'POST', shouldAbort });
  }

  /**
   * Get the final download link for a track
   * Handles the redirect manually to ensure we get the final URL
   */
  async getDownloadLink(accessToken, refreshToken, downloadUrl, triedRefresh = false) {
    // Only allow SoundCloud API download URLs to prevent SSRF / token leakage.
    // One definition (download-utils.js) — this used to be a second copy of
    // the numeric-only regex, and both had to be found when SoundCloud moved
    // download_url to the URN form.
    if (!isAllowedDownloadUrl(downloadUrl)) {
      throw new Error('Invalid download URL');
    }

    const fetchUrl = downloadUrl.replace('https://api.soundcloud.com', this.baseUrl);
    const res = await fetchWithTimeout(fetchUrl, {
      method: 'GET',
      headers: {
        'Authorization': `OAuth ${accessToken}`,
        'Accept': 'application/json, */*'
      },
      redirect: 'manual' 
    });

    if (res.status === 302 || res.status === 301) {
      return { redirect: res.headers.get('location') };
    }
    
    if (res.status === 200) {
        // Sometimes it returns the file directly? Or a JSON with the link?
        // Usually it's a redirect. If it's 200, it might be the binary data, 
        // which we can't easily proxy without streaming.
        // But for "download" we usually want to redirect the user.
        // Let's check headers.
        const type = res.headers.get('content-type');
        if (type && type.includes('application/json')) {
            const json = (await parseScJson(res, { context: 'download' })) || {};
            return { redirect: json.redirectUri || json.url || json.link }; // Handle various JSON responses
        }
        // If it's a file, we might be in trouble if we expected a link.
        // But the 401 error usually implies we failed the manifest check.
        // Let's assume correct auth gets us a redirect.
    }

    if (res.status === 401 && !triedRefresh) {
        // Try refreshing
        const refreshed = await this.refreshTokensAndPersist(refreshToken);
        return this.getDownloadLink(refreshed.access_token, refreshed.refresh_token || refreshToken, downloadUrl, true);
    }
    
    // Carry the upstream status so the route can tell "the artist turned
    // downloads off" (403/404) and "slow down" (429) apart from a fault.
    const err = new Error(`Download request failed: ${res.status}`);
    err.status = res.status;
    throw err;
  }

  /**
   * A playable link for one track, for the Sort Likes preview player.
   *
   * Reads `/tracks/{id}/streams` through scRequest (401 refresh, 429 backoff),
   * picks the best format the browser can play — progressive mp3, then HLS
   * mp3, then HLS aac, then the 30-second preview — and, when SoundCloud hands
   * back an api.soundcloud.com link rather than a CDN one, follows that one
   * authenticated redirect to the CDN. The token is only ever sent to
   * api.soundcloud.com (isAllowedStreamUrl), and only a CDN host on the
   * download redirect allowlist is returned. The response shape is from
   * SoundCloud's spec and has not been seen live yet, so every step fails
   * closed with a `code` the route maps.
   *
   * @returns {Promise<{ url: string, format: 'mp3'|'hls', preview: boolean }>}
   */
  async getStreamLink(accessToken, refreshToken, trackId) {
    const streams = await this.scRequest(`/tracks/${trackId}/streams`, accessToken, refreshToken);
    const pick = pickStream(streams);
    if (!pick) {
      const err = new Error('No playable stream for this track');
      err.code = 'NO_STREAM';
      throw err;
    }
    if (isAllowedDownloadRedirectTarget(pick.url)) return pick;
    if (!isAllowedStreamUrl(pick.url)) {
      const err = new Error('Unexpected stream host');
      err.code = 'STREAM_HOST';
      throw err;
    }
    const location = await this._resolveStreamRedirect(accessToken, refreshToken, pick.url);
    if (!isAllowedDownloadRedirectTarget(location)) {
      const err = new Error('Unexpected stream redirect');
      err.code = 'STREAM_HOST';
      throw err;
    }
    return { ...pick, url: location };
  }

  async _resolveStreamRedirect(accessToken, refreshToken, streamUrl, triedRefresh = false) {
    const fetchUrl = streamUrl.trim().replace('https://api.soundcloud.com', this.baseUrl);
    const res = await fetchWithTimeout(fetchUrl, {
      method: 'GET',
      headers: { Authorization: `OAuth ${accessToken}`, Accept: 'application/json, */*' },
      redirect: 'manual',
    });
    if (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307) {
      return res.headers.get('location');
    }
    if (res.status === 200 && (res.headers.get('content-type') || '').includes('application/json')) {
      const json = (await parseScJson(res, { context: 'stream' })) || {};
      return json.url || json.location || json.redirectUri || null;
    }
    if (res.status === 401 && !triedRefresh) {
      const refreshed = await this.refreshTokensAndPersist(refreshToken);
      return this._resolveStreamRedirect(refreshed.access_token, refreshed.refresh_token || refreshToken, streamUrl, true);
    }
    const err = new Error(`Stream request failed: ${res.status}`);
    err.status = res.status;
    throw err;
  }
}

/**
 * The format order for the preview player. Progressive mp3 plays in every
 * browser's <audio>; HLS needs Safari or hls.js. The preview link is last
 * because it is 30 seconds — used only when it is all SoundCloud offers.
 */
const STREAM_PREFERENCE = [
  ['http_mp3_128_url', 'mp3', false],
  ['hls_mp3_128_url', 'hls', false],
  ['hls_aac_160_url', 'hls', false],
  ['preview_mp3_128_url', 'mp3', true],
];

export function pickStream(streams) {
  if (!streams || typeof streams !== 'object') return null;
  for (const [key, format, preview] of STREAM_PREFERENCE) {
    const url = streams[key];
    if (typeof url === 'string' && url.startsWith('https://')) return { url, format, preview };
  }
  return null;
}

export const soundcloudClient = new SoundCloudClient();