import logger from './logger.js';

/**
 * Sanitize error objects before logging.
 * Strips potentially sensitive data (request bodies, tokens, full stack traces)
 * while preserving enough context for debugging.
 *
 * FOR LOGS ONLY. Never send the result (or its `.message`) to a client: it
 * keeps `err.message` verbatim, and a Prisma error's message names the
 * database host and port. It takes one argument — a second "fallback" string
 * is ignored. A response gets a fixed `{ error: '<what failed>' }` instead.
 */
export function safeError(err) {
  if (!err) return { message: 'Unknown error' };

  return {
    message: err.message || String(err),
    ...(err.code && { code: err.code }),
    ...(err.status && { status: err.status }),
    // Only include stack traces in non-production environments
    ...(process.env.NODE_ENV !== 'production' && err.stack && { stack: err.stack })
  };
}

// What `safeErrorBrief` may copy. A value that does not look like one of
// these is left out, not cleaned up.
const NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;            // TypeError, PrismaClientKnownRequestError
const CODE = /^[A-Z0-9][A-Z0-9_]{0,39}$/;              // P1001, ECONNRESET, SC_TIMEOUT, 57P01
const CODE_NUMBER_MAX = 999_999;                       // errno, SQLSTATE as a number

// The SoundCloud client's own messages (soundcloud-client.js): fixed text and
// at most an HTTP status. A message is logged only if it is exactly one of
// them, so a new client message has to be added here to show up.
const OWN_MESSAGE = new RegExp(`^(?:${[
  '(?:API request failed|API request failed after token refresh|Resolve error|Resolve follow error'
    + '|Token refresh failed|Token exchange failed|Download request failed|Stream request failed): \\d{3}',
  'Token refresh failed',
  'Token refresh failed: no user context',
  'Resolve redirect missing location',
  'Invalid download URL',
  'No playable stream for this track',
  'Unexpected stream host',
  'Unexpected stream redirect',
  'fetch failed',                                       // Node's own, for every network failure
].join('|')})$`);
// parseScJson starts its message with the endpoint; only this ending is fixed.
const OWN_MESSAGE_ENDING = /: ((?:empty response|invalid JSON response) \(status \d{3}\))$/;
const MESSAGE_MAX = 200;

/** `value[key]`, or undefined when there is nothing to read or reading throws. */
function read(value, key) {
  try {
    return value[key];
  } catch {
    return undefined;
  }
}

function describe(err, withCause) {
  const out = {};
  const name = read(err, 'name');
  if (typeof name === 'string' && NAME.test(name)) out.name = name;
  const code = read(err, 'code');
  if (typeof code === 'string' ? CODE.test(code) : Number.isInteger(code) && Math.abs(code) <= CODE_NUMBER_MAX) out.code = code;
  const status = read(err, 'status');
  if (Number.isInteger(status) && status >= 100 && status <= 599) out.status = status;
  const message = read(err, 'message');
  if (typeof message === 'string' && message.length <= MESSAGE_MAX) {
    if (OWN_MESSAGE.test(message)) out.message = message;
    else {
      const ending = OWN_MESSAGE_ENDING.exec(message);
      if (ending) out.message = ending[1];
    }
  }
  if (withCause) {
    const cause = read(err, 'cause');
    if (cause !== null && typeof cause === 'object') {
      const inner = describe(cause, false);
      if (Object.keys(inner).length > 0) out.cause = inner;
    }
  }
  return out;
}

/**
 * A thrown value, described for a log line by an allowlist: its `name`,
 * `code` and `status` when they look like a name, a code and an HTTP status,
 * its `message` only when that is one of the client's own fixed messages, and
 * the same for a `cause` (name and code; that is where `fetch failed` keeps
 * ECONNREFUSED). Anything else is `{ thrown: <typeof> }`.
 *
 * Nothing else is copied, so there is nothing to redact: a message can quote
 * an Authorization header, a pasted secret link, an email or a Prisma query,
 * and no pattern list catches every shape of those. The cost is the free
 * text. A database error is its class and code ("P1001"), not the sentence
 * naming the host; an error with neither is only its class.
 *
 * Cannot throw, whatever was thrown: every property is read through `read`.
 */
export function safeErrorBrief(err) {
  if (err !== null && typeof err === 'object') {
    const out = describe(err, true);
    if (Object.keys(out).length > 0) return out;
  }
  return { thrown: err === null ? 'null' : typeof err };
}

/**
 * `err.message` for the operation log, or `fallback` when there is no string
 * message or reading it throws. Raw text: never for a response.
 */
export function rawErrorMessage(err, fallback) {
  const message = err === null || err === undefined ? undefined : read(err, 'message');
  return typeof message === 'string' && message !== '' ? message : fallback;
}

/**
 * One warn line: `fields` as given, plus each entry of `errors` as its
 * `safeErrorBrief`. Cannot throw, so a log line can never change a response
 * or skip the bookkeeping after it.
 */
export function logFailure(what, fields, errors) {
  try {
    const line = { ...fields };
    for (const key of Object.keys(errors ?? {})) line[key] = safeErrorBrief(errors[key]);
    logger.warn(what, line);
  } catch {
    // A log line is not worth a failed request.
  }
}

// What storedErrorText keeps, beyond the client's own fixed messages: a short
// plain sentence. No character that a link, an email, a query string, a
// header, a JSON value, a file path or a SQL fragment needs.
const PLAIN = /^[A-Za-z0-9 .,'()!?:;-]{1,200}$/;
// Words that mark a credential or where one lives. A substring test, on
// purpose: "authToken", "apiKey" and "Unauthorized" all count.
// It runs on the letters alone, so a space or a stray character cannot split
// a word past it ("to ken", "a\u0000uth"). Network words name a host.
const SENSITIVE = /token|secret|passw|bearer|cookie|credential|signature|session|auth|key|database|getaddrinfo|enotfound|econnrefused|etimedout/i;
// A host or an address, even in otherwise plain text.
// Also an IPv6 "::", digits spaced like an address ("10 0 0 5") and a port.
const HOST_SHAPE = /[A-Za-z0-9-]\.[A-Za-z]{2,}|\d+\.\d+\.\d+|\w:\d|::|\d+ \d+ \d+|\bport \d|\b[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){3,}\b/i;
// A long run that mixes letters and digits reads as a key, a token or an id
// someone pasted; so does any single run of 24 or more.
// Twelve or more digits, hyphens allowed between them, read as a card or an
// account number.
const OPAQUE = /(?=[A-Za-z0-9-]{16,})(?=[A-Za-z0-9-]*\d)(?=[A-Za-z0-9-]*[A-Za-z])[A-Za-z0-9-]{16,}|[A-Za-z0-9]{24,}|(?:\d-?){12,}/;
// A lower-case reason code ("upstream_error", "invalid_redirect_target").
const REASON_CODE = /^[a-z]+(?:_[a-z]+){0,4}$/;
// Characters that carry nothing and only hide what is around them.
const INVISIBLE = /[\u00ad\u200b-\u200f\u2060-\u2064\ufeff]+/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const INPUT_MAX = 2000;
export const WITHHELD_ERROR_TEXT = 'Error details withheld';

/**
 * Error text as it may be stored in OperationLog.errorMessage (and a gate's
 * metadata.reason), and as it may be shown from there: the account export and
 * the admin console. An allowlist, like safeErrorBrief, not a redaction: two
 * rounds of review found a new secret shape each time a pattern list was
 * tried. Kept as written:
 * - the SoundCloud client's own fixed messages (OWN_MESSAGE above), and
 * - a lower-case reason code ("upstream_error"), and
 * - a short plain sentence: at most 200 characters of letters, digits, spaces
 *   and . , ' ( ) ! ? : ; - with no credential or network word (checked on
 *   the letters alone), no host, address or port shape, and no long opaque
 *   run. "Unlike failed", "Auto-Allow is off" and "SoundCloud did not
 *   return a download link." pass. A name or an email spelled out in words
 *   ("cole hackman gmail com") cannot be told from a sentence and passes.
 * Anything else is stored as "Error details withheld". The server log still
 * has the error's safeErrorBrief.
 *
 * Idempotent (the withheld phrase is itself plain), so rows written before
 * it existed are passed through it on the way out. Never throws; anything
 * that is not a non-empty string is null.
 */
export function storedErrorText(text) {
  try {
    if (typeof text !== 'string') return null;
    const clean = text.slice(0, INPUT_MAX).replace(INVISIBLE, '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
    if (clean === '') return null;
    if (OWN_MESSAGE.test(clean)) return clean;
    const ending = OWN_MESSAGE_ENDING.exec(clean);
    if (ending) return ending[1];
    if (
      clean.length <= 40
      && REASON_CODE.test(clean)
      && !SENSITIVE.test(clean.replace(/[^A-Za-z]/g, ''))
      && !/[a-z]{24,}/.test(clean)
    ) return clean;
    if (
      PLAIN.test(clean)
      && !SENSITIVE.test(clean.replace(/[^A-Za-z]/g, ''))
      && !HOST_SHAPE.test(clean)
      && !OPAQUE.test(clean)
    ) return clean;
    return WITHHELD_ERROR_TEXT;
  } catch {
    return null;
  }
}

/**
 * An OperationLog row's metadata with its free-text `reason` (a gate's
 * failure reason from the extension) passed through storedErrorText. Other
 * keys are returned as they are.
 */
export function cleanLogMetadata(metadata) {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata;
  if (!Object.prototype.hasOwnProperty.call(metadata, 'reason')) return metadata;
  const reason = storedErrorText(metadata.reason);
  const { reason: _dropped, ...rest } = metadata; // eslint-disable-line no-unused-vars
  return reason ? { ...rest, reason } : rest;
}
