/**
 * One token operation per user at a time.
 *
 * Everything that changes a user's stored token pair, or what this process
 * remembers about it, spans awaits: a refresh (the exchange, the save, its
 * retries, the bookkeeping afterwards), a resume of a held pair, the login
 * callback's upsert, a disconnect's delete, an account deletion. Two of those
 * running side by side for one user is how an older pair got written, held or
 * served over a newer one, and how a save could land over a login that had
 * just completed. So each of them runs here, in the order they arrived, and
 * the next one for that user starts only when the ones before have settled.
 *
 * Per-process, like the resolve cache and the growth job registry: it orders
 * this process only, which is one of the reasons the app is pinned to one
 * worker (see `_resolveInvalidGrant` in soundcloud-client.js).
 *
 * This module has no imports from the rest of the server on purpose, so the
 * route and library tests that mock `soundcloud-client.js` still get the real
 * lane.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * userId → `{ entries, tail }`: the operations that have not settled yet, in
 * arrival order, and a promise that resolves when all of them have.
 */
const lanes = new Map();

/**
 * `{ userId, ended }` while code is running as a lane operation, so a nested
 * call runs inline. `ended` is set when the operation settles: a continuation
 * that outlives it (a fire-and-forget, a pooled socket's callback) still
 * carries the marker, and must queue like anybody else.
 */
const inside = new AsyncLocalStorage();

const DEFAULT_MAX_WAIT_MS = 15_000;

/**
 * How long a login, a disconnect or an account deletion waits for the token
 * operations ahead of it before going ahead beside them. Bounded so that a
 * refresh stuck on a dead connection cannot keep a user from logging back in
 * or leaving. A refresh itself waits without a bound, as callers sharing an
 * exchange always have. `TOKEN_LANE_MAX_WAIT_MS` overrides it (0: do not
 * wait); read on each call so a test can set it.
 */
export function tokenLaneMaxWaitMs() {
  const raw = process.env.TOKEN_LANE_MAX_WAIT_MS;
  const ms = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_MAX_WAIT_MS;
}

/** Resolves when `promise` does or `ms` have passed, whichever is first. */
function resolvedWithin(promise, ms) {
  if (ms === Infinity) return promise;
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Run `work` as the user's only token operation.
 *
 * - Operations run in arrival order. Each waits for every operation that
 *   arrived before it, so a login that arrived first is not overtaken by a
 *   refresh that arrived later.
 * - `shareKey`: a caller whose key equals that of an operation still queued
 *   or running shares its promise instead of running again (two concurrent
 *   401s for one captured pair are one exchange).
 * - `maxWaitMs`: give up waiting after this long and run `work` anyway,
 *   beside what is still running. It keeps its place: operations that arrive
 *   later wait for it, and for what it gave up on.
 * - Called from inside the same user's operation, while that operation is
 *   still running, `work` runs inline: a revocation found during a refresh
 *   tears the connection down as part of that refresh, and must not wait for
 *   itself.
 *
 * @param {string|null|undefined} userId  no user: `work` just runs
 * @param {() => Promise<T>|T} work
 * @param {{ shareKey?: string|null, maxWaitMs?: number }} [options]
 * @returns {Promise<T>}
 * @template T
 */
export async function runInTokenLane(userId, work, { shareKey = null, maxWaitMs = Infinity } = {}) {
  if (userId == null) return work();
  const marker = inside.getStore();
  if (marker && marker.userId === userId && !marker.ended) return work();

  let lane = lanes.get(userId);
  if (lane && shareKey !== null) {
    const same = lane.entries.find((entry) => entry.shareKey === shareKey);
    if (same) return same.promise;
  }
  if (!lane) {
    lane = { entries: [], tail: Promise.resolve() };
    lanes.set(userId, lane);
  }

  // No await between reading the tail and replacing it.
  const ahead = lane.tail;
  const entry = { shareKey, promise: null };
  entry.promise = (async () => {
    await resolvedWithin(ahead, maxWaitMs);
    const own = { userId, ended: false };
    try {
      return await inside.run(own, async () => work());
    } finally {
      own.ended = true;
    }
  })();
  const settled = entry.promise.then(() => {}, () => {}).then(() => {
    lane.entries.splice(lane.entries.indexOf(entry), 1);
    if (lane.entries.length === 0 && lanes.get(userId) === lane) lanes.delete(userId);
  });
  lane.entries.push(entry);
  lane.tail = Promise.all([ahead, settled]).then(() => {});
  return entry.promise;
}

/** Test seam: forget every lane, so one test's stuck operation cannot block the next. */
export function clearTokenLanes() {
  lanes.clear();
}
