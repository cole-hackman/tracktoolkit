/**
 * One token refresh per user at a time, in arrival order.
 *
 * A refresh spans awaits: the exchange, the save and its retries, the
 * bookkeeping afterwards, or the resume of a pair an earlier save could not
 * store. Two of them running side by side for one user is how a token was
 * presented while another refresh was in the middle of spending it (which
 * SoundCloud answers exactly like a revoked grant), and how an older pair
 * got written, held or served over a newer one. So each runs here, and the
 * next one for that user starts only when the ones before have settled.
 *
 * Only refreshes. A login, a disconnect and an account deletion do not wait
 * here: what they change is settled in the database, by transactions
 * (account-lifecycle.js) and by a save that only ever replaces a token it
 * spent (`_persistRefreshedTokens`). They did wait here for a while, with a
 * bound, and the waiting bought nothing those two do not give while costing
 * every login up to 15 s behind a slow refresh.
 *
 * Per-process, like the resolve cache and the growth job registry: it orders
 * this process only, which is one of the reasons the app is pinned to one
 * worker (see `_resolveInvalidGrant` in soundcloud-client.js).
 *
 * This module has no imports on purpose, so the route and library tests that
 * mock `soundcloud-client.js` still get the real lane.
 */

/**
 * userId → `{ entries, tail }`: the refreshes that have not settled yet, in
 * arrival order, and a promise that resolves when all of them have.
 */
const lanes = new Map();

/**
 * Run `work` as the user's only refresh.
 *
 * - Refreshes run in arrival order, each after every one that arrived before.
 * - `shareKey`: a caller whose key equals that of a refresh still queued or
 *   running shares its promise instead of running again (two concurrent 401s
 *   for one captured pair are one exchange).
 *
 * @param {string|null|undefined} userId  no user: `work` just runs
 * @param {() => Promise<T>|T} work
 * @param {{ shareKey?: string|null }} [options]
 * @returns {Promise<T>}
 * @template T
 */
export async function runInTokenLane(userId, work, { shareKey = null } = {}) {
  if (userId == null) return work();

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
  entry.promise = ahead.then(() => work());
  const settled = entry.promise.then(() => {}, () => {}).then(() => {
    lane.entries.splice(lane.entries.indexOf(entry), 1);
    if (lane.entries.length === 0 && lanes.get(userId) === lane) lanes.delete(userId);
  });
  lane.entries.push(entry);
  lane.tail = settled;
  return entry.promise;
}

/** How many users have a refresh queued or running. Zero when idle: nothing is kept per user. */
export function tokenLaneCount() {
  return lanes.size;
}

/** Test seam: forget every lane, so one test's stuck refresh cannot block the next. */
export function clearTokenLanes() {
  lanes.clear();
}
