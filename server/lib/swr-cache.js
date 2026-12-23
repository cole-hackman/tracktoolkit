/**
 * A small in-process stale-while-revalidate cache for expensive admin reads.
 *
 * The admin catalog aggregates scan the whole `tracks` table (1.2M rows in
 * December 2026) on a 1-vCore burstable Postgres; a few of them take seconds
 * each, and they all hold a connection from a pool of ten while they run. So:
 *
 * - A value younger than `ttlMs` is served as is.
 * - A value older than that but younger than `staleMs` is served at once and
 *   refreshed in the background, so an admin never waits on a repeat view.
 * - Concurrent misses for one key share a single load (no stampede).
 * - A failed load is not cached; a failed background refresh keeps the old
 *   value until it ages past `staleMs`.
 *
 * Per process, which is fine: the app is pinned to one worker
 * (infra/main.bicep), and these figures are admin-only aggregates.
 */
export function createSwrCache({ ttlMs, staleMs = ttlMs, max = 200, now = () => Date.now() } = {}) {
  if (!(ttlMs > 0)) throw new Error('ttlMs must be positive');
  const entries = new Map(); // key -> { value, at }
  const inflight = new Map(); // key -> Promise
  let generation = 0;

  function load(key, loader) {
    const pending = inflight.get(key);
    if (pending) return pending;
    const startedIn = generation;
    const promise = Promise.resolve()
      .then(loader)
      .then((value) => {
        // A clear() during the load means the value may predate a write.
        if (startedIn === generation) {
          entries.delete(key);
          entries.set(key, { value, at: now() });
          while (entries.size > max) entries.delete(entries.keys().next().value);
        }
        return value;
      })
      .finally(() => {
        if (inflight.get(key) === promise) inflight.delete(key);
      });
    inflight.set(key, promise);
    return promise;
  }

  return {
    async get(key, loader) {
      const entry = entries.get(key);
      if (entry) {
        const age = now() - entry.at;
        if (age < ttlMs) return entry.value;
        if (age < staleMs) {
          load(key, loader).catch(() => {});
          return entry.value;
        }
      }
      return load(key, loader);
    },
    clear() {
      generation += 1;
      entries.clear();
      inflight.clear();
    },
    get size() {
      return entries.size;
    },
  };
}
