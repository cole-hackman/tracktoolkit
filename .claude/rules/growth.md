---
paths:
  - "server/routes/growth.js"
  - "server/lib/growth-*.js"
  - "server/lib/genre*"
  - "frontend-UI/src/lib/genres.ts"
  - "frontend-UI/src/app/**/growth/**"
  - "tests/**/growth*"
  - "tests/genre*"
---

# Growth

Test comments that say "CLAUDE.md, Growth" mean this file.

- Follow caps are server-side (50 per 24 h, 30-minute session cooldown) and
  follow the SoundCloud account, not the `User` row: `getGrowthBudget` takes
  the larger of the table count and an in-memory ledger, so "delete account,
  log in again" does not reset them. Reasons, and why there is no durable
  table (privacy), are commented in `server/lib/growth-engine.js`;
  `tests/routes/growth-limits.test.js` pins delete, re-login, 429.
- Genre focus filters during the scan (users carry no genre): up to
  `GENRE_FOCUS_LOOKUP_MAX` lookups, unknown genres excluded and counted,
  never guessed; no focus means the same calls as before. The 28 families
  come from `server/lib/genre-taxonomy.json` through `genre-canon.js`;
  `tests/genre-list-parity.test.js` holds the client list in step.
- A scan is one request on the shared 20/hour `heavyOperationRateLimiter`.

## Only written here: what a restart forgets

**What a restart forgets, exactly** (every deploy is one;
`tests/growth-ledger-restart.test.js`). The rows are the durable half, so an
account that was not deleted keeps its cap and its cooldown. Gone is what
only the ledger knew, three things:

1. the budget of an account that deleted itself and logged in again. One
   fresh 50 per restart, and each one needs its own delete-and-login first:
   the follows made on the new row are rows again, so a second restart alone
   gives nothing back;
2. a follow SoundCloud accepted whose row write failed;
3. the cooldown of a session in which every follow failed and no like landed
   (a like writes a row, which keeps it).

No existing table can carry this: every per-user table cascades with the
account by design (`tests/account-deletion-cascade.test.js`), and `Metric` is
documented as not per-user. Two ways to close some of it, neither built:

- The HMAC table above (a migration, and a privacy decision). It closes 1.
  It closes 2 and 3 only if it is written at those moments too (when
  SoundCloud accepts a follow, before the row write, and at session start),
  and a write that fails in the same outage that lost the row is still lost.
- With no schema, refuse follows while the answer is unknowable: a `User`
  row younger than 24 hours on a process younger than 24 hours, until the
  earlier of the two is a day old. It closes 1 only. 2 and 3 can happen on an
  account of any age, where the rows are believed, and stay open. It costs a
  new user up to a day before their first follow whenever there was a deploy
  in the last day, which is a product decision.
