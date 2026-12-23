---
paths:
  - "server/lib/retention.js"
  - "tests/retention*"
  - "tests/routes/export.test.js"
  - "tests/account-deletion-cascade.test.js"
  - "prisma/schema.prisma"
  - "docs/sql/**"
---

# Retention, lifecycle columns and data export

Retention code and SQL files stop for Cole before a merge (Ship policy).

- The steps, their windows and the reasons are the header comment of
  `server/lib/retention.js`: lifetime metrics are extended first, before any
  delete; then library cache (7 days), disconnected users (6 days), dormant
  users (`INACTIVE_MONTHS`, 24 calendar months in UTC), growth actions (365
  days), feedback (730 days), beta-signup emails nulled, catalog `gone` rows
  stripped. `OperationLog` is **not** aged out: rows go with their user (Cole,
  2026-11-11).
- The 6-day disconnect window is a constant and `RETENTION_INTERVAL_MS` is
  clamped to 24 h, because SoundCloud's terms give 7 days and the sweep is
  daily. Neither may become configurable (`docs/internal/TERMS-CHECK.md`,
  finding B).
- To preview a sweep use `RETENTION_DRY_RUN=true` (exactly `true`), set on
  the App Service, not in Bicep. `RETENTION_ENABLED=false` schedules nothing
  and its silence reads like "nothing to delete".
  `tests/retention-dry-run.test.js` fails on any write under the flag.
- `User.lastLoginAt` (null on old rows, which fall back to `updatedAt`) and
  `User.disconnectedAt` are what the sweeps read. Never give either another
  meaning: a "paused" account stamped `disconnectedAt` is deleted in a week.
- A step that throws logs `[retention] <step> failed:` and the rest still
  run; `runRetentionOnce()` never rejects.
- `GET /api/auth/export` returns every row keyed to the caller; the privacy
  page promises exactly that. `tests/routes/export.test.js` and
  `tests/account-deletion-cascade.test.js` derive the per-user models from
  `prisma/schema.prisma` and fail for a model that is neither exported nor in
  `EXPORT_EXCEPTIONS` (`Token`: expiry only, ciphertext never leaves
  Postgres). Bump `schemaVersion` when the export gains a table (now 3).
- Schema changes: additive, re-runnable SQL in `docs/sql/`, applied to Azure
  Postgres before the merge. `server/lib/schema-preflight.js` names the file
  that creates each table; add new tables to its map.
