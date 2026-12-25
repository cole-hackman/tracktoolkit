# Landmines

Things that have broken, or will. Moved from the Landmines section of
docs/internal/STATE.md on 2026-12-22, word for word except three entries
corrected against the code (server lint, what CI runs, the SQL files). The
ones that apply to particular files are also in `.claude/rules/`. Add new
ones at the top; the state file keeps only those that matter to the work in
hand.

- **`infra/deploy.sh` turns every flag off.** `FLAG_*`, `FLAGS_KILL` and
  `EXPERIMENT_EXCLUDE_IDS` are set by hand on the App Service and are not in
  Bicep, so an infra deploy removes them: percent 0 and no start. Safe for
  users; for a running experiment it stops enrolment and takes the panel away
  from the guided arm until the settings are back. Do not run one mid-run.
- **Do not edit a running experiment's key, variants or weights.** All three
  are inputs to the hash; changing any reassigns every account. The recorded
  exposure still wins for accounts already enrolled, but new ones would split
  differently and the arms would stop being comparable.
- **A flag's settings fail closed.** `50%` is 0, a date with no zone is no
  start, an unparseable or impossible end closes enrolment, one bad entry in
  `EXPERIMENT_EXCLUDE_IDS` stops every experiment enrolling, and an unknown
  name in `FLAGS_KILL` kills every flag. After changing a setting, read the
  Experiments tab or the `[flags]` boot line; do not assume it took.
- **An exposure is only written from the dashboard.** `/api/auth/me` lists
  candidates and writes nothing. If another page ever needs an experiment's
  arm, it must call the exposure route itself, at the point it renders the
  difference, or its users will see a variant with no row.
- **Gate pages differ from guesses; capture before building** (2026-11-04).
  Droploud serves two layouts (v1 `dtr-`, v2 `dltg-`) with different button
  text; SoundCloud's track page is a same-origin iframe whose Repost state is
  its `aria-label` (pressing "Unpost / Edit repost" removes it); Cobrand has no
  `<form>`, and its Turnstile token is made after Sign Up is pressed. The
  extension repo's `test/fixtures/` README says which fixtures are captured.
- **Never fetch 1001Tracklists from the server.** A plain request (`curl`,
  Node `fetch`) gets HTTP 401 `www-authenticate: reCaptcha` and an image
  captcha on every tracklist page (checked 2026-11-02 on two sets); a real
  browser does not. Getting past that is circumventing a bot check, so
  `/set-to-playlist` works on text the user pastes from their own browser,
  and `sourceUrl` is printed in the description, never requested. The
  SoundCloud id on a 1001TL row only arrives through
  `/ajax/get_medialink.php` when its player icon is clicked; calling that in
  bulk (from an extension, say) is undocumented, unlicensed use and may
  trip the captcha on the user's own session. There is no terms page
  (`/info/terms.html` is 404); robots.txt allows `/` with `Crawl-delay: 8`.
- **README badges cache whatever shields.io first sees.** GitHub renders the
  README at merge time, before the deploy is up, so a badge pointing at a new
  endpoint gets a 404, and shields kept serving "resource not found" to
  GitHub's image proxy for 2.5 h+, past `cacheSeconds`, without re-fetching
  us. Purging camo (`curl -X PURGE <camo url>`) does not help. Ship the
  endpoint before the README points at it, or change the badge URL afterwards
  (#81).
- **The retention job deletes users by `disconnectedAt` and `lastLoginAt`.**
  `server/lib/retention.js` step 2 deletes every user still stamped
  `disconnectedAt` after 6 days, and step 3 deletes users whose `lastLoginAt`
  (or `updatedAt`, when null) is older than `INACTIVE_MONTHS`. Both cascade
  through every per-user table. **Never reuse either column for a soft-disable,
  a suspension, a "needs re-auth" flag or anything else.** Writing
  `disconnectedAt` to mean "paused" would delete those accounts in under a
  week, silently, with no user-facing signal.
- **`RETENTION_ENABLED=false` is not a preview.** It schedules nothing, so it
  logs nothing, and "no counts appeared" is indistinguishable from "there was
  nothing to delete" — follow that as a dry run and you will enable the job
  believing it is inert. `RETENTION_DRY_RUN=true` is the preview: it runs,
  counts everything, logs every line a real sweep would, and issues no write.
  It accepts exactly `true`; `1` and `yes` are refused on purpose, because a
  dry run that silently became real is the failure that matters here.
- **A portal-set `RETENTION_DRY_RUN` does not survive `infra/deploy.sh`.**
  `infra/main.bicep` declares `appSettings` as a complete list with no
  parameter for the flag, and ARM replaces the list wholesale, so an infra
  redeploy ends the dry run with no signal beyond the next boot line. Zip
  deploys (the GitHub workflow) leave settings alone. Anything else the
  operator sets by hand on the App Service has the same exposure.
- **The 6-day disconnect window is a constant on purpose, and
  `RETENTION_INTERVAL_MS` is clamped to 24h in code.** SoundCloud's terms give
  7 days; the sweep is daily, so the real worst case is the window plus up to
  one interval. At 7 days that was up to 8 — past the ceiling. Neither number
  may be raised from a deployment dashboard. See
  `docs/internal/TERMS-CHECK.md` finding B.
- **`Field` / `Dialog` / `IconButton` are the only sanctioned way to build a
  form control, an overlay or an icon-only button.** A hand-rolled
  `<label>`+`<input>` loses the `htmlFor` association, a hand-rolled `fixed
  inset-0` div is not a dialog (no focus trap, no Escape, no accessible name),
  and a bare `<button>` with a glyph has no name. Each of those was a real
  axe violation on this branch; the primitives are what closed them, and the
  e2e suite passes because pages go through them.
- **A SQL file in `docs/sql/` must run before the code that reads it is
  merged.** `main` deploys on push, so "after the merge" is too late: Prisma
  queries against a missing table or column return 500, and since 2026-09-23
  `server/lib/schema-preflight.js` refuses to boot instead. Every file is
  re-runnable and targets **Azure**.
- **`.superpowers/` is git-ignored scratch**, not part of the repo. The task
  briefs, reports and review diffs for this branch live there. Nothing in it
  ships, nothing in it is authoritative, and it is not on any other machine.
- The Azure app (and any stack pointed at a COPY of the tokens table) will
  refresh SoundCloud tokens on use; refresh tokens are single-use, so the
  other stack loses that account until its owner logs in again. Do not run
  authenticated smoke tests with anyone's account but your own while both
  stacks are alive.
- `frontend-UI/src/components/brand/Logo.tsx` is GENERATED by
  `docs/brand/tools/build-components.cjs` from `public/brand/mark.svg` and
  `wordmark.svg`. Hand edits get overwritten; change `mark-spec.cjs`, run
  `build-all.cjs` then `build-components.cjs`. The wordmark text is
  `currentColor`, so wherever it is placed needs a `text-*` color class.
- `validateEnv` in `server/index.js` is global: with Key Vault references
  unresolved, `/health` returns 500 too. On Azure that is "secrets missing",
  not "app down" — check the body before debugging the box. References
  re-resolve on an app-settings change, not on `az webapp restart`;
  `infra/deploy.sh` nudges a setting for that reason.
- `PRISMA_CLI_BINARY_TARGETS` does not change the generated client. Build
  the deploy zip on linux/amd64 (the GitHub workflow, or Docker with
  `--platform linux/amd64`); an arm64 Docker build silently ships the wrong
  engine.
- `westus2` has no Burstable Postgres capacity for this subscription; the
  stack lives in `westus3`. Don't "fix" the region.
- **A file deleted from `frontend-UI/public` stays reachable after the
  deploy.** The zip deploy adds and replaces files and removes none: on
  2026-12-25 `/tools/likes-to-playlist.png` still answered 200 after the
  deploy that replaced it with a `.webp`. Nothing links to such a file, but
  do not count on a deploy to take one down.
- The rebrand banner publishes its height as `--announcement-h` and the two
  `position: fixed` headers (landing nav in `app/(home)/page.tsx`, mobile header in
  `AppShell.tsx`) read it as their `top`. If you add another fixed element
  anchored to the top of the viewport, give it the same offset or it will sit
  underneath the banner. The variable is declared `0px` in `globals.css`, so
  everything is correct when there is no banner.
- The banner is in the static HTML of every page (it used to mount after
  hydration and shift the page). Two inline scripts in `app/layout.tsx` make
  that safe, and both come from `lib/rebrand.ts`: one in `<head>` marks
  `<html>` when this browser dismissed the banner, so CSS hides it before
  paint; one **directly after the banner** publishes `--announcement-h`
  before the fixed headers are parsed. If the banner moves, the second
  script moves with it. A `<noscript>` rule hides the banner when nothing
  can run.
- The rebrand modal is mounted by `(app)/layout.tsx`, the banner by the root
  layout, so acknowledging the modal reaches the banner only through
  `REBRAND_STATE_EVENT`. A `storage` event will not do it — that one fires in
  other tabs, not this one.
- `validateRebrandVote` must stay AHEAD of the closed-vote 410 in
  `routes/feedback.js`. That POST is what
  `tests/routes/feedback-authz.test.js` uses to prove a cross-site
  form-encoded body fails closed at the validator; a gate in front of it would
  answer 410 and the invariant would go untested.
- `npm test` is self-contained again: `tests/setup-env.js` supplies dummy
  SoundCloud credentials via jest `setupFiles`, because five suites validate
  them at module scope and otherwise fail to LOAD on a fresh clone — which
  looks like a broken suite. It uses `||=`, so a real `server/.env` still wins.
  Don't remove it without re-checking a clean `npm test`.
- The auth memo (`server/lib/auth-cache.js`) holds **decrypted tokens** in
  process memory for 30s. It is invalidated at the single token-refresh choke
  point (`refreshTokensAndPersist`) and on account deletion. If you add another
  path that rotates or revokes tokens, it must call `invalidateCachedAuth` or
  users will be served a dead refresh token until the TTL expires.
- **There is a second token memo, with the same rule.** The rotation memo in
  `server/lib/soundcloud-client.js` (`rememberRotation`/`readRecentRotation`)
  holds the last refresh's **plaintext** pair for 60s, keyed by the refresh
  token that exchange spent, so a route's second SoundCloud call is not told
  its already-spent token means "revoked". Any path that rotates or destroys
  tokens must call `forgetRecentRotation` as well as `invalidateCachedAuth` —
  `disconnectUser` and `DELETE /api/auth/account` both do, and both are
  asserted through the route. TTL is `SC_ROTATION_MEMO_TTL_MS`.
- **Every SoundCloud call must run inside a token context.** `authenticateUser`
  opens one with `runWithTokenContext`; anything running from a timer has to
  open its own (`growth-scheduler.js` does). Without it a 401 refresh has no
  `userId`, so the rotated pair cannot be stored — and the row is left holding
  a token SoundCloud has already spent, which the revocation classifier then
  correctly reads as a revocation on the user's next request and deletes their
  tokens for. `_refreshAndPersistNow` now **refuses** a context-free exchange
  rather than rotating and discarding, so this fails loudly; do not "fix" that
  by removing the guard. Grep old production logs for
  `Token refresh completed without user context` — every hit is a user who was
  stranded by this on `main`.
- Snapshot invalidation marks rows **stale** rather than deleting them, and a
  stale snapshot is still served while it refreshes. If you add a mutation that
  changes likes/playlists/followings/followers/reposts, route its invalidation
  through `invalidateUserCollections` (not `invalidateUserNamespaces`) or the
  Postgres tier will keep serving pre-mutation data for up to its TTL.
- `library_cache_*` are NOT `library_snapshots`. The latter belongs to the
  AI-library-chat branch and stores a projected shape. Do not merge them.
- **PR #29 logs every user out once on deploy.** Legacy session cookies have no
  `iat` and are treated as expired. Expected, one-time, no data loss — but it
  will look like an outage if you forget.
- `prisma db push` from ANY branch syncs prod to that branch's schema and will
  DROP tables not present in it. Prod has cross-branch tables (AI chat +
  library indexing); main's schema declares them so push is safe. Any other
  branch doing db push without those models would drop ~2,350 rows.
- Growth engagement job registry and the resolve cache are in-memory
  (single-instance assumption). A second backend instance forks both.
- Jest fake-timer tests in tests/soundcloud-client.test.js must use
  `advanceTimersByTimeAsync` and attach `.rejects` handlers BEFORE advancing —
  `fetchWithTimeout` adds a microtask hop that broke the old tick-counted flushes.
- `next.config.js` rewrites/headers warnings under `output: export` are
  pre-existing and expected (dev-only rewrites).
- Landing gradient text uses `.text-gradient` — do not lighten end stops
  past #ff8a3d; earlier #ffd28f failed contrast on the cream background.
- `frontend-UI` logo assets have spaces in filenames ("/sc toolkit
  transparent .png") — referenced verbatim in code; renaming breaks pages.
- The deploy workflow runs `npm test` on every push to `main` and a failure
  blocks the deploy. Server lint, `tsc`, `next lint` and `npm run contrast`
  run in the PR "Verify" check (`scripts/check.sh`), which is a required,
  strict check on `main`, admins included (read from the branch protection
  on 2026-12-25). The build and `npm run test:e2e` run nowhere automatically. A
  docs-only push skips the deploy workflow, so it is never "verified by CI".
- Survey localStorage keys are namespaced by `SURVEY_CAMPAIGN_ID`. Deploying a
  new survey while the old campaign id is still set in the environment means
  anyone who hit "Don't show again" on the previous survey never sees the new
  one. Bump or unset it with every survey swap.
- Additive schema changes go in as raw SQL against **Azure Postgres** (see
  `docs/sql/`; each file names the database and the command), generated with
  `prisma migrate diff` and then made re-runnable. Not Neon — Neon is the
  legacy database and nothing reads it. This sidesteps the `db push` drop
  hazard above entirely: SQL cannot drop what it does not mention. It does
  leave Prisma's migration history and the database out of step, which is
  inert while this project uses `db push` (no migration table) and would only
  matter on a switch to `prisma migrate`. Keep the generated form exactly —
  an `@updatedAt` column gets `TIMESTAMP(3) NOT NULL` with **no** default,
  and adding one makes a later diff report drift.
- Forced-choice + favourites-on-top is a known bias in the live vote: people
  who just want the modal gone click the top option, which is exactly what the
  result is meant to test. Read the top-two margin as soft. Randomising option
  order per user would fix it without giving up mandatory.
- **A deleted identifier passes Jest.** A removed `mergeBatchSize` passed
  `npm test` and would have broken every overflowing merge. `npm run
  lint:server` (no-undef, part of `npm run verify` and the PR check) now
  catches that; do not skip it on a server change.
- **The `access` default is from SoundCloud's spec, not yet seen live.** If
  `track_count` turns out to exclude blocked tracks, the all-access read comes
  back LONGER than `track_count` and the guard refuses every such playlist.
- **Read the Playwright summary for `failed`, not just `passed`.** Failing
  test names print *above* the `N passed` line. A `tail` that shows only the
  last lines of the summary can miss them; that is how #59 was first reported
  as "560 passed" with 4 failures. Check the exit code and grep for
  `^\s+[0-9]+ failed`.
- **`Select`'s third naming arm is satisfied only by Field's
  `data-field-labelled` render prop.** A bare `<Select id>` is a type error on
  purpose; do not "fix" it by loosening the union.
- **Upstream SoundCloud errors now carry `status`, so `status === 403` no
  longer means "not followed".** `assertFollowedUser` marks its refusal with
  `code: 'NOT_FOLLOWED'`; check the code, never the status. Any new
  `err.status`-based branch must assume the status may be SoundCloud's.
  `DELETE /api/playlists/:id` deliberately passes it through (#70).
- **Anything pinned to the bottom of an app page must offset by
  `--mobile-nav-h`**, or it lands under the tab bar. It is `0px` from `lg` up.
- **Cole's own browser window is below `lg` on tracktoolkit.com** (seen
  2026-10-08: mobile header, queue as the bottom bar). Anything that lives
  only in a `lg:` side column is invisible to him. Verify UI live at his
  width, not just at 1280.
- **This checkout is shared by concurrent sessions.** On 2026-10-08 another
  session switched the main checkout to `main` and pulled while this one was
  editing on a branch; one edited file was lost and the rest landed on the
  wrong base. Work in a worktree (`.worktrees/<branch>`, node_modules
  symlinked from the main checkout, `E2E_PORT` of your own) and leave the main
  checkout alone.
- **`window.open` always shows Chrome's window**, even for a tab of a hidden
  window, and that pulls Chrome in front of the app in use. Hypeddit's popup
  helper also calls `focus()` on the result.
- **Spotify's step needs its tab alive past 10 s.** With no `window.opener`,
  `/spotify_callback` writes `hypeChildWindow` to localStorage and the gate
  moves on from the `storage` event. A leftover identical value fires no event,
  so opening that callback by hand can stall the next gate: remove the key.
- **Do not trust `onCreated` for `openerTabId` on a tab from `tabs.create`.** It
  looks unset at that point (inferred from tabs never closing), and
  `test/fake-chrome.mjs` does not reproduce it, so tests passed with the bug.
- **Hypeddit starts its own download up to about 6 s after the unlock.** The
  worker waits up to 15 s before starting one, or each file saves twice.
- **The extension's saved email lives per extension ID.** The ID comes from the
  folder path, so loading another folder means an empty `hdEmail` and gates
  stopping at the first step.
- **Closing the lid interrupts gate downloads.** They need Resume in
  `chrome://downloads`, and a signed link lasted about 100 minutes. The queue
  reports a track done when its download starts, not when the file lands.
- **A secret link's `s-…` token is a credential.** It goes to SoundCloud only as
  `secret_token`; the clone description uses `stripSecretToken`. Never log the
  raw URL or put it in `OperationLog` metadata.
