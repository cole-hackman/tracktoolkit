/**
 * One token operation per user at a time.
 *
 * Everything that changes a user's stored token pair, or what this process
 * remembers about it, spans awaits: a refresh (the exchange, the save, its
 * retries, the bookkeeping afterwards), a resume of a held pair, the login
 * callback's upsert, a disconnect's delete, an account deletion. Two of those
 * running side by side for one user is how an older pair got written, held or
 * served over a newer one, and how a save could land over a login that had
 * just completed. So each of them runs here, and the next one for that user
 * starts only when the one before has settled.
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
import { performance } from 'node:perf_hooks';

/** userId → `{ shareKey, promise }` for the operation that is running. */
const lanes = new Map();

/** Set while code is running as a lane operation, so a nested call runs inline. */
const inside = new AsyncLocalStorage();

/**
 * How long a login, a disconnect or an account deletion waits for a running
 * token operation before going ahead without the lane. Bounded so that a
 * refresh stuck on a dead connection cannot keep a user from logging back in
 * or leaving. A refresh itself waits without a bound, as callers sharing an
 * exchange always have.
 */
export const TOKEN_LANE_MAX_WAIT_MS = Number(process.env.TOKEN_LANE_MAX_WAIT_MS) || 15_000;

/** Resolves when `promise` settles or `ms` have passed, whichever is first. */
function settledWithin(promise, ms) {
  const settled = promise.then(() => {}, () => {});
  if (ms === Infinity) return settled;
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  return Promise.race([settled, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Run `work` as the user's only token operation.
 *
 * - `shareKey`: a caller whose key equals the running operation's shares its
 *   promise instead of waiting and running again (two concurrent 401s for one
 *   captured pair are one exchange). Any other caller waits its turn.
 * - `maxWaitMs`: give up waiting after this long and run `work` anyway,
 *   outside the lane. Monotonic clock, so a test that moves `Date.now` does
 *   not move it.
 * - Called from inside the same user's operation, `work` runs inline: a
 *   revocation found during a refresh tears the connection down as part of
 *   that refresh, and must not wait for itself.
 *
 * @template T
 * @param {string|null|undefined} userId
 * @param {() => Promise<T>} work
 * @param {{ shareKey?: unknown, maxWaitMs?: number }} [options]
 * @returns {Promise<T>}
 */
export async function runInTokenLane(userId, work, { shareKey = null, maxWaitMs = Infinity } = {}) {
  if (userId == null) return work();
  if (inside.getStore()?.userId === userId) return work();

  const deadline = maxWaitMs === Infinity ? Infinity : performance.now() + maxWaitMs;
  for (;;) {
    const running = lanes.get(userId);
    if (!running) break;
    if (shareKey !== null && running.shareKey === shareKey) return running.promise;
    const left = deadline - performance.now();
    if (left <= 0) return work();
    await settledWithin(running.promise, left);
  }

  // No await between the check above and the registration below.
  const entry = { shareKey, promise: null };
  entry.promise = inside.run({ userId }, async () => work()).finally(() => {
    // Always clear, on success AND failure, so a failed operation does not
    // block every later one for this user.
    if (lanes.get(userId) === entry) lanes.delete(userId);
  });
  lanes.set(userId, entry);
  return entry.promise;
}

/** Forget anything a test left running or waiting. Tests only. */
export function clearTokenLanes() {
  lanes.clear();
}
