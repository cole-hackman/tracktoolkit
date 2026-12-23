/**
 * A bounded, numbers-only summary of the SoundCloud calls one request made.
 *
 * Why it exists: SoundCloud's limits are per application (about 100 requests
 * a minute, 500 like-related requests per 24 hours), and until this file the
 * app recorded none of what SoundCloud says about them. The summary is what
 * the job-platform baseline reads (docs/plans/job-platform/): status counts,
 * retries, `Retry-After`, the `X-RateLimit-*` headers and latency, per
 * endpoint class and method.
 *
 * What it must never hold: a URL, an id, a response body or a token. Every
 * value stored is a count, a duration or a number SoundCloud sent in a
 * rate-limit header. The class is derived from the URL's path and the URL is
 * then dropped.
 *
 * Nothing here may throw into a SoundCloud call: the callers in
 * token-context.js wrap it, and the functions tolerate any input.
 *
 * The shape is contract C10 (docs/plans/job-platform/contracts/cutover.md).
 * Change `SC_SUMMARY_VERSION` with it.
 */

export const SC_SUMMARY_VERSION = 1;

/**
 * Upper edges, in milliseconds, of the latency buckets. A call lands in the
 * first bucket whose edge is >= its duration; the last bucket is everything
 * slower (the client's own timeout is 30 s). Fixed, so rows written months
 * apart can be added together.
 */
export const SC_LATENCY_EDGES_MS = Object.freeze([50, 100, 200, 400, 800, 1600, 3200, 6400, 12800, 30000]);

const KNOWN_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD']);

// A summary is per request, so the number of class:method keys is small in
// practice. The cap makes it small by construction.
const MAX_KEYS = 24;

// Plausibility bounds for header values. SoundCloud's issue tracker shows
// headers missing or set to -1 at times; a value outside these is counted as
// `bad` and otherwise ignored.
const MAX_LIMIT = 10_000_000;
const MAX_RETRY_AFTER_S = 7 * 24 * 60 * 60;

/**
 * Which rate-limit family a URL belongs to. Order matters: a like on a
 * playlist is a like-related request.
 */
export function endpointClass(url) {
  let host = '';
  let path = '';
  try {
    const parsed = new URL(String(url));
    host = parsed.hostname;
    path = parsed.pathname.toLowerCase();
  } catch {
    return 'other';
  }
  if (host === 'secure.soundcloud.com' || path.startsWith('/oauth') || path === '/sign-out') return 'auth';
  const segments = path.split('/').filter(Boolean);
  const has = (name) => segments.includes(name);
  if (has('likes') || has('favorites')) return 'likes';
  if (has('reposts')) return 'reposts';
  if (has('followings') || has('followers')) return 'followings';
  if (has('playlists')) return 'playlists';
  if (has('tracks')) return 'tracks';
  return 'other';
}

function latencyBucket(durationMs) {
  for (let i = 0; i < SC_LATENCY_EDGES_MS.length; i += 1) {
    if (durationMs <= SC_LATENCY_EDGES_MS[i]) return i;
  }
  return SC_LATENCY_EDGES_MS.length;
}

/** A header value as a whole number, or null when absent or not one. */
function wholeNumber(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!/^-?\d{1,15}$/.test(text)) return null;
  return Number(text);
}

function readHeader(headers, name) {
  try {
    const value = headers?.get?.(name);
    return value === undefined ? null : value;
  } catch {
    return null;
  }
}

/** `Retry-After` in seconds: a whole number of seconds or an HTTP date. */
function retryAfterSeconds(raw, now) {
  if (raw === null) return null;
  const asNumber = wholeNumber(raw);
  if (asNumber !== null) return asNumber >= 0 && asNumber <= MAX_RETRY_AFTER_S ? asNumber : NaN;
  const at = Date.parse(String(raw));
  if (Number.isNaN(at)) return NaN;
  const seconds = Math.ceil((at - now) / 1000);
  return seconds >= 0 && seconds <= MAX_RETRY_AFTER_S ? seconds : NaN;
}

function entryFor(bag, key) {
  if (!bag.by[key]) {
    if (Object.keys(bag.by).length >= MAX_KEYS) return null;
    bag.by[key] = {
      n: 0,
      st: {},
      lat: new Array(SC_LATENCY_EDGES_MS.length + 1).fill(0),
    };
  }
  return bag.by[key];
}

function emptyBag() {
  return { calls: 0, r429: 0, gateway: 0, by: {} };
}

/**
 * Record one HTTP exchange with SoundCloud into `metrics` (the per-request
 * bag from token-context.js).
 *
 * @param {object} metrics
 * @param {object} obs
 * @param {string} obs.url
 * @param {string} [obs.method]
 * @param {number} obs.status      HTTP status; 0 when no response arrived
 * @param {number} obs.durationMs
 * @param {{get(name: string): string|null}} [obs.headers]
 * @param {boolean} [obs.timedOut] the client's own deadline fired
 * @param {number} [obs.now]       epoch ms, for tests
 */
export function recordScResponse(metrics, obs) {
  if (!metrics || !obs) return;
  if (!metrics.sc) metrics.sc = emptyBag();
  const bag = metrics.sc;
  bag.calls += 1;

  const rawMethod = String(obs.method || 'GET').toUpperCase();
  const method = KNOWN_METHODS.has(rawMethod) ? rawMethod : 'OTHER';
  const entry = entryFor(bag, `${endpointClass(obs.url)}:${method}`);
  if (!entry) return;

  entry.n += 1;
  const status = Number.isInteger(obs.status) && obs.status >= 100 && obs.status <= 599 ? obs.status : 0;
  entry.st[status] = (entry.st[status] || 0) + 1;
  if (obs.timedOut) entry.to = (entry.to || 0) + 1;
  const durationMs = Number.isFinite(obs.durationMs) && obs.durationMs >= 0 ? obs.durationMs : 0;
  entry.lat[latencyBucket(durationMs)] += 1;

  const headers = obs.headers;
  if (!headers) return;

  const retryAfter = retryAfterSeconds(readHeader(headers, 'retry-after'), obs.now ?? Date.now());
  if (retryAfter !== null) {
    if (!entry.ra) entry.ra = { n: 0, bad: 0 };
    if (Number.isNaN(retryAfter)) {
      entry.ra.bad += 1;
    } else {
      entry.ra.n += 1;
      entry.ra.min = entry.ra.min === undefined ? retryAfter : Math.min(entry.ra.min, retryAfter);
      entry.ra.max = entry.ra.max === undefined ? retryAfter : Math.max(entry.ra.max, retryAfter);
    }
  }

  const rawLimit = readHeader(headers, 'x-ratelimit-limit');
  const rawRemaining = readHeader(headers, 'x-ratelimit-remaining');
  const rawReset = readHeader(headers, 'x-ratelimit-reset');
  if (rawLimit === null && rawRemaining === null && rawReset === null) return;

  if (!entry.rl) entry.rl = { seen: 0, bad: 0 };
  const rl = entry.rl;
  rl.seen += 1;
  const limit = wholeNumber(rawLimit);
  const remaining = wholeNumber(rawRemaining);
  const reset = wholeNumber(rawReset);
  // -1, 0 and anything unparseable are what "do not trust this" looks like.
  const limitOk = limit !== null && limit >= 1 && limit <= MAX_LIMIT;
  const remainingOk = remaining !== null && remaining >= 0 && remaining <= MAX_LIMIT
    && (!limitOk || remaining <= limit);
  if (!limitOk || !remainingOk) {
    rl.bad += 1;
    return;
  }
  if (rl.limitMax === undefined || limit > rl.limitMax) rl.limitMax = limit;
  // Keep the observation with the least allowance left: its limit and reset
  // say which window was closest to empty and when it reopens.
  if (rl.remaining === undefined || remaining < rl.remaining) {
    rl.remaining = remaining;
    rl.limit = limit;
    if (reset !== null && reset >= 1) rl.reset = reset;
    else delete rl.reset;
  }
}

/** Count a re-send the client made on its own: after a 429, or a gateway error on a GET. */
export function recordScRetry(metrics, kind) {
  if (!metrics) return;
  if (!metrics.sc) metrics.sc = emptyBag();
  if (kind === '429') metrics.sc.r429 += 1;
  else if (kind === 'gateway') metrics.sc.gateway += 1;
}

/**
 * Take the summary recorded so far and start a new one, so two operation-log
 * rows written by one context never count the same call twice. Returns null
 * when no call was recorded.
 */
export function takeScSummary(metrics) {
  const bag = metrics?.sc;
  if (!bag || bag.calls === 0) return null;
  metrics.sc = emptyBag();
  return {
    v: SC_SUMMARY_VERSION,
    calls: bag.calls,
    retries: { r429: bag.r429, gateway: bag.gateway },
    by: bag.by,
  };
}
