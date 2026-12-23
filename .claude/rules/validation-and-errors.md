---
paths:
  - "server/routes/*.js"
  - "server/middleware/validation.js"
  - "server/middleware/rateLimiter.js"
  - "server/middleware/errorHandler.js"
  - "server/lib/safe-error.js"
  - "server/lib/sc-errors.js"
  - "server/lib/logger.js"
  - "server/lib/pacing.js"
---

# Routes: validation, limits, SoundCloud calls and error text

Adding or changing a route:

- Order: `authenticateUser, validator, limiter, handler` (admin:
  `authenticateUser, adminAuth, …`). Validators run before limiters.
  bulk-remove, bulk-add and search-tracks still mount the limiter first; do
  not copy them.
- Limiters: `heavyOperationRateLimiter` is 20/hour per IP shared by merge,
  clone and every bulk write; bounded reads use `libraryReadRateLimiter`
  (60/hour). A feature that makes many calls per session gets its own
  `createUserLimiter`, mounted after `authenticateUser`.
- express-validator 7 applies a validator to each element of an array, so
  `{ type: ['bug'] }` passes `.isIn()`. Lead every field with `.isString()`
  or a whole-value `.custom()`.
- An id that goes into a SoundCloud path uses `scalarIdField()` / `wholeId()`
  from `validation.js`, never `parseInt` and never a bare `.isInt()`;
  `pathId()` in `soundcloud-client.js` guards the write paths behind that.
  Ids that only go into a JSON body are checked with `wholeIdValue()` and
  converted to numbers (`"5"` did not match `5` and was appended again).
- User text is plain text: `stripControlChars`, never `.escape()`.
- Every SoundCloud call goes through `scRequest()` (401 refresh, 429
  backoff). The exceptions need `redirect: 'manual'`: `getDownloadLink`, the
  resolvers and the stream redirect. Write loops pace with the constants in
  `server/lib/pacing.js`; never hardcode a delay. Only GETs are retried,
  once, on 502/503/504.
- New code classifies SoundCloud errors by `status`; existing messages stay
  byte-identical, because older routes still match on text. A branch on
  `err.status` must assume the status may be SoundCloud's: mark your own
  refusals with a `code`.
- Log the operation with `logOperation`; bulk routes log only what succeeded.

Error text (reasons in `server/lib/safe-error.js`):

- A 500 answers a fixed `{ error: '<what failed>' }`. `safeError()` is for
  logs only and takes one argument.
- Per-item failure text a page prints is a fixed phrase picked from status or
  code (`scItemErrorText`, `batchResolveErrorText`, `mergeDeleteErrorText`).
  No page reads that text to detect a rate limit: they use `rateLimited`, the
  item `status` and the HTTP status.
- `logFailure` and `storedErrorText` are allowlists, not redaction: two
  review rounds each found a new secret shape in a pattern list. A new
  client message appears in logs only once added to `OWN_MESSAGE`.
- Raw error text of rows written before `storedErrorText` stays in Postgres
  while the account exists, which is why the admin Operations search does
  not look in `errorMessage`.
- In production the global error handler answers a fixed message;
  `removeSecrets` in `security.js` drops secret-named fields from JSON
  responses.
