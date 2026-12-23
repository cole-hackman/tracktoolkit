---
paths:
  - "server/lib/soundcloud-client.js"
  - "server/lib/account-lifecycle.js"
  - "server/lib/token-lane.js"
  - "server/lib/auth-cache.js"
  - "server/lib/prisma.js"
  - "server/lib/growth-scheduler.js"
  - "server/routes/auth.js"
  - "server/middleware/auth.js"
  - "tests/**/*token*"
  - "tests/routes/login-teardown-races.test.js"
---

# Account lifecycle and tokens

Code comments that say "See CLAUDE.md, Account lifecycle" mean this file.
Everything here stops for Cole before a merge (Ship policy). The cost of a
mistake is a live user's tokens deleted and the six-day deletion clock started.

The reasoning is written at the code. Read these comments before changing it:

- Three exits (logout keeps the tokens, disconnect deletes them and stamps
  `disconnectedAt`, delete is irreversible): header of
  `server/lib/account-lifecycle.js`.
- Every teardown calls `cancelEngagementJob` before its first await, then
  `invalidateCachedAuth` in a `finally`, and `forgetRecentRotation`. A new path
  that rotates or destroys tokens must do the same.
- What counts as a revocation: `invalid_grant` in a JSON body on a 400/401, or
  a 401 with an empty body. Never a non-JSON 401 (a proxy's HTML page), a 429,
  a 5xx or a timeout: `isInvalidGrantResponse` in `soundcloud-client.js`.
- `invalid_grant` alone is not enough, because a spent rotated token gets the
  same answer. `_resolveInvalidGrant` re-reads the stored pair and is the
  correctness mechanism: "cannot read the row" never means revoked. Do not
  remove it as redundant. The rotation memo (60 s, plaintext, cleared by
  login, disconnect and deletion) is only an optimisation; `unsavedRotations`
  holds a rotated pair whose save failed; `persistWatches` stops a late save
  landing after a login or teardown. All commented in `soundcloud-client.js`.
- The database decides, by three rules: a login is one transaction
  (`completeLogin`, always a new token row), a teardown is one transaction
  for one token row (`stampAndDeleteTokens`), a save replaces only the token
  it spent (`_persistRefreshedTokens`, `updateMany` on the `refresh`
  ciphertext). "Has a token row" and "is stamped disconnected" must never
  both be true. The user row is written first in both transactions.
- `prisma.$retryingTransaction` re-runs an interactive transaction whole; the
  retry extension never retries a statement inside a transaction: `prisma.js`.
- Only refreshes take turns, one per user: `server/lib/token-lane.js`.
- Every SoundCloud call runs inside a token context. `_refreshAndPersistNow`
  refuses a context-free exchange on purpose (the growth scheduler once
  stranded users that way); do not remove the guard.
- One worker is a correctness constraint: across processes the classifier can
  read a pre-update row and disconnect a live user. The conditional save does
  not lift this.

## Only written here

**Revocation is detected, not merely handled — but only when the user comes
back.** A user revoking the app from SoundCloud's own settings never tells this
service, and nothing here asks: detection happens inside a token refresh, which
happens only when a request the user made comes back 401. Someone who revokes
and never returns is never detected, and their rows live until the 24-month
dormancy sweep. A proactive sweep is the fix and is a known follow-up
(`docs/internal/TERMS-CHECK.md`, finding B, item 4).

- **Tests.** `tests/routes/token-lifecycle.integration.test.js` runs the real
  routes against a real Postgres through a proxy that loses connections at
  chosen statements, slows reconnects, and lets locks and the pool run out
  (`TT_TEST_DATABASE_URL`, a throwaway local database; skipped without it,
  **so the deploy workflow does not run it**: run it by hand before touching
  `account-lifecycle.js`, `prisma.js` or the save).
  `tests/routes/login-teardown-races.test.js` and
  `tests/token-lifecycle-schedules.test.js` (seeded random schedules) use a
  fake database that makes a transaction atomic by construction, so they
  check the logic above and cannot check Postgres;
  `tests/token-save-cas.test.js` pins one schedule per test for the token
  row, `tests/token-lane.test.js` the lane.

What is still open here, in order of how much it matters:

1. **A held pair does not survive a restart.** A process that dies holding a
   pair leaves the row on the spent token, and that user is torn down on
   their next request. Nothing can make the pair itself durable, because it
   is held exactly when the database would not take a write. Proposals, none
   built: (a) schema: a nullable `rotationStartedAt` on `tokens`, claimed
   before the exchange and cleared by the save, so that after a crash in
   between the classifier can answer "do not know" (log in again) instead of
   "revoked" (tokens deleted, six-day clock started); (b) no schema, a
   mitigation only: retry held saves from an unref'd timer and on SIGTERM,
   so a pair stays memory-only for seconds after the database recovers
   rather than until the user's next request.
2. **A refresh that never settles blocks that user's refreshes** until the
   process restarts, as callers sharing an exchange always were. Logins,
   disconnects and deletions are not blocked by it.
3. **A superseded save still spent a token.** A job holding an older pair
   whose grant SoundCloud still honours exchanges it, finds the row holds a
   login's pair, and stores nothing: the job goes on with a pair that exists
   nowhere else, and its next refresh does the same. Harmless, wasteful, and
   gone if SoundCloud ends older grants at a new login (not known).
4. **Other array transactions** (`retention.js`, `snapshot-cache.js`,
   `experiments.js`) were split the same way by the retry extension. They
   are whole again, and for that they lost its automatic retry: a lost
   connection now fails them cleanly. None of them is wrapped in
   `$retryingTransaction`, because none has been checked for running twice.
5. **Retention trusts the stamp.** A backstop would be for the six-day sweep
   to skip a stamped user that still has a `Token` row, and log it. Proposed,
   not built: it changes the compliance sweep.
