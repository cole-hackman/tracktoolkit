# Product principles

Sources: `README.md`, `CLAUDE.md`, `docs/decisions.md`, `docs/internal/STATE.md`.
Lines marked `(assumed 2026-12-24)` are defaults those do not settle; correct
them when they are wrong.

- **Who it is for, and the one job it does:** DJs and collectors with
  SoundCloud libraries in the thousands. The job: do in batches what SoundCloud
  makes you do one click at a time (unlike, unfollow, unrepost, merge, split,
  export, find dead tracks).
- **What a great session looks like:** pick the tool, find the items by search,
  select, confirm, and get a result that says what changed and what did not.
  (assumed 2026-12-24)
- **Tradeoffs already made:**
  - Account safety over speed. Follow automation is hard-capped on the server
    (50 per 24 hours, cooldowns, jittered pacing), and bulk writes are paced.
  - One origin and a static export over server rendering: cheap to run, a `Lax`
    session cookie, no Next API routes.
  - Privacy over tooling: no third-party scripts, one bundled analytics service
    with no session recording (Cole, 2026-12-22).
  - Stop over guess. A playlist is never rewritten shorter because a read came
    back short, and genres are grouped by a rule table, not a model.
  - One server worker, because caches and revocation state are per process.
  - The product is Track Toolkit; "SoundCloud" names only the platform (API
    terms).
  - Source-available (PolyForm Shield), not open source.
- **Non-goals:** downloading tracks that are not download-enabled; follow
  automation beyond the caps; managing several accounts; bypassing captchas or
  gate checks.
- **Metrics that matter, with targets:** tool-run success rate (keep it at or
  above the 96% the README reports for December 2026), unique users per tool
  (orders the dashboard), lifetime users and tracks processed, and the
  activation experiment in `docs/experiments/`. No growth targets (assumed 2026-12-24).
