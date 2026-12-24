# CLAUDE.md — Track Toolkit

Bulk tools for SoundCloud power users: merge and split playlists past the
500-track cap, bulk unlike / unfollow / unrepost, likes or activity → playlist,
link resolver, playlist health check. Express is an OAuth2 proxy in front of
SoundCloud (tokens never reach the browser) and also serves the Next.js static
export: one origin, https://tracktoolkit.com. SoundCloud's API terms forbid
"SoundCloud" in an app's name or domain, so product naming is Track Toolkit;
SoundCloud is named only as the platform.

## Ship policy (default from the 2026-11-10 audit; Cole to edit)

- May do without asking: commit and push to a feature branch, open a PR, and merge your own PR once the Verify check is green and the review is clean, then verify. Merging deploys (see Deploying), so do the review before the merge, not after.
- Always stops for Cole, merge included: SQL or `docs/sql/` files, any App Service setting or Bicep file, retention code (`server/lib/retention.js`), sign-in and token code (`routes/auth.js`, `middleware/auth.js`, `lib/soundcloud-client.js` refresh path), and anything touching secrets. Existing stricter rules stay: SQL and settings happen before the merge, and nobody edits the main checkout (use `.worktrees/<branch>`).
- "Verified" means the live site, not a green run: wait for the Deploy run to succeed, then `curl -s https://tracktoolkit.com/health` must show `commit` equal to the merge commit on `main`, and the changed page or route must load on https://tracktoolkit.com. Write flows need Cole's account; say plainly which ones were not run live.
- A docs-only merge skips the deploy, so `/health` will not move; verified there means the merge commit is on `origin/main`.
- State file: `docs/internal/STATE.md` (60 lines or fewer, rewritten by `/handoff`); decisions older than the current work are in `docs/decisions.md`, history in `docs/log/`.

## Every session

- Read `docs/internal/STATE.md` first. `docs/decisions.md` is settled: do not
  rework a decision unasked. `docs/internal/LANDMINES.md` is what has broken.
- Work in `.worktrees/<branch>` cut from `origin/main` (symlink `node_modules`
  from the main checkout). The main checkout is shared by concurrent sessions:
  on 2026-10-08 one switched branches under another and an edit was lost.
- Before calling a change done, run the `verify` skill. Product, design and
  threat model: `docs/PRODUCT.md`, `docs/DESIGN.md`, `docs/SECURITY.md`.
  Review rules: `REVIEW.md`.
- Detail lives in `.claude/rules/` (table at the bottom) and in the code's
  own comments, which carry the reasons. A rule file loads when a matching
  file is read; read it before planning a change, not only when editing.

## Deploying

- **Merging to `main` is deploying** (`.github/workflows/azure-deploy.yml`:
  Jest, static export, one zip). Anything the code needs first, a SQL file or
  an App Service setting, happens *before* the merge: `schema-preflight.js`
  exits at boot when a column is missing (2026-09-23 was a full auth outage).
- Pushes touching only `**.md`, `docs/**`, `infra/**`,
  `tools/uptime-worker/**`, `.gitignore` or `LICENSE` skip the deploy.
- Schema changes are additive, re-runnable raw SQL in `docs/sql/`, generated
  with `prisma migrate diff`, applied to **Azure Postgres** by Cole. Never
  `prisma db push` or `migrate`: push drops the cross-branch tables production
  holds (AI chat, library indexing).
- App Service settings set by hand (`FLAG_*`, `FLAGS_KILL`,
  `EXPERIMENT_EXCLUDE_IDS`, `RETENTION_DRY_RUN`) are not in Bicep, and
  `infra/deploy.sh` replaces the whole list: an infra deploy silently removes
  them. Settings and infra commands are denied to agents: hand Cole the line.
- **One worker, pinned** (`infra/main.bicep`), for correctness: the
  revocation classifier, library cache marks, growth ledger and resolve cache
  are per process. A second worker can disconnect a live user.

## Commands

```bash
npm run verify        # = scripts/check.sh = the PR "Verify" check: Jest, server lint, tsc + next lint, contrast
npm run verify:full   # verify, then next build and the Playwright + axe suite
node scripts/start-local.mjs   # real server on a throwaway Postgres, port 4310; --smoke checks and exits
E2E_PORT=4211 npm --prefix frontend-UI run test:e2e   # runs against frontend-UI/out: build first; one port per worktree
# *.integration.test.js need TT_TEST_DATABASE_URL and skip without it, CI included (.claude/rules/testing.md)
```

## What the manifests do not say

- Production database: Azure Database for PostgreSQL Flexible Server
  (`tracktoolkit-pg`, PG 17). Neon is the unused legacy database.
- Tailwind **3.4**, not v4. Colours are `hsl(var(--token))` from
  `src/app/globals.css`, each pair checked by `npm run contrast`.
- The frontend is a static export (`output: 'export'`, `trailingSlash: true`):
  no Next API routes. A `"use client"` page cannot export metadata, so a
  public route's title, description and canonical go in a sibling server
  `layout.tsx`; inside `(app)` (noindex) `usePageTitle` sets the title.
- **No third-party scripts**, and one analytics service: PostHog, bundled via
  `src/lib/analytics.ts`, no session recording (Cole, 2026-12-22). The CSP
  is the enforcement; `tests/security-headers.test.js` fails on a new host.
- `docs/api.json` is SoundCloud's upstream OpenAPI spec, not this app's. This
  app's routes: `grep -n "router\." server/routes/*.js`.
- The Chrome extension lives in the private repo `tracktoolkit-extension`.

## Where things live that you would not guess

- A new tool is listed in four places: `NAV` in `frontend-UI/src/lib/nav.ts`
  (sidebar, tab bar, landing, `/tools`), the dashboard's `FEATURES`,
  `TOOL_RANKING` in `lib/tool-ranking.ts`, and the recent-tools slugs.
- `server/lib/flags.js`: the one place a flag or experiment is defined.
- `server/lib/pacing.js`: `sleep()`, write pacing and read concurrency.
- `frontend-UI/src/lib/support.ts`: `SUPPORT_EMAIL`; never hardcode it.
  `components/brand/Logo.tsx` is generated (`docs/brand/tools/`).
- `app/terms/page.tsx`: `GOVERNING_LAW_STATE` is a placeholder Cole must fill.
- `tools/uptime-worker/`: Cloudflare Worker, deployed by hand by Cole.
- `docs/internal/`: LANDMINES, MIGRATION, ANALYSIS, DATA-COLLECTION,
  TERMS-CHECK, DESIGN-SYSTEM, TOOL-CONSOLIDATION. `docs/experiments/`: pre-registrations
  and the staged-rollout runbook. `infra/README.md`: operator reference.

## Rules that hold everywhere (each one follows a break)

Server:
- `express.json()` is the only body parser: a cross-site form then parses to
  an empty body and every validator fails closed. Never add
  `express.urlencoded()`.
- New routes go `authenticateUser, validator, limiter, handler`. Validators
  run before limiters (a forged request must not spend a user's budget), and
  a per-user limiter (`createUserLimiter`) in front of `authenticateUser`
  silently becomes per-IP. Admin routes: `authenticateUser` then `adminAuth`.
- express-validator checks arrays element-wise: lead every field with
  `.isString()` or a whole-value check. An id bound for a SoundCloud path uses
  `scalarIdField()` / `wholeId()`, never `parseInt` (`"2/../../me/…"` is 2).
- SoundCloud calls go through `scRequest()` inside a token context
  (`runWithTokenContext`; timers open their own); write loops pace with the
  constants in `pacing.js`.
- `invalid_grant` alone is not a revocation (a spent rotated token looks the
  same). Any path that rotates or destroys tokens calls `invalidateCachedAuth`
  and `forgetRecentRotation`.
- `User.disconnectedAt` and `lastLoginAt` drive account deletion (6 days, 24
  months). Never reuse either as a pause, suspension or re-auth flag.
- A full-list playlist write reads through `readPlaylistForRewrite`; appends
  grow through `writeGrowingPrefix`. Never loosen the short-read guard.
- A mutation of likes, playlists, followings, followers or reposts
  invalidates through `invalidateUserCollections`.
- Text sent to a client or stored in the operation log is a fixed phrase,
  never `err.message`; `safeError()` is for logs only. Branch on an error's
  `code`, not `status` (the status may be SoundCloud's).
- A new per-user model must cascade with the user and appear in
  `GET /api/auth/export`; tests derive both from the schema.
- Every CSV cell goes through `csvCell` (server) or `csvEscape` (browser).

Frontend:
- Controls are the primitives (`Field`, `Select`, `Dialog`, `IconButton`,
  `useAnnounce`, `ResultPanel`, `PlaylistPicker`); pages follow
  `docs/internal/DESIGN-SYSTEM.md`. Hand-rolled equivalents were the axe
  violations.
- Colours are tokens, never raw hex (brand gradient excepted) or
  alpha-modified text; primary buttons are dark text on orange on purpose.
- Anything pinned to the bottom of an app page offsets by `--mobile-nav-h`;
  anything fixed to the top by `--announcement-h`.
- Cole's own window is below `lg`: check UI at his width, not only 1280.
- `sc-toolkit-*` localStorage keys and postMessage types keep their names
  (extension contract, and users' saved state).

## Topic files (`.claude/rules/`, loaded with matching files)

| File | Read before touching |
|------|----------------------|
| `token-lifecycle.md` | logout / disconnect / delete, refresh, revocation; the open problems |
| `retention-and-export.md` | `retention.js`, `schema.prisma`, `docs/sql/`, the export |
| `security-and-session.md` | cookie, CSRF layers, CORS, callback allowlist, CSP, redirects, robots |
| `validation-and-errors.md` | any route: validators, limiters, `scRequest`, error text, logging |
| `playlist-writes.md` | anything that PUTs a playlist; keyword search, paging, covers |
| `downloads.md`, `sort-likes.md`, `genre-split.md`, `setlist.md`, `growth.md` | those tools |
| `flags-experiments.md` | flags, exposures, readout, rollouts |
| `feedback.md`, `admin.md`, `public-stats.md` | feedback form and closed vote; admin API, CSV guard, console; public figures |
| `frontend-ui.md` | any frontend file: primitives, tokens, layout contracts |
| `testing.md` | e2e port, Jest listeners, integration databases |
| `deploy-and-settings.md` | `infra/`, workflows, environment variables, Azure resources |
