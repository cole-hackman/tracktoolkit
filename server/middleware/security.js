import { types } from 'node:util';
import helmet from 'helmet';
import logger from '../lib/logger.js';
import { safeError } from '../lib/safe-error.js';
import { AAC_STREAM_HOST } from '../lib/download-utils.js';

/**
 * Content-Security-Policy directives shared by every page.
 *
 * Exported so `tests/security-headers.test.js` can assert the posture
 * directly: the page loads no third-party script, tag manager, font or widget,
 * so the only script and style sources are our own origin plus
 * `'unsafe-inline'`. PostHog (usage analytics, Cole 2026-12-22) is bundled
 * into our own JavaScript and only *sends* to its ingestion hosts, which is
 * why it appears in `connectSrc` and nowhere else.
 *
 * `frameSrc` is `'none'` here and stays that way on every user-facing page
 * except two documents: the admin console and Sort Likes — see
 * `securityHeaders` below.
 */
export const cspDirectives = {
  defaultSrc: ["'self'"],
  styleSrc: ["'self'", "'unsafe-inline'"],
  scriptSrc: ["'self'", "'unsafe-inline'"], // unsafe-inline required for Next.js static export bootstrap scripts
  imgSrc: ["'self'", "https:", "data:"], // Allow images from any HTTPS source
  connectSrc: [
    "'self'",
    "https://api.soundcloud.com",
    "https://secure.soundcloud.com",
    "https://api-v2.soundcloud.com",
    // The two hosts SoundCloud's download endpoint redirects to (the same
    // allowlist as isAllowedDownloadRedirectTarget): the Downloads page
    // fetches the file itself to save it under the track's name.
    "https://*.sndcdn.com",
    "https://*.cloudfront.net",
    // PostHog ingestion (us.i / eu.i). Events only: no script is loaded from
    // it, and session recording is off (frontend-UI/src/lib/analytics.ts).
    "https://*.i.posthog.com",
    "ws://localhost:*",
    "wss:",
  ],
  fontSrc: ["'self'", "data:"], // next/font self-hosts the webfonts into the static export
  objectSrc: ["'none'"],
  mediaSrc: ["'self'"],
  frameSrc: ["'none'"],
};

/** The one origin the admin console may frame: SoundCloud's embed player. */
export const ADMIN_FRAME_SRC = 'https://w.soundcloud.com';

function buildHelmet(directives) {
  return helmet({
    contentSecurityPolicy: { directives },
    crossOriginEmbedderPolicy: false, // Disable for SoundCloud embeds if needed
    crossOriginResourcePolicy: { policy: "cross-origin" }, // Allow SoundCloud resources
  });
}

const defaultHeaders = buildHelmet(cspDirectives);
const adminHeaders = buildHelmet({ ...cspDirectives, frameSrc: [ADMIN_FRAME_SRC] });

/**
 * Sort Likes previews a track two ways, so its document needs two
 * allowances no other user page has:
 *  - A, the embed player: `frame-src https://w.soundcloud.com` (the same
 *    single origin the admin console frames);
 *  - B, our own <audio> player: `media-src` for SoundCloud's two stream CDNs
 *    (the download redirect allowlist), plus `blob:` because HLS through
 *    Media Source Extensions plays from a blob URL. The HLS manifest and
 *    segments are fetched under `connect-src`, which already lists both CDNs.
 *    AAC streams come from a third SoundCloud host, added to both here.
 * The waveform is SoundCloud's JSON from wave.sndcdn.com (CORS `*`), also
 * under the existing `connect-src`. Scripts are untouched: no third-party
 * script is loaded, the widget is driven by postMessage.
 */
export const SORT_LIKES_MEDIA_SRC = ["'self'", 'https://*.sndcdn.com', 'https://*.cloudfront.net', `https://${AAC_STREAM_HOST}`, 'blob:'];
const sortLikesHeaders = buildHelmet({
  ...cspDirectives,
  frameSrc: [ADMIN_FRAME_SRC],
  connectSrc: [...cspDirectives.connectSrc, `https://${AAC_STREAM_HOST}`],
  mediaSrc: SORT_LIKES_MEDIA_SRC,
});

/** Browser features no page uses, off for us and for anything we frame. */
const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=()';

/** True for the Sort Likes document (`/sort-likes`, `/sort-likes/`, …). */
export function isSortLikesPagePath(path) {
  return path === '/sort-likes' || path.startsWith('/sort-likes/');
}

/** True for the admin console document and its sub-paths, never for /api. */
export function isAdminPagePath(path) {
  return path === '/admin' || path.startsWith('/admin/');
}

/**
 * Security headers middleware. Every response gets the base policy; only
 * the admin console document (`/admin`, `/admin/`) gets `frame-src` opened
 * to the SoundCloud player. A CSP governs the document it is served with,
 * so widening it here cannot affect any other page.
 */
export const securityHeaders = (req, res, next) => {
  res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
  if (isAdminPagePath(req.path)) return adminHeaders(req, res, next);
  if (isSortLikesPagePath(req.path)) return sortLikesHeaders(req, res, next);
  return defaultHeaders(req, res, next);
};


/**
 * Middleware that strips secret-shaped fields from every JSON response.
 *
 * `res.json` is handed a copy of the body made by `sanitizeResponseBody`,
 * and Express serialises that copy, once.
 */
export const preventKeyLeakage = (req, res, next) => {
  const originalJson = res.json.bind(res);

  res.json = function(data) {
    if (data && typeof data === 'object') {
      // A `json replacer` would be shown the keys the fast path sets to
      // `undefined`. This app sets none; if one is ever added, its
      // responses take the round trip.
      const replacer = res.app && res.app.get('json replacer');
      return originalJson(replacer ? sanitizeByRoundTrip(data) : sanitizeResponseBody(data));
    }
    return originalJson(data);
  };

  next();
};

/**
 * A field name that holds a credential. Any name containing password, secret
 * or token, and a "key" only when a credential word qualifies it (api_key,
 * apiKey, privateKey, encryption_key...). A bare "key" matched every field
 * that merely contains the word (`key`, `artist_key`, `experimentKey`,
 * `keyword`) and silently deleted them from responses
 * (tests/key-leakage.test.js).
 */
const SECRET_FIELD_RE = /password|secret|token|(?:api|private|secret|encryption|signing|access|client|session)_?key/;

/**
 * Recursively remove potential secrets from objects
 */
function removeSecrets(obj) {
  if (!obj || typeof obj !== 'object') return;

  for (const key in obj) {
    const lowerKey = key.toLowerCase();

    // Check if key contains secret-related terms
    if (SECRET_FIELD_RE.test(lowerKey)) {
      // Don't remove if it's a public identifier like 'client_id' in public context
      if (lowerKey === 'client_id' && typeof obj[key] === 'string') {
        // Keep client_id but ensure it's not a secret
        continue;
      }
      // Remove or mask the value
      delete obj[key];
    } else if (typeof obj[key] === 'object' && obj[key] !== null) {
      removeSecrets(obj[key]);
    }
  }
}

/**
 * The guard as it was first written, and still its definition: serialise,
 * parse, delete every secret-shaped key. It costs three passes and a full
 * copy, which on a 5,000-track response blocked the one worker for about
 * 100 ms. `sanitizeResponseBody` gives the same bytes in one pass and falls
 * back to this for anything it does not recognise;
 * tests/key-leakage-equivalence.test.js holds the two to the same output.
 */
export function sanitizeByRoundTrip(data) {
  const sanitized = JSON.parse(JSON.stringify(data));
  removeSecrets(sanitized);
  return sanitized;
}

const KEY_PLAIN = 0;
const KEY_SECRET = 1;
const KEY_UNSUPPORTED = 2;

// What a key name means, remembered per name: responses repeat a few hundred
// names thousands of times. Only short names without digits are remembered,
// so a body keyed by id cannot fill the table, and the table is capped.
const KEY_KIND_CACHE_MAX = 5000;
const CACHEABLE_KEY_RE = /^[^0-9]{1,40}$/;
const keyKinds = new Map();

function keyKind(key) {
  let kind = keyKinds.get(key);
  if (kind === undefined) {
    if (key === '__proto__') kind = KEY_UNSUPPORTED;
    else kind = SECRET_FIELD_RE.test(key.toLowerCase()) ? KEY_SECRET : KEY_PLAIN;
    if (keyKinds.size < KEY_KIND_CACHE_MAX && CACHEABLE_KEY_RE.test(key)) keyKinds.set(key, kind);
  }
  return kind;
}

/** Returned by `snapshot` for a value only the round trip is trusted with. */
const UNSUPPORTED = Symbol('unsupported');

// Response bodies are a few levels deep. Past this the body is a cycle or
// something unusual, and the round trip decides (it throws on a cycle).
const MAX_DEPTH = 64;
// Far above any list a route returns (the largest are a few thousand rows).
const MAX_ARRAY_LENGTH = 10_000_000;

// As it was when this module loaded.
const DATE_TO_JSON = Date.prototype.toJSON;

/** Returned by `leafFor` when a value has to go the long way. */
const NOT_A_LEAF = Symbol('not-a-leaf');

/**
 * What to put in the copy for a value that is not an object, so that
 * JSON.stringify then writes it without calling anything.
 *
 * A BigInt is serialised through `BigInt.prototype.toJSON` (set in
 * server/index.js); that is called here, once, and its answer is kept if it
 * is a plain value. A function is left out by JSON.stringify unless it has a
 * `toJSON`; without one it is copied as `undefined`, which is left out too.
 */
function leafFor(item, key) {
  const type = typeof item;
  if (type === 'bigint') {
    const hook = BigInt.prototype.toJSON;
    if (typeof hook !== 'function') return NOT_A_LEAF; // the round trip throws
    const written = hook.call(item, key);
    const writtenType = typeof written;
    if (written !== null && (writtenType === 'object' || writtenType === 'function' || writtenType === 'bigint' || writtenType === 'symbol')) {
      return NOT_A_LEAF;
    }
    return written;
  }
  if (type === 'function') return typeof item.toJSON === 'function' ? NOT_A_LEAF : undefined;
  return item;
}

/**
 * A copy of `value` holding only what may be sent: every secret-shaped key
 * set to `undefined`, which JSON.stringify leaves out exactly as it does a
 * missing key.
 *
 * The result holds new objects and arrays, plain values, and the text of
 * each Date, each read from the body once. So what was checked is what
 * Express serialises, and nothing the handler passed in is written to
 * (handlers send cached objects). A body that turns out to need the round
 * trip is read again by it.
 *
 * Only plain data is handled: plain objects, plain arrays, Dates and
 * primitives. Anything with a `toJSON`, any class instance, Map, Buffer,
 * boxed primitive and the like returns UNSUPPORTED.
 */
function snapshot(value, depth) {
  if (depth > MAX_DEPTH) return UNSUPPORTED;

  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || typeof value.toJSON === 'function') {
      return UNSUPPORTED;
    }
    // Only a Proxy can make a length odd. One that is not a number throws
    // here and in JSON.stringify alike; an absurd one goes the long way.
    let length = +value.length;
    if (length > MAX_ARRAY_LENGTH) return UNSUPPORTED;
    length = length > 0 ? Math.floor(length) : 0;
    const copy = [];
    for (let i = 0; i < length; i += 1) {
      const item = value[i];
      if (item !== null && typeof item === 'object') {
        const out = snapshot(item, depth + 1);
        if (out === UNSUPPORTED) return UNSUPPORTED;
        copy.push(out);
      } else {
        const leaf = leafFor(item, String(i));
        if (leaf === NOT_A_LEAF) return UNSUPPORTED;
        copy.push(leaf);
      }
    }
    return copy;
  }

  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    // A Date serialises to a string (null when invalid): keep that text.
    if (proto === Date.prototype && value.toJSON === DATE_TO_JSON) {
      const text = DATE_TO_JSON.call(value);
      return text === null || typeof text === 'string' ? text : UNSUPPORTED;
    }
    return UNSUPPORTED;
  }
  if (typeof value.toJSON === 'function') return UNSUPPORTED;
  // A boxed primitive serialises as its primitive whatever its prototype.
  if (types.isBoxedPrimitive(value)) return UNSUPPORTED;
  // JSON.rawJSON() text is written as it is; the round trip re-parses it.
  if (proto === null && typeof JSON.isRawJSON === 'function' && JSON.isRawJSON(value)) return UNSUPPORTED;
  // The spread below would read symbol-keyed getters, which JSON never does.
  if (Object.getOwnPropertySymbols(value).length !== 0) return UNSUPPORTED;

  const copy = { ...value };
  // An enumerable `toJSON` that was not a function a moment ago.
  if (typeof copy.toJSON === 'function') return UNSUPPORTED;
  const keys = Object.keys(copy);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const kind = keyKind(key);
    if (kind === KEY_UNSUPPORTED) return UNSUPPORTED;

    const item = copy[key];
    if (kind === KEY_SECRET) {
      // The round trip serialises a value before it drops it, and throws
      // if it cannot. Only a value that is certain to serialise is dropped
      // here; an object, a function or a BigInt goes the long way.
      if (item !== null && (typeof item === 'object' || typeof item === 'function' || typeof item === 'bigint')) {
        return UNSUPPORTED;
      }
      copy[key] = undefined;
    } else if (item !== null && typeof item === 'object') {
      const out = snapshot(item, depth + 1);
      if (out === UNSUPPORTED) return UNSUPPORTED;
      copy[key] = out;
    } else if (typeof item === 'bigint' || typeof item === 'function') {
      const leaf = leafFor(item, key);
      if (leaf === NOT_A_LEAF) return UNSUPPORTED;
      copy[key] = leaf;
    }
  }
  return copy;
}

/**
 * What `res.json` may send for `data`: the same JSON `sanitizeByRoundTrip`
 * would produce, without the round trip when the body is plain data.
 */
export function sanitizeResponseBody(data) {
  let copy;
  try {
    copy = snapshot(data, 0);
  } catch {
    // A getter or Proxy trap that throws: let the round trip meet it.
    copy = UNSUPPORTED;
  }
  return copy === UNSUPPORTED ? sanitizeByRoundTrip(data) : copy;
}

/**
 * Validate URL format
 */
function isValidUrl(urlString) {
  try {
    const url = new URL(urlString);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Middleware to validate environment variables are set and properly formatted
 */
export const validateEnv = (req, res, next) => {
  const errors = [];
  
  // Required environment variables with validation rules
  const requiredEnvVars = {
    'SOUNDCLOUD_CLIENT_ID': {
      required: true,
      validate: (value) => {
        if (!value || value.trim().length === 0) {
          return 'SOUNDCLOUD_CLIENT_ID cannot be empty';
        }
        return null;
      }
    },
    'SOUNDCLOUD_CLIENT_SECRET': {
      required: true,
      validate: (value) => {
        if (!value || value.trim().length === 0) {
          return 'SOUNDCLOUD_CLIENT_SECRET cannot be empty';
        }
        if (value.length < 8) {
          return 'SOUNDCLOUD_CLIENT_SECRET must be at least 8 characters';
        }
        return null;
      }
    },
    'SOUNDCLOUD_REDIRECT_URI': {
      required: true,
      validate: (value) => {
        if (!value || value.trim().length === 0) {
          return 'SOUNDCLOUD_REDIRECT_URI cannot be empty';
        }
        if (!isValidUrl(value)) {
          return 'SOUNDCLOUD_REDIRECT_URI must be a valid HTTP/HTTPS URL';
        }
        return null;
      }
    },
    'ENCRYPTION_KEY': {
      required: true,
      validate: (value) => {
        if (!value || value.trim().length === 0) {
          return 'ENCRYPTION_KEY cannot be empty';
        }
        if (value.length !== 32) {
          return 'ENCRYPTION_KEY must be exactly 32 characters';
        }
        return null;
      }
    },
    'SESSION_SECRET': {
      required: true,
      validate: (value) => {
        if (!value || value.trim().length === 0) {
          return 'SESSION_SECRET cannot be empty';
        }
        if (value.length < 32) {
          return 'SESSION_SECRET must be at least 32 characters';
        }
        return null;
      }
    },
    'DATABASE_URL': {
      required: true,
      validate: (value) => {
        if (!value || value.trim().length === 0) {
          return 'DATABASE_URL cannot be empty';
        }
        // Basic validation - should start with postgresql:// or similar
        if (!value.match(/^[a-z]+:\/\//i)) {
          return 'DATABASE_URL must be a valid database connection string';
        }
        return null;
      }
    }
  };
  
  // Check each required variable
  for (const [key, config] of Object.entries(requiredEnvVars)) {
    const value = process.env[key];
    
    if (config.required && !value) {
      errors.push(`${key} is required but not set`);
      continue;
    }
    
    if (value && config.validate) {
      const validationError = config.validate(value);
      if (validationError) {
        errors.push(validationError);
      }
    }
  }
  
  if (errors.length > 0) {
    logger.error('Environment variable validation failed:', errors);
    
    return res.status(500).json({
      error: 'Server configuration error',
      message: 'Server is not properly configured. Check environment variables.'
    });
  }
  
  next();
};


/**
 * Is this Origin allowed to make credentialed state-changing requests?
 * Mirrors the CORS allowlist in server/middleware/cors-policy.js. Parsed fresh per call
 * (same pattern as adminAuth) so env changes apply without restart.
 */
export function isTrustedOrigin(origin) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.hostname === 'localhost') return true;

  const allowed = (process.env.APP_URLS || process.env.APP_URL || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (allowed.includes(origin)) return true;

  const allowedHostnames = allowed
    .map((o) => { try { return new URL(o).hostname; } catch { return null; } })
    .filter(Boolean);
  if (allowedHostnames.includes(url.hostname)) return true;

  const extensionOrigins = (process.env.CHROME_EXTENSION_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
    .map((id) => `chrome-extension://${id}`);
  return extensionOrigins.includes(origin);
}

/**
 * CSRF defense-in-depth. Today CSRF is prevented "by accident": express.json()
 * is the only body parser, so a cross-site HTML form (urlencoded/text-plain,
 * no preflight) yields an empty req.body and every mutating route's validator
 * fails closed. That invariant is one express.urlencoded() away from breaking,
 * so this middleware makes the protection explicit: state-changing requests
 * bearing an untrusted Origin are rejected outright. Requests WITHOUT an
 * Origin header pass (same-origin navigations, curl, server-to-server).
 */
export function rejectUntrustedOrigin(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (!origin) return next();
  if (isTrustedOrigin(origin)) return next();
  return res.status(403).json({ error: 'Origin not allowed' });
}
