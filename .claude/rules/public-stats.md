---
paths:
  - "server/routes/stats.js"
  - "frontend-UI/src/lib/public-stats.ts"
  - "README.md"
  - "tests/routes/admin-stats-lifetime.test.js"
---

# Public stats

- `GET /api/stats/public` is unauthenticated and published: keep it to
  all-time aggregates. It reads two `metrics` rows the retention job extends
  daily; a counter not yet written is `null`, never 0.
- One definition of "users": every account ever registered. The README once
  showed 3,425 against the admin console's 4,736 because the badge counted
  people who had run an operation. README badges, the landing page and the
  admin all-time tiles read the same rows
  (`tests/routes/admin-stats-lifetime.test.js`); do not add a second count.
- Totals are running sums with a cursor, not live counts or `max()`: a live
  count falls when accounts are deleted (`accumulateSince` in
  `server/lib/retention.js`).
- The landing page bakes `PUBLIC_STATS_SNAPSHOT` into the HTML and swaps in
  live figures after load (`frontend-UI/src/lib/public-stats.ts`). Labels
  round down, never up. Refresh the snapshot when it falls far behind.
- shields.io caches whatever it first sees: ship an endpoint before the
  README points a badge at it (#81).
