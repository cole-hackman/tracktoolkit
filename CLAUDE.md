# CLAUDE.md — Track Toolkit Project Brief

## Project Overview

Track Toolkit (formerly SoundCloud Toolkit — SoundCloud's API Terms of Use forbid "SoundCloud" in an app's name or its domain) is a full-stack web application for SoundCloud power users who need bulk management capabilities the official platform doesn't provide. It solves the 500-track playlist limit with automatic playlist splitting, enables batch operations (bulk unlike, bulk unfollow, bulk repost removal, playlist merging), converts liked tracks or activity feeds into playlists, resolves SoundCloud URLs to structured metadata, and provides a playlist health checker. The backend acts as a secure OAuth2 proxy—all SoundCloud API calls flow through it so credentials never reach the browser.

---

## Ship policy (default from the 2026-11-10 audit; Cole to edit)

- May do without asking: commit and push to a feature branch, open a PR, and merge your own PR once the Verify check is green and the review is clean, then verify. Merging deploys (see CI/CD), so do the review before the merge, not after.
- Always stops for Cole, merge included: SQL or `docs/sql/` files, any App Service setting or Bicep file, retention code (`server/lib/retention.js`), sign-in and token code (`routes/auth.js`, `middleware/auth.js`, `lib/soundcloud-client.js` refresh path), and anything touching secrets. Existing stricter rules stay: SQL and settings happen before the merge, and nobody edits the main checkout (use `.worktrees/<branch>`).
- "Verified" means the live site, not a green run: wait for the Deploy run to succeed, then `curl -s https://tracktoolkit.com/health` must show `commit` equal to the merge commit on `main`, and the changed page or route must load on https://tracktoolkit.com. Write flows need Cole's account; say plainly which ones were not run live.
- A docs-only merge skips the deploy, so `/health` will not move; verified there means the merge commit is on `origin/main`.
- State file: `docs/internal/STATE.md` (60 lines or fewer, rewritten by `/handoff`); decisions older than the current work are in `docs/decisions.md`, history in `docs/log/`.

---

## Tech Stack — what the manifests don't say

The three `package.json` files (root, `server/`, `frontend-UI/`) are the
dependency list. What they do not tell you:

- Production database is **Azure Database for PostgreSQL Flexible Server**
  (`tracktoolkit-pg`, PG 17), since the 2026-09-20 cutover in
  `docs/internal/MIGRATION.md`. Neon is the legacy database, left intact as the
  rollback until decommission — nothing reads or writes it (it is unused, not
  set read-only).
- **Tailwind CSS 3.4** with `frontend-UI/tailwind.config.ts` — **not v4**. Colors
  are `hsl(var(--token))` against the tokens in `src/app/globals.css`; every
  pair the app relies on is checked by `npm run contrast`, which exits 1 below
  its threshold. Nothing runs it automatically — it is a manual pre-merge step,
  not part of `next build` and not in the deploy workflow.
- The frontend is a Next.js static export (`output: 'export'`,
  `trailingSlash: true`) built to `frontend-UI/out/` and served by the Express
  backend from one origin on **Azure App Service**.
  HTML is served `no-cache` (revalidated by ETag) and `/_next/static/` as
  immutable for a year (`cacheControlFor` in `server/lib/static-site.js`); it
  used to be one day for everything, which hid each deploy from returning
  visitors.
- The Playwright + axe e2e suite (`frontend-UI/e2e/`) runs against the built
  export at 1280/430/390/360, asserting zero serious or critical axe
  violations, no horizontal overflow, and the keyboard behaviour of the shared
  primitives.
- **No third-party scripts and no analytics.** No Google Analytics, no Vercel
  Analytics or Speed Insights, no tag manager, no widget CDN, no external font
  host. The CSP in `server/middleware/security.js` names no third-party script,
  style or font source (only SoundCloud and its two download CDNs,
  `*.sndcdn.com` and `*.cloudfront.net`, in `connectSrc` — the Downloads
  page fetches files from them to save under the track's name), and
  `tests/security-headers.test.js` fails if anything else is added

---

## Where things live that you would not guess

- `docs/internal/` — STATE.md (session state + decisions — read first),
  MIGRATION.md, ANALYSIS.md, DATA-COLLECTION.md, NOTES.md, TERMS-CHECK.md,
  DESIGN-SYSTEM.md (page structure, results, picker and search rules for
  every tool page) and TOOL-CONSOLIDATION.md.
- `server/routes/` is **seven** files, not one: `api.js`, `growth.js`,
  `admin.js`, `auth.js`, `feedback.js` (which also holds the retired rebrand
  vote), `stats.js` (the public README-badge figures) and `experiments.js`
  (the exposure route).
- `server/lib/flags.js` — the one place a feature flag or experiment is
  defined, and the pure decision for a user. `server/lib/experiments.js`
  records exposures and builds the readout. `docs/experiments/` holds each
  experiment's pre-registration and the staged-rollout runbook. See Flags &
  experiments under API Endpoints.
- `server/lib/pacing.js` — shared `sleep()` + `SC_WRITE_PACING_MS` (300ms), the
  single source for write pacing.
- `server/lib/auth-cache.js` — 30s memo of user + **decrypted** tokens (see
  Landmines in `docs/internal/STATE.md`).
- `frontend-UI/src/lib/support.ts` — `SUPPORT_EMAIL`, the one definition;
  never hardcode the address.
- `frontend-UI/src/lib/nav.ts` — the tool list behind the sidebar, the
  dashboard and the FAQ.
- Per-route metadata: every page is `"use client"`, so a **public** route's
  `<title>`/description/canonical go in a sibling server `layout.tsx`. Inside
  `(app)` (whose layout sets `noindex`), `usePageTitle` sets the title at
  runtime.
- `app/terms/page.tsx` — `GOVERNING_LAW_STATE` is a `"[STATE]"` placeholder
  Cole must fill.
- `components/AppErrorFallback.tsx` — "Something went wrong"; what the e2e
  crash guard looks for.
- The pre-cutover DigitalOcean and Vercel configs (`.do/app.yaml`,
  `vercel.json`) were removed on 2026-12-09. For a rollback, restore them from
  git history: `git show b05ec2f:vercel.json`, `git show b05ec2f:.do/app.yaml`.
- `tools/uptime-worker/` is a standalone Cloudflare Worker (uptime monitor for
  all five hostnames, Discord alerts), deployed by hand with wrangler, never by
  the GitHub workflow; its README is the operator reference.
- `docs/api.json` is SoundCloud's upstream spec, not this app's (see API
  Endpoints).

---

## Architecture

### Request Flow

One origin. Express serves the static export **and** `/api` from the same
Azure App Service instance, so there is no browser hop between a frontend host
and a backend host and no cross-site request in the picture.

The retired hostnames (`www.tracktoolkit.com`, `soundcloudtoolkit.com`,
`www.`, `api.`) are bound to the same app and 301/308 to the apex from
`server/middleware/legacy-redirect.js`.

### Authentication & Session Flow (OAuth2 + PKCE)

`server/routes/auth.js` (login/callback) and `authenticateUser` in
`server/middleware/auth.js` are the flow. What the code does not make obvious:
the session lifetime is enforced **inside the signed payload** (`iat` +
`SESSION_TTL_MS`, 7 days), so a stolen cookie cannot outlive it by ignoring the
cookie's own `maxAge`. Token refresh happens on a 401 inside
`soundcloud-client.js` — read Account lifecycle below before touching it.

**The post-login redirect target is allowlisted.** `/login` remembers where
the user came from in the short-lived `app_url` cookie (it exists for dev
ports, and the privacy page lists it), and `/callback` redirects to
`${app_url}/dashboard` or `${app_url}/login?error=…`. Origin, Referer and the
cookie are all client-controlled, so every write and every read goes through
`safeAppOrigin()`: the parsed origin survives only if it exactly equals
`APP_URL` or an entry of `APP_URLS` (trimmed, trailing slash dropped, never a
prefix match); anything else, including a forged cookie and the catch block,
lands on `APP_URL`. `post_login_path` is re-checked on the callback with
`safePostLoginPath`, which refuses `//`, `..` and any backslash (`/\evil`
reads as `//evil` in a browser). `tests/routes/auth-callback.test.js` pins
all four callback branches.

### Cookie Configuration

The cookie is **host-only**: `createSessionCookieOptions()` in
`server/lib/session.js` sets no `domain`, so it is scoped to
`tracktoolkit.com` and nothing else.

Production runs `SameSite=Lax`, set explicitly through
`SESSION_COOKIE_SAMESITE=lax`. It can, because the frontend and the API are
one origin — there is no cross-site request to carry the cookie on. The code
still defaults to `none` when the variable is unset, which is the split-host
value the app shipped with before the Azure cutover; the deployment sets `lax`
rather than relying on that default, so the value is visible in
`infra/main.cutover.bicepparam` instead of implied.

### CSRF & Origin Enforcement

`SameSite=Lax` is now the first line of defence, but it is not treated as the
only one — the value is an environment variable, and the two layers below were
built when it was `None`. Both stay:

1. **`rejectUntrustedOrigin`** (`server/middleware/security.js`, mounted on `/api`
   in `server/index.js`) rejects `POST`/`PUT`/`PATCH`/`DELETE` whose `Origin`
   header is present and not in the allowlist. Requests with no `Origin`
   (same-origin navigations, curl, server-to-server) pass.
2. **`express.json()` is deliberately the only body parser.** A cross-site HTML
   form posts `urlencoded`/`text-plain` with no preflight; those parse to an
   empty `req.body`, so every mutating route's validator fails closed. **Do not
   add `express.urlencoded()`** without revisiting `docs/SECURITY.md`.

Ahead of both, `createCorsPolicy` (`server/middleware/cors-policy.js`, mounted in
`server/index.js` before every route) answers **403** `{ error: 'Origin
not allowed' }` to any request, any method, whose `Origin` is present and not
allowed. It used to hand `cors` an Error, which became a 500 and an
"Unhandled error" log line per foreign probe.

Regression tests: `tests/routes/origin.test.js`, `tests/routes/feedback-authz.test.js`,
`tests/routes/cors-policy.test.js`.

Known limitation: there is no server-side session revocation list. Logout clears
the cookie, but a previously exfiltrated cookie stays valid until its `iat` TTL
expires.

---

## Data Model

The schema (`prisma/schema.prisma`) has **19 models**, not two:

| Model | Purpose |
|-------|---------|
| `User` | One row per SoundCloud account that has logged in |
| `Token` | AES-256-GCM-encrypted access + refresh token pair (one per user) |
| `OperationLog` | Per-operation analytics record — action, status, duration, track/playlist ids |
| `Track` / `Playlist` | Harvested music catalog (populated opportunistically from resolved/browsed content) |
| `GrowthAction` | Follow/like actions taken by the growth suite, plus follow-back outcomes |
| `Feedback` | In-app feedback form submissions — login-required, stored only here (no email, no webhook). `messageHash` (sha256 of the normalized message) backs a 24-hour per-user duplicate check; `status` is `new\|seen\|done\|spam` and `adminNote` is admin-only |
| `ExperimentExposure` | One row per (user, experiment): the arm the account was assigned, written the first time it could see a difference. `@@unique([userId, experimentKey])` is what makes it once-only. Kept while the account exists and deleted with it, like `OperationLog`; in the export |
| `RebrandVote` | Rebrand name-vote responses — the vote is closed, rows retained read-only (`@@unique([userId, campaignId])`) |
| `BetaSignup` | The retired SongSwipe beta survey — retained read-only for history |
| `SurveyResponse` | The retired monetization survey — retained read-only for history |
| `chat_conversations` / `chat_messages` | AI library chat (owned by `feature/ai-library-chat`; declared here so `prisma db push` does not drop them) |
| `indexed_likes` / `indexed_playlist_tracks` / `library_snapshots` | Library indexing for that same feature — same db-push caveat |
| `LibraryCachePage` / `LibraryCacheState` | Persistent tier of the library cache — one row per 200-item page plus a sync-state row. **Not** the same thing as `library_snapshots` above |
| `Metric` | Counters that must outlive the rows they were computed from. `lifetime_registered_users` and `lifetime_tracks_processed`, each a running total with its own cursor (`…_through`, the createdAt counted up to), all written at the start of every retention run — before any delete in that run. Deliberately **not** per-user, so it is absent from the deletion cascade by design. `lifetime_distinct_users` is the retired predecessor (people who ran an operation); nothing reads it. `experiment_enrolled:<experiment>:<variant>` is the exception to "written by the retention job": `resolveExposure` adds one in the same transaction as each exposure row, so the readout can show how many enrolled accounts have since been deleted |

`User.lastLoginAt` (stamped by the OAuth callback on every login; null on rows
predating the column, which fall back to `updatedAt`) drives the dormant-account
purge. `User.disconnectedAt` is set by `POST /api/auth/disconnect` or by
revocation detection and cleared on the next successful login. Both are indexed
so the daily retention sweep is a range scan rather than a full table scan.
Additive SQL: `docs/sql/2026-09-account-lifecycle.sql` (**not applied**).

---

## API Endpoints

The authoritative list is the source: `grep -n "router\." server/routes/*.js`.
Everything is under `/api/`, and everything except `/health`, `/` and the auth
redirects runs `authenticateUser`. What follows is only what the route code
does not make obvious.

### Public stats (`routes/stats.js`)

`GET /api/stats/public` is unauthenticated and serves the README badges
(shields.io dynamic-JSON badges): `lifetimeUsers` (every account ever
registered), `tracksProcessed`,
`updatedAt` and a `formatted` copy of both with thousands separators. It only
reads the `metrics` table — two primary-key rows, `Cache-Control: public,
max-age=3600` — so the figures move once a day, when the retention job writes
them. A counter not written yet is `null`, never 0. Anything added to this
response is published, so keep it to all-time aggregates.

**The landing page reads it too** (`frontend-UI/src/lib/public-stats.ts`):
the static HTML carries `PUBLIC_STATS_SNAPSHOT` (crawlers, no JavaScript) and
the page swaps in the live figures after load, field by field, keeping the
snapshot for a `null`, a failed request or a malformed body. Labels round
**down** ("4,900+", "3.3 million+"), never up. Refresh the snapshot when it
falls far behind; `e2e/home-stats-faq.spec.ts` covers both paths.

**The admin console's all-time tiles read these same two rows**
(`/api/admin/stats`: `totalUsers` always, `tracksProcessed` when
`period=all`), so the README and the dashboard cannot disagree.
`tests/routes/admin-stats-lifetime.test.js` pins that. Before the retention
job's first run they fall back to the live count and sum. A bounded period
still sums live rows. The README once showed 3,425 users against the
dashboard's 4,736 because the badge counted people who had run an operation
and the dashboard counted accounts; do not reintroduce a second definition.

Both totals are running sums, not high-water marks: a live count or sum falls
when accounts are deleted (their `operation_logs` cascade with them) and
`max()` would freeze on the day the first one went. Each run adds only the rows
created since the metric's cursor (stopping 5 minutes behind now) and writes
total and cursor in one transaction (`accumulateSince` in `lib/retention.js`).

### Auth

`POST /api/auth/disconnect` takes **no body**, so the empty-body fail-closed
CSRF layer has nothing to act on — `rejectUntrustedOrigin` is the whole guard.
`tests/routes/account-deletion.test.js` asserts a cross-site POST gets 403.

### Flags & experiments (`lib/flags.js`, `lib/experiments.js`, `routes/experiments.js`)

First-party, no SDK, no third-party script. A flag is one entry in `FLAGS`
(`server/lib/flags.js`): `rollout` (a feature released in stages) or
`experiment` (a rollout plus a variant split, eligibility and an exposure
row). Everything ships at 0%.

- **Assignment** is `sha256("<flag>:<SoundCloud id>")` mod 100, so it is the
  same on every request and deploy, and raising the percent only adds
  accounts. The variant uses a second hash (`"<flag>:variant:<id>"`); with one
  hash a 10% rollout would put everyone in the first variant. The unit is the
  SoundCloud id, not the `users` row: delete and re-register and you keep
  your arm. **Changing a key, or an experiment's variants or weights,
  reassigns everybody** — make a new flag instead.
- **Configuration is App Service settings read on every evaluation**
  (`FLAG_<KEY>_PERCENT`, `_START`, `_END`, `FLAGS_KILL`,
  `EXPERIMENT_EXCLUDE_IDS`; see Environment Variables). No deploy, and no
  database read on the request path. **Every misread fails towards off**: a
  bad percent is 0, a bad start is no start, a bad end closes enrolment
  (impossible dates such as February 30th are refused, not rolled over), an
  `EXPERIMENT_EXCLUDE_IDS` entry that is not an id stops every experiment
  enrolling, and a `FLAGS_KILL` entry that names no flag kills them all. Each is reported in
  the boot log (`[flags] …`) and the admin console.
- **Admins** are never enrolled in an experiment, and have a rollout flag at
  any percent including 0 (the internal stage). A kill beats both.
- `/api/auth/me` returns `flags` (rollout flags this account has) and
  `experiments` (keys worth asking about). Both are a pure decision and both
  are empty at 0%, so an unflagged user makes no extra request.
- `POST /api/experiments/exposure` — `authenticateUser,
  validateExperimentExposure`, body `{ key }`. The page calls it when it is
  about to render the part that differs and renders the arm it is told; the
  first call for an eligible account writes the exposure. A new exposure
  needs: flag on for the account, within 7 days of first login
  (`users."createdAt"`), and no successful write yet (`WRITE_ACTIONS`).
  Anyone else, and any failure, is control with nothing written. The row and
  the arm's `metrics` counter go in one transaction; a `P2002` from a racing
  request reads the row that won.
- **Why a table and not an operation-log action:** `logOperation` is
  fire-and-forget with no uniqueness, so it cannot guarantee once-per-user or
  that a user who saw the variant is in the data, and an `exposure:*` action
  would have to be excluded by hand from every aggregate over
  `operation_logs`, which is also where the metric comes from.
- **Retention:** exposure rows cascade with the user and nothing ages them
  out. The 6-day disconnect sweep can delete an enrolled account inside its
  7-day window; the per-arm counter is how the readout shows that.
- `GET /api/admin/experiments` lists every flag with the configuration the
  process is running; `GET /api/admin/experiments/:key/readout` gives, per
  arm, enrolled / window complete / activated / rate and the guardrails. The
  test between arms is `null` until the readout is `final`: a valid END has
  passed, END + 7 days has passed (an account first seen just before END can
  be enrolled until then), and every window has closed. A run that ended any
  other way (a kill, percent 0, settings gone) is `stopped` and never shows
  a test. The same numbers come from the `-- name:
  readout` SQL in the experiment's document;
  `tests/routes/experiment-readout.integration.test.js` runs both on a real
  Postgres (`TT_TEST_DATABASE_URL`, `--runInBand` if the downloads
  integration suite runs too) and `tests/experiment-docs.test.js` fails if
  the document's action list drifts from `WRITE_ACTIONS`.
- **Staged rollouts halt by hand.** There is no background error monitor, so
  nothing turns a flag off automatically; a rollout flag's `guard` makes the
  console print its actions' error rate against a threshold
  (`rolloutGate`). `docs/experiments/staged-rollout-runbook.md`.
- The first experiment is `guided-first-run` (the dashboard's "Start here"
  panel, `components/FirstRunGuide.tsx`; `/dashboard/?first-run=preview`
  shows it to an admin without enrolling them). Its steps name controls on
  three tool pages; `e2e/first-run.spec.ts` checks those labels still exist.

### Playlist covers (`GET /api/playlists/covers`)

A playlist with no artwork of its own is drawn as a 2x2 grid of its first four
tracks' artwork (`components/playlists/PlaylistCover.tsx`, used by
`PlaylistPicker`, `PlaylistChooser` and Combine's selected list; one to three
tracks show the first alone, none keeps the owner's avatar). The list
(`/me/playlists?show_tracks=false`) carries no tracks, so the tiles are a
second read, and it is lazy and bounded on purpose: `authenticateUser,
validatePlaylistCovers, playlistCoversLimiter` (120/hour per user), ≤20 ids
per call, only ids in the caller's own cached list, only those without
`artwork_url`, one `/playlists/{id}/tracks?linked_partitioning=true&limit=4`
each at `SC_READ_CONCURRENCY`, with no 429 retries: the first 429 stops the
remaining reads (`rateLimited`, and the unread ids come back in `failed`).
Covers are remembered for 15 minutes as **one** `requestCache` entry per user
(that cache is capped for everybody), and `invalidatePlaylistState` clears
them. The page asks only for covers that have been on screen, observes inside
the picker's own scroller, and batches the asks until they pause
(`lib/playlist-covers.ts`); a `failed` id is not cached, so it asks again. **Do not move this into `loadCachedPlaylists`**:
that is the per-playlist fan-out its comment describes. `limit` is not in
SoundCloud's spec for that path; the client cuts the response to four as well.
`tests/routes/playlist-covers.test.js`, `e2e/playlist-cover.spec.ts`.

### Set → Playlist (`/set-to-playlist`)

Paste a DJ set's tracklist, get one SoundCloud playlist in set order with the
tracklist as its description. **1001Tracklists is never fetched** — it
captchas server requests (see Landmines in `docs/internal/STATE.md`) — so the
user pastes what their browser shows. `frontend-UI/src/lib/setlist.ts` parses
that text (1001TL's select-and-copy output, with labels glued onto titles, or
plain "Artist - Title" lines, or SoundCloud links) and ranks search results
with `library-match.ts`; `e2e/setlist.unit.spec.ts` pins it against the copied
text of two real sets in `e2e/fixtures/setlists/`.

- `POST /api/setlists/match` — `authenticateUser, validateSetlistMatch,
  libraryReadRateLimiter`: ≤25 lines per call, each a `query` (search, 5
  candidates) or a `url` (resolve). A failing line carries its own `error`.
- `POST /api/setlists/playlist` — `authenticateUser, validateSetlistPlaylist,
  heavyOperationRateLimiter`: `{ title, sourceUrl?, tracks: [{ id, label }] }`.
  Dedupes by id (first position wins), re-reads every id with
  `getTracksByIds` (default access, so blocked tracks are reported as
  `missing`), builds the description from the survivors only
  (`buildSetlistDescription` in `server/lib/setlist.js`), then
  `createPlaylistFromTrackIds`. Over `SC_PLAYLIST_DESCRIPTION_MAX` (4000,
  unverified — SoundCloud's spec documents no limit) the description keeps
  whole lines and ends "…and N more", and `descriptionOmitted` says so.

Validators run **before** the limiters on both, and labels/titles are plain
text (`stripControlChars`, never `.escape()`). Only a confident, fully
playable match is pre-selected; a preview or another version waits for the
user, and every line that is not added is listed with its reason.

### Downloads

`GET /api/proxy-download` (one click, any user) and `POST /api/downloads/links`
(the queue: `authenticateUser, requireCanDownload, validateDownloadLinks,
downloadLinksLimiter` — ≤10 URLs per call, 60 calls/hour **per user**, paced
at `SC_WRITE_PACING_MS`, stops at the first 429 and returns the rest as
`rate_limited`). Both accept only SoundCloud's own track download URL —
numeric or `soundcloud:tracks:N` form (`isAllowedDownloadUrl`) — and hand back
a CDN link from the redirect allowlist; the server never touches the file.
`getDownloadLink` is the one SoundCloud call outside `scRequest()` (it needs
`redirect: 'manual'`). What a track's download situation *is* (direct / free
gate / store / pre-order / none) is decided only by
`frontend-UI/src/lib/download-status.ts`.

`GET /api/downloads/history` (`authenticateUser, adminAuth` — admin only by
decision) answers "have I already downloaded this?" **without a table of its
own**: it unnests `metadata.trackIds` from the caller's successful
`proxy-download` / `download-links` OperationLog rows. Two consequences: it
records that a download was *started*, not that the file is on disk, and it
lasts as long as the account's OperationLog rows, which are not aged out.

**Chrome's "download multiple files" prompt** holds every automatic download
after a page's first one until the user clicks Allow in the tab — a prompt the
page cannot see. So, until a browser has confirmed once
(`track-toolkit-multi-download-ok` in localStorage), the queue fetches links
only up to the second file and stops on "Did X save?" (`check` in
`lib/download-queue.ts`). Without that, a run silently saved one file and
reported them all as started (found verifying #65 live). It also depends on
`download-links` logging **only the tracks that got a link** — log a failed
track there and it shows up as downloaded.

**Folder mode (the default in Chromium) sidesteps all of the above.** With
`window.showDirectoryPicker` present and the "Save into a folder" box ticked
(`track-toolkit-download-folder`, `"0"` = off), "Download all" asks for a
folder once and the page then `fetch`es each CDN link itself and writes it
through the File System Access API (`lib/download-folder.ts`) as
`Artist - Title.ext` (`lib/download-file-name.ts`: the extension is sniffed
from the first bytes — RIFF/WAVE, ID3 or an MPEG frame sync, fLaC, FORM/AIFF,
ftyp, OggS — before the headers are trusted, because the CDN says
`octet-stream` and names the file after the artist's upload). Writes are
not downloads, so Chrome never shows its multiple-files prompt and the
check never fires; the queue reports `saved`, not `started`, and shows the
name used. SoundCloud's CDN is CORS-open (verified live 2026-10-08, which is
what makes this possible) and the CSP `connectSrc` lists both CDN hosts.
The directory handle lives in memory only, so after a reload Resume asks for
the folder again. Links are fetched **one per call**, just before their file
(`FOLDER_BATCH_SIZE = 1`): a signed CloudFront link stops working about 90 s
after it is issued (measured 2026-11-03) and a wav takes 2–3 minutes, so at
five per call only the first of each batch saved and the rest 403'd. A save
that fails deletes the empty file `getFileHandle({ create: true })` made, and
an empty file already there (a reload mid-save) is written over rather than
saved beside as `(2)`. "Retry failed" puts failed tracks back in line;
Resume alone does not. The history still records
"a link was fetched", not "the file is on disk" — a failed save is still
"downloaded" there. Without the API (Firefox, Safari) or with the box
unticked, the helper-tab flow below is unchanged.

**The check has to be where the user is looking, and it blocks a restart.**
Its first version was a card inside the queue panel — the side column on
`lg`, a grey "check needed" bar below it — and live it was never answered:
Cole pressed "Download all" again, `enqueue` replaced the queue and forgot
the check, and three runs in a row stopped at two files
(`track-toolkit-multi-download-ok` never set). Now the question is a
`Dialog` on every width (`DownloadCheckDialog`), it is painted into the
helper tab too with working buttons (the first time, Chrome's prompt appears
*there* and that tab has focus), and both the reducer (`enqueue` while
`check` is set returns the state unchanged) and `begin` refuse a new queue
until it is answered — "Download all" re-opens the question instead.

**Row checkboxes are the everyday way to pick downloads.** For
`canDownload` accounts, every row in the normal list with an automatic
download (SoundCloud's own, or a supported gate) has a checkbox, and a sticky
"Download N selected" bar sends the ticked gates to the extension and the
ticked direct downloads to the queue. Droploud and Cobrand gates get
checkboxes too, but only when the extension reports support for that site in
`localStorage['sc-toolkit-ext-gates']` (a comma-separated list such as
`hypeddit,droploud,cobrand`); Hypeddit does not depend on it. The checkboxes,
the bar and Auto-Download all use the one `isGatePick` test, and a Cobrand
link counts as a gate only when its button or the track's title says "free"
(`download-status.ts`). A gate on any other site gets no checkbox. Before any
send that contains a Droploud or Cobrand gate, a confirmation says what those
gates will do from the person's own accounts; Cancel sends nothing, direct
downloads in the same selection included. The queue items are
`{ id, title, artist, site, gateUrl, hypedditUrl? }` (`lib/gate-queue.ts`),
and the Hypeddit export for the local runner stays Hypeddit-only and
unchanged.

**Gate downloads are logged from the page, because the extension never calls
the server.** The extension already tells the page, per track, how each gate
ended (progress v2: `{ runId, items: [{ id, site, status, reason?, actions? }] }`,
the `sc-toolkit-progress-update` event, kept in `sc-toolkit-hypeddit-progress`).
`GateUsageReporter` (mounted by `(app)/AppGroupLayout`, so it works on any app
page and in a tab opened after the run) forwards the finished ones — `done` and
`failed` only — to `POST /api/downloads/gate-results` (`authenticateUser,
requireCanDownload, validateGateResults, gateResultsLimiter`, ≤50 per call,
120/hour per user). One `OperationLog` row per outcome,
`action: 'gate-download'`, track id in `metadata.trackIds`, and
`{ runId, site, via: 'extension', title?, artist?, reason?, actions? }` beside
it; `failed` is status `error` with `errorCode: 'GATE_FAILED'`. `done` is the
extension's meaning: Chrome reported the file complete. A repeat of the same
(user, run, track, outcome) is skipped server-side (JSON-path lookup on
`metadata.runId`) and client-side (`track-toolkit-gate-reported`), and a
failure followed by a retry's success logs both. Pure logic is in
`frontend-UI/src/lib/gate-usage.ts`, constants in `server/lib/gate-results.js`.
**A gate only reaches the server if the person has a Track Toolkit tab open
during the run or opens one before the next run replaces the extension's
stored results**; an older extension that sends no per-track items reports
nothing. Because `trackIds` is set, the catalog's touch counts and the
`action=gate-download` filter pick these rows up with no extra work.

### Sort Likes (`/sort-likes`)

**Admin-only for now (Cole, 2026-11-16).** Reachable by URL only: it is not
in `NAV`, the dashboard's `FEATURES`, `TOOL_RANKING` or the recent-tools
slugs. All three routes run `authenticateUser, adminAuth` first, and the page
mounts the tool (and every request it makes) only when `/api/auth/me` says
`isAdmin`; anyone else gets "Not available". To open it to everyone, add it
back to those four lists and drop `adminAuth` from the routes.

Listen through your likes, mark each track for one or more destination
playlists (existing, or new by name with an optional note that becomes its
description), then commit once. **The session is localStorage only**
(`track-toolkit-sort-session-v1`, `lib/sort-session.ts`, decision
2026-11-16): one browser, nothing written to SoundCloud before the commit, a
half-finished session is there on return. Pure logic (reducer, undo, filters,
label suggestions, commit planning) is in `lib/sort-session.ts` and pinned by
`e2e/sort-session.unit.spec.ts`.

- `POST /api/sort/apply` — `authenticateUser, adminAuth, validateSortApply,
  sortCommitLimiter`: one destination per call, `{ playlistId }` or
  `{ title, description? }`, plus ≤2000 `trackIds`. Existing targets go
  through `readPlaylistForRewrite`, `assertAppendable` and
  `writeGrowingPrefix`; what does not fit under 500 goes into new playlists
  "<title> (2)", "(3)" (`planSortApply` in `lib/sort-likes.js`). Answers
  `filedTrackIds` — the only ids the client may unlike. A failure after some
  writes is 502 `PARTIAL_APPLY` carrying what was finished.
- `POST /api/sort/unlike` — same middleware shape, ≤100, paced at
  `SC_BULK_PACING_MS`, stops at the first 429 (rest `skipped`).
- `GET /api/tracks/:id/stream` — `adminAuth`, then `trackStreamLimiter` (600/h per user):
  `getStreamLink` reads `/tracks/{id}/streams`, prefers progressive mp3, then
  HLS, then the 30 s preview, and follows an api.soundcloud.com link's
  redirect to a CDN host (token only ever sent to `isAllowedStreamUrl`
  paths). **The `/streams` response shape is from SoundCloud's spec, not yet
  seen live.**
- **Multi-select is a mode** ("Select tracks" on the likes panel, off by
  default). Rows become `SelectableRow` checkboxes (`useListSelection`:
  shift-click ranges, "Select all shown"); the bulk bar marks/unmarks every
  selected track for a destination (all-or-nothing toggle), sends them to
  decide later, or clears their marks. With tracks selected, 1–9 and S act
  on the selection and Esc clears it. Each bulk action is **one undo step**
  (`group` on the history entries). The page keeps the visible list array
  stable while its tracks are unchanged, because a new array resets
  `useListSelection`'s shift-click anchor.
- **A track is unliked only if every destination it was marked for filed
  it.** The client freezes marks while a commit runs, records each
  destination's result in the session (a created playlist becomes an
  existing destination, so a retry appends instead of creating a second),
  and an interrupted commit offers Resume.
- Both limiters are per user (`createUserLimiter`) because one session is a
  dozen-plus calls; on the shared 20/h `heavyOperationRateLimiter` it would
  spend everyone's hour.
- **Two preview players, on purpose, until Cole picks one:** "own" (`<audio>`
  on the stream link; hls.js lazy-loaded for HLS outside Safari, worker off)
  and "embed" (the `w.soundcloud.com` iframe driven by postMessage, no
  api.js). The `/sort-likes` document alone gets `frame-src
  https://w.soundcloud.com` and `media-src 'self' https://*.sndcdn.com
  https://*.cloudfront.net blob:` (`isSortLikesPagePath` in
  `server/middleware/security.js`, pinned by
  `tests/routes/csp-sort-likes.test.js`). The waveform is SoundCloud's JSON
  (`waveform_url` with `.json`), CORS `*` from `wave.sndcdn.com`, under the
  existing `connect-src`.

### Growth & Discovery (`routes/growth.js`)

All `/growth/*` routes are `authenticateUser`; the write-heavy ones also carry
`heavyOperationRateLimiter`. Follow caps are enforced server-side (50/24h +
30-minute session cooldown) regardless of what the client requests.

**The caps follow the SoundCloud account, not the `User` row.**
`GrowthAction` rows are keyed by `User.id` and cascade away with the account,
and the next login makes a new `User.id`, so counting the table alone let
"delete account, log in again" reset both limits. `getGrowthBudget(prisma,
userId, soundcloudId)` also reads an in-memory ledger in `growth-engine.js`
(`soundcloudId → timestamps`, pruned to 24 h on every read and write):
`used24h` is the larger of the two counts and the cooldown runs from the later
of the two last actions. A follow is recorded the moment SoundCloud accepts
it, **before** the `growthAction.create`, so a follow whose row write fails
still counts; a session start and a like start the cooldown only. Both routes
(`/growth/limits`, `/growth/engage`) and `startEngagementJob` take
`req.user.soundcloudId`. Two limits, both deliberate: the ledger **resets on
restart** and is per-process (sound only because the app is pinned to one
worker), and the durable alternative — a table keyed by an HMAC of the
SoundCloud id, purged after 24 h — was skipped for privacy, because it would
keep a per-account database record past account deletion. The ledger outlives
deletion too, but only in memory, for at most a day, and only this check reads
it. `tests/routes/growth-limits.test.js` pins delete → re-login → 429.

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

**Genre focus** (`genre` on `POST /growth/discover`, one of
`GENRE_FOCUS_SLUGS` in `server/lib/genres.js`; the client list is
`frontend-UI/src/lib/genres.ts` and `tests/genre-list-parity.test.js` fails if
they drift). The 28 options are the families of the genre taxonomy in
`server/lib/genre-taxonomy.json` (about 200 labels and their aliases, plain
data edited by hand); `server/lib/genre-canon.js` reads it, and
`tests/genre-canon.test.js` runs about 4,000 reference cases against it.
SoundCloud users have no genre field, so a candidate's genre is
only known after its `/users/:id/tracks` lookup. A focus therefore widens that
lookup from `limit` (default 50) to the top `GENRE_FOCUS_LOOKUP_MAX` (150)
candidates, keeps those whose recent `genre`/`tag_list` mention the family
(`genreFamilies`: a label or alias as whole words, so `deep-house` and
`Dance - House` match `house` while `housewife` and `witch house` do not;
every item of a list counts, and a compound such as `indie pop` counts for
both `indie` and `pop`), and returns the top `limit`. Candidates whose genre could not be established
are **excluded and counted**, never guessed. `stats` separates `genreChecked`
(lookups attempted), `genreUnknown` (attempted, no usable genre: failed, no
tracks, no genre metadata) and `genreSkipped` (the deadline passed before the
lookup ran). `stats.lookupsSkipped` is the same skipped count with or without a
focus (with no focus, skipped candidates are still returned, with a neutral
genre score), and `stats.crawlPartial` reports a cut-short seed crawl
separately (`partial` is kept for compatibility).

Cost: up to +100 track calls per scan inside the same 45 s budget; it is still
one request against the shared 20/hour `heavyOperationRateLimiter` budget
(shared with merge, clone and every bulk write), and follow caps are unchanged.
With no focus the call count is identical to before. The chosen `genre` is
recorded in the `OperationLog` metadata. `genre` validates `.isString()` first
(array bypass).

### Feedback (`routes/feedback.js`)

The live in-app "Send feedback" form. Login-required by decision, so every row
is attributable — which is what lets the write path get away with a honeypot
and a per-user limiter instead of a captcha. Storage is Postgres and nothing
else: no email delivery, no webhook, no third-party widget.

Not to be confused with the retired rebrand name vote, which lives in the same
route file under `/survey` and is documented further down.

**Middleware order is load-bearing**:
`authenticateUser, validateFeedback, feedbackHourlyLimiter, feedbackDailyLimiter, handler`.
The validator runs **before** the limiters, for the same reason
`validateRebrandVote` runs before the closed-campaign gate: a cross-site
form-encoded post parses to an empty `req.body` under `express.json()` and
dies at the validator with a 400. Putting the limiters first would also let a
forged request burn a real user's feedback budget.
`tests/routes/feedback.test.js` asserts that order directly.

`feedbackHourlyLimiter` (5/hour) and `feedbackDailyLimiter` (20/24h) are the
only **per-user** limiters in `rateLimiter.js` — every other tier is per-IP.
They are built by `createUserLimiter()`, which keys on `req.user.id` and only
falls back to `req.ip`. That fallback is unreachable behind `authenticateUser`;
it exists so the key is never `undefined`. Mount one of these in *front* of
`authenticateUser` and it silently becomes a per-IP limiter again.

The honeypot answers **202**, not 400, so automation cannot learn which field
gave it away, and its counter is `logger.debug` (a no-op outside development)
so spam cannot fill the log in place of the table. The `message` and `email`
never appear in any log line.

Three details in `validateFeedback` that look incidental and are not:

- `page` and `email` use `optional({ nullable: true, checkFalsy: true })`, so
  an empty string means **absent**, not malformed. The form posts `''` for an
  input the user never touched; without `checkFalsy` that rejected an
  otherwise valid submission, and the route stores `null`.
- `message` runs `stripControlChars` as a `customSanitizer` **before**
  `.isLength({ min: 10 })`. Measuring first would let ten control characters
  satisfy the minimum and then collapse to an empty stored message. The route
  strips again as belt-and-braces; the function is idempotent and exported
  from `validation.js` so there is one definition, not two that drift.
- Every field leads with `.isString()`, including `type` and `email` where it
  looks redundant. express-validator 7 applies a validator **element-wise to
  an array**, so `{ type: ['bug'] }` satisfies `.isIn()` and
  `{ email: ['a@b.co'] }` satisfies `.isEmail()`; both then reach Prisma as
  arrays and 500. `.isString()` checks the value as a whole and is the only
  thing that closes that door.

### Admin (`routes/admin.js`)

Every admin route runs `authenticateUser` **then** `adminAuth`. `adminAuth`
fails closed: an unset or empty `ADMIN_IDS` 403s everyone.
`tests/routes/admin-auth.test.js` asserts both the boundary and that no route
is registered without the pair.

`/catalog/tracks` also accepts `access=not_playable` (blocked ∪ preview ∪ gone),
sorts on `duration`, `firstSeen` and `lastSeen`, and `format=csv` (the
current filter set, up to 10,000 rows, no COUNT query). The CSV writer and
the day-filling helpers (`periodDayCount`, `fillDays`) are shared by
`/daily` and `/catalog/daily`. `tests/routes/admin-catalog.test.js` covers
the re-resolve guards, the CSV contract and its formula guard.

**The Catalog listings do not run the plain SQL any more, and they cache.**
`server/lib/catalog-reads.js` answers summary, tracks (without an action
filter) and artists through faster shapes: table-wide figures computed one
query at a time and cached 10 min (stale up to 1 h, refreshed in the
background), touch-sorted track pages built from the touched rows first,
column-sorted pages read from `tracks` alone with touch counts attached
through the GIN index, and the default Artists sort ranked from touches
first. Every listing is cached 2 min (stale up to 30) by its exact
parameters, concurrent identical requests share one query, and
re-resolve clears both caches. CSV exports and `action=` keep the plain
query. Before, opening Catalog ran about ten multi-second queries at once
and filled the ten-connection pool. `tests/routes/catalog-reads.integration.test.js`
compares every sort, order, filter, period and page with the plain SQL on a
real Postgres (`TT_TEST_DATABASE_URL`); run it after touching either.

**`/feedback/*` and `/feedback-items*` are different tables.** `/feedback/*`
is the retired SongSwipe beta survey (`BetaSignup`); `/feedback-items*` is the
live in-app feedback form (`Feedback`). The path spelling is the only thing
keeping them apart, so do not "tidy" one into the other.

**Every CSV export guards the start of each cell against formula injection.** Track titles, artist
names, feedback messages and admin notes are other people's text, and Excel /
Sheets / LibreOffice execute a cell that opens with `=`, `+`, `-`, `@`, tab,
CR or LF — so a title reading `=HYPERLINK("http://evil...")` would fire when an
admin opens the export. On the server every admin CSV (catalog tracks,
playlists and artists, downloads tracks, `feedback/beta-emails`,
`/feedback-items.csv`) goes through `sendCsv` → `csvCell` in
`routes/admin.js`; do not add a CSV route with its own escape. A **string**
that a spreadsheet could read as a formula gets a leading apostrophe, and
`\r` is in the quote-trigger class so a lone carriage return cannot split one
row into two. Numbers and bigints are never prefixed: they cannot carry a
formula, and `'-1` would stop a negative count sorting as a number. In the
browser the same rule is `csvEscape` in `frontend-UI/src/lib/csv.ts`, the one
definition behind `downloadCsv`, the Export tool's `escapeCsvCell`
(`lib/export.ts`) and the resolver's CSV (`resolvedRowsToCsv` in
`lib/resolver/csv.ts`).

"Could read as a formula" is one pattern, `CSV_FORMULA_PREFIX_RE`, written
out in both files and held identical by `tests/csv-guard-parity.test.js`. It
matches a leading tab, CR or LF, and otherwise skips what a spreadsheet does
not show or may trim (spaces of any width, control characters, the common
zero-width and direction marks, a stray BOM) and then looks for `=`, `+`, `-`, `@` or their
full-width forms `＝ ＋ － ＠`. The reasons: OWASP's list names the line feed and
the full-width forms ("may be interpreted as formulas in some locales");
Google's TRIM help says "Google Sheets trims text input into cells by
default"; LibreOffice's CSV import has a "Trim spaces" option. Whether Excel
or a Sheets *import* evaluates ` =1+1` is not established by any
documentation found, so the leading-space case is defence in depth, not a
known exploit. The value is never changed, only prefixed, and a trigger that
is not the first visible character (`a=b`, `re-edit`, `x@y.z`,
`Artist - Title`) is left alone. Not covered: OWASP notes Excel may drop the
apostrophe when a CSV is saved and reopened, and suggests a tab prefix
instead, which would put a tab in the data. Nor is a reader that splits on
semicolons: `a;=1+1` is one safe cell in a comma file, but split on `;` its
middle starts with `=` (shown with a CSV parser; not tried in Excel with a
semicolon list separator). Rarer invisible characters (U+061C, variation
selectors, tag characters) and other compatibility forms of the operators are
not matched either. Tests:
`tests/routes/admin-catalog.test.js`,
`tests/routes/admin-csv-adversarial.test.js`,
`tests/routes/admin-feedback.test.js`,
`frontend-UI/e2e/export-csv.unit.spec.ts`,
`frontend-UI/e2e/export-csv-adversarial.unit.spec.ts`,
`frontend-UI/e2e/resolver-csv.unit.spec.ts` and
`frontend-UI/e2e/link-resolver-export.spec.ts` (clicks Export CSV and reads
the saved file).

The `PATCH` writes `status` and `adminNote` and nothing else — no admin action
can rewrite what a user said. An empty patch is refused rather than issued as a
no-op write, because `updatedAt` is `@updatedAt` and would move anyway, making
the row look freshly triaged. The list filters accept only the enumerated
`status`/`type` values; anything else is dropped rather than passed to Prisma,
so a typo returns everything instead of nothing.

The three `/feedback/*` routes serve the retired SongSwipe beta survey. The
console's Archive view reads `/feedback/summary` and links the beta-emails CSV;
the response list is reachable by URL only.

### Admin console (`frontend-UI/src/components/admin/`)

`/admin` is a tabbed console, not one scrolling page: **Overview** (alert
strip, KPI tiles, activity trend, outcome bar, feature usage/reach, errors),
**Operations** (the searchable log with an inspector drawer), **Performance**
(the `readLatency` p95 ranking and write health), **Catalog**, **Feedback**
(the live in-app inbox) and **Archive** (closed rebrand vote, retired beta
survey), with **Downloads** and then **Experiments** between Catalog and
Feedback. The active view is the URL hash (`/admin#operations`); keys 1–8
switch views. Catalog has its own sub-views
in the hash (`#catalog/tracks|playlists|artists|health`): the touches
time-series, genre/access bars that filter, Tracks with optional
duration/first-seen/last-seen columns and CSV export, Playlists, the Artists
roll-up (not-playable share per artist), and Health — the blocked / preview /
gone / pending / not-found lists with the console's only write, **Re-resolve**
(`POST /api/admin/catalog/re-resolve`, ≤200 ids per click). An expanded
track row (and each Health row) can mount SoundCloud's embed player on
demand, one at a time; it is a plain iframe on `w.soundcloud.com`, no
token involved. The `frame-src` allowance for it is scoped to the `/admin`
document only: `securityHeaders` in `server/middleware/security.js`
serves a second helmet instance for `isAdminPagePath` and the base policy
(`frame-src 'none'`) everywhere else — `tests/routes/csp-admin-frame.test.js`
pins that. Each view fetches only what it
needs through the hooks in `queries.ts` (react-query; live views re-poll every
30 s while the tab is visible and keep stale data on screen while refetching —
never a skeleton flash). Archive queries are all-time and never poll.

**Downloads is the console's usage view for the Downloads tool**
(`views/DownloadsView.tsx`, `/api/admin/downloads/summary|tracks|events`). It
reads one normalised event stream built in `downloadEventsCte` (admin.js):
`proxy-download` (one click) and `download-links` (the queue) are channel
`direct`, `gate-download` is its gate site (`hypeddit|droploud|cobrand`), one
row per track. It shows totals, a per-day series, a per-channel bar list that
filters the track table, the tracks table (downloads, people, failures, last,
CSV export; title/artist from the catalog, else from the gate report), people
(per-channel counts and an `extension` badge = any gate report from that
account, ever) and a recent-events trail. `tests/routes/downloads-usage.integration.test.js`
runs the SQL against a real Postgres when `TT_TEST_DATABASE_URL` points at a
throwaway database on localhost with `test` in its name (`tests/setup-env.js`
stops every run otherwise); without it the suite skips.

**Experiments is read-only and takes no period** (`views/ExperimentsView.tsx`,
`/api/admin/experiments` and `…/:key/readout`): the flag list with the
settings in force and any that were refused, each rollout flag's gate, and
one readout panel per experiment. It does not poll. A flag is changed in App
Service settings, never from the console. Its two tables have nothing
focusable in them, so `TableShell label=` makes the scroll container a named,
focusable region (axe `scrollable-region-focusable` at phone widths).

**Feedback is a view, not a panel in Archive.** `views/FeedbackView.tsx` reads
the four `/api/admin/feedback-items*` routes: status tabs (with counts from
`/summary`), a type filter, 25-per-page paging with the total, a clamped
message body that expands in place, the three triage buttons, an admin-note
field that saves on blur and skips a no-op write, the unread badge and the CSV
link. It takes **no period** — it is a queue, not a time series, and an
untriaged report from six weeks ago is still untriaged. Archive is closed,
read-only history; this is the console's one working queue.

The console uses the app's HSL tokens and `ThemeContext` (no private theme),
plus JetBrains Mono via `next/font` from `app/admin/layout.tsx` for readouts.
Access: `AdminConsole` gates on `user.isAdmin` from `/api/auth/me` before any
admin request is made; the sidebar shows an "Admin console" link only to
admins. Server-side `adminAuth` remains the real boundary.

### Account lifecycle & retention

There are three exits, not two. **Logout** forgets the session cookie and
nothing else — the encrypted token pair stays and the next login picks it back
up. **Delete** (`DELETE /api/auth/account`) is irreversible. **Disconnect**
(`POST /api/auth/disconnect`) is the middle: `disconnectUser()` in
[`lib/account-lifecycle.js`](server/lib/account-lifecycle.js) hands the grant
back via `signOut`, deletes the `Token` row, stamps `User.disconnectedAt`, and
drops every cache derived from that grant. The account survives — logging back
in clears the stamp — but the retention job deletes the row after 6 days.

**It must call `invalidateCachedAuth`.** `lib/auth-cache.js` memoizes the
*decrypted* token pair for 30 seconds; without that call a request inside the
window would keep working against tokens that no longer exist. Same landmine
as the refresh path. It runs in a `finally` immediately after the teardown's
transaction, also when that failed (it may have committed all the same), so
no later failure can leave the memo holding credentials whose row is already
gone. The one case in which it does not run is a teardown that found another
login's token row and changed nothing.

**It must stop a running growth job.** An engagement job started by
`POST /api/growth/engage` holds the decrypted pair in its closure and checks
only its own cancel flag before each follow or like, so deleting the `Token`
row does not stop it. `disconnectUser` (manual and revocation paths alike) and
`DELETE /api/auth/account` both call `cancelEngagementJob` first, before any
await. The job checks the flag before each follow and like, and passes it to
`scRequest` as `shouldAbort`, which asks it again before re-sending after a
401 refresh or a 429 Retry-After backoff. What is not covered: a request
already on the wire when the cancel lands cannot be recalled, so at most that
one write completes after the teardown.
`tests/routes/growth-job-teardown.test.js` pins both routes, and
`tests/growth-job-429-cancel.test.js` the backoff.

**Revocation is detected, not merely handled — but only when the user comes
back.** A user revoking the app from SoundCloud's own settings never tells this
service, and nothing here asks: detection happens inside a token refresh, which
happens only when a request the user made comes back 401. Someone who revokes
and never returns is never detected, and their rows live until the 24-month
dormancy sweep. A proactive sweep is the fix and is a known follow-up
(`docs/internal/TERMS-CHECK.md`, finding B, item 4).

`refreshTokensAndPersist` — the single refresh choke point — treats exactly two
response shapes as candidates for revocation and runs the teardown with
`reason: 'revoked'`: `invalid_grant` in a JSON body on a 400/401, and a 401
with an **empty** body. **A 401 with a non-empty non-JSON body does not count**
— that shape is an HTML error page from a proxy or WAF far more often than a
revocation, and acting on it would destroy a live user's tokens over someone
else's infrastructure. 429, every 5xx, timeouts and network errors are excluded
for the same reason. The thrown error is unchanged, so callers still see the
generic "Token refresh failed".

**`invalid_grant` alone is NOT enough, and this is the landmine.** SoundCloud
rotates the refresh token on every exchange, so a token that has already been
spent is refused with exactly the same `invalid_grant`. A route captures
`req.accessToken`/`req.refreshToken` once and hands that same pair to every
`scRequest` it makes (only `paginate` rotates its local copy), so at an hourly
access-token expiry the second call in any two-call route — the merge loop, a
fan-out dashboard read — re-presents a token the first call consumed. Reading
that as revocation deletes a live user's freshly rotated pair and starts the
six-day account-deletion clock.

Three things stop it. They are **not** equal partners — the first is the
correctness mechanism, the other two cover the cases it cannot see:

- **`_resolveInvalidGrant` is the correctness mechanism.** It re-reads the
  stored pair before believing the error. If the stored refresh token is still
  the one presented, nothing rotated it and the grant really is gone →
  teardown. If the database has moved on, it is a spent token → hand the
  caller the current pair so its retry succeeds, disconnect nothing. If the
  row cannot be read at all — missing, or the database is down — the answer is
  "do not know", and "do not know" never means revoked. Neutering only this
  and keeping the memo still tears users down; neutering only the memo tears
  nobody down. **Do not remove it as redundant.**
- **The rotation memo is an optimisation.** `rememberRotation` /
  `readRecentRotation` keep the last exchange's result for 60s
  (`SC_ROTATION_MEMO_TTL_MS`) keyed by the refresh token it spent, so the
  second call is answered without a network round trip at all. The lane
  (below) only shares refreshes that *overlap*; this covers the
  sequential case, which is the common one. It holds plaintext tokens, so it
  is dropped by `disconnectUser` and by `DELETE /api/auth/account`, exactly
  like the auth memo. The recovery path deliberately does **not** write it: its
  database read and its return are separated by an await, so a write there
  could land after a disconnect had already forgotten it.
- **A rotated pair that cannot be saved is held, not dropped.** The exchange
  spends the old refresh token upstream *before* the save, so a failed
  `token.update` (P2024 pool timeout, reset connection) left the row on a
  spent token, and the next request was classified as revoked and torn down.
  `_persistRefreshedTokens` now retries the save three times
  (`PERSIST_RETRY_DELAYS_MS`, via `sleep` from `pacing.js`), never on P2025
  (the row is gone: a disconnect or deletion won). If every attempt fails, the
  new pair goes into `unsavedRotations` — userId → sha256 of each consumed
  refresh token plus the plaintext pair, no TTL — and the error is rethrown.
  A caller presenting a consumed token is served the held pair and the save is
  tried again (a "resume", in `_refreshOnce`), and `_resolveInvalidGrant`
  never tears such a token down, nor re-presents a stored token the held pair
  replaced. The entry is dropped when its pair is saved and by
  `forgetRecentRotation`, so disconnect, deletion and a login clear it with
  the memo.
- **The database decides, not this process.** Three rules, and nothing
  else, keep the token row and the stamp right:
  1. **A login is one transaction** (`completeLogin` in
     `account-lifecycle.js`): upsert the user, which clears `disconnectedAt`,
     then delete and create the token row. It always makes a NEW row, so the
     row's `id` names the login it belongs to and survives every rotation.
  2. **A teardown is one transaction for one token row**
     (`stampAndDeleteTokens`): set the stamp, look at the token row, delete
     it only if it is the row the teardown is for, and otherwise undo the
     stamp. A disconnect is for the row its request was authenticated with
     (by `id`; the route answers 409 `SIGNED_IN_AGAIN` if another is there).
     A revocation is for the row it was judged on (by `refresh` ciphertext).
     No token row at all is not a mismatch: the user is stamped.
  3. **A save replaces only a token it spent** (`_persistRefreshedTokens`):
     every attempt reads the row and writes with
     `updateMany({ where: { userId, refresh: <the ciphertext read> } })`.
     Gone is P2025; holding this pair already is a save; holding anything
     else is superseded and left alone; unreadable is retried. The ciphertext
     works as a version stamp with no schema change: `encrypt()` draws a new
     nonce and every writer writes `refresh` anew.

  "Has a token row" and "is stamped disconnected" must never both be true:
  retention deletes a stamped user after six days, tokens or not. Both are
  written only by 1 and 2. What makes those two hold, each learned by getting
  it wrong:
  - **Interactive transactions, run again whole** (`prisma.$retryingTransaction`
    in `prisma.js`). The array form, `$transaction([a, b])`, went through the
    client's retry extension, which re-ran each statement of a transaction
    whose connection was lost as a statement of its own, on a fresh
    connection, committing by itself: the stamp of a disconnect that had
    answered 500 landed after the user had signed in again. The extension
    now never retries a statement inside a transaction (it reads
    `__internalParams.transaction`, which Prisma does not document), and
    `$retryingTransaction` runs on the unextended client so that it does not
    depend on that.
  - **Safe to run twice, even after a run that committed.** A connection lost
    during COMMIT is reported like one lost before it. The login is "make the
    rows right"; the teardown names its row and writes the same stamp.
  - **The user row is written first in both**, so Postgres queues them on
    that row's lock. Token row first does not: a login's insert is invisible
    to a concurrent delete.
  - **The stamp is cleared in the login's transaction**, not before it (a
    teardown could stamp again under the new row) and not after (a retention
    sweep could delete a user stamped more than six days ago before the pair
    was stored).
  - Transactions wait up to 30 s for a connection and may run 30 s
    (`TRANSACTION_OPTIONS`), like the single statements they replaced, not
    Prisma's 2 s and 5 s.
- **Only refreshes take turns** (`server/lib/token-lane.js`): one per user
  at a time, in arrival order, a caller with the same refresh token sharing
  the one queued or running. That is what keeps one refresh from presenting
  a token another is in the middle of spending, which SoundCloud answers
  like a revocation, and it is why a resume of a held pair cannot overlap an
  exchange. A login, a disconnect and an account deletion do not wait there.
  They did for a while, with a 15 s bound; once rules 1 to 3 held, the
  waiting bought nothing and was removed.
- **In memory**, a save or a resume takes a watch (`persistWatches`) and
  `forgetRecentRotation` bumps it: if a login, a disconnect or a deletion
  completed meanwhile, nothing is held, remembered or returned, even when the
  write had landed and only its acknowledgement came late. Held pairs carry
  the `sequence` of their exchange, and every ending of a save or a resume
  drops the held pair only if it is that pair or an older one. A teardown
  that found another login's row forgets nothing.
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

**Every SoundCloud call must run inside a token context**, or the same teardown
arrives by a different door. `authenticateUser` opens one with
`runWithTokenContext`; anything that runs from a timer has to open its own.
`growth-scheduler.js` did not, so its daily crawl refreshed with no `userId`,
rotated the token upstream, and — having nowhere to store the replacement —
left the row holding a token SoundCloud had already spent. The user's next
request presented exactly that token, the comparison above correctly found it
equal to the stored one, and the account was torn down. `_refreshAndPersistNow`
now **refuses** a context-free exchange instead of rotating and discarding, so
a caller that forgets fails loudly rather than costing somebody their account.

**One worker is a correctness constraint here, not a performance one.** The
lane orders one process. Across processes there is no such ordering: two
instances present the same token, the loser reads the row before the winner's
save lands, finds it still equal to what it presented, and disconnects a live
user. `infra/main.bicep` pins `numberOfWorkers: 1`. The conditional write
described above is **not** the guard that would lift this: it protects a
save, and the decision that goes wrong is the classifier's read. Raising the
worker count needs a way for one process to see that another is in the middle
of a rotation, which is the `rotationStartedAt` marker of proposal (a),
claimed with a conditional update before the exchange.

`tests/routes/token-refresh.test.js` covers all of this against a mock
SoundCloud that rotates and refuses spent tokens the way the real one does;
`tests/growth-scheduler.test.js` covers the scheduler's context.

**Retention** ([`lib/retention.js`](server/lib/retention.js)) runs 10 minutes
after boot and then every `RETENTION_INTERVAL_MS`. A snapshot step plus eight
purges, each one bulk statement, each isolated — a step that throws is logged
(`[retention] <step> removed N`) and the rest still run; `runRetentionOnce()`
never rejects, so the interval cannot die. It is exported for tests and for a
REPL.

| # | Step | Window |
|---|------|--------|
| 0 | Registered users → `Metric.lifetime_registered_users`, then tracks processed → `Metric.lifetime_tracks_processed` (both add what is new since their cursor) | every run, **first** |
| 1 | `LibraryCachePage` (by `createdAt`) + `LibraryCacheState` (by `updatedAt`) | `CACHE_TTL_DAYS` (7) |
| 2 | Users still stamped `disconnectedAt` | 6 days (constant, see below) |
| 3 | Dormant users (`lastLoginAt`, or `updatedAt` when null) | `INACTIVE_MONTHS` (24) |
| 4 | *(none)* `OperationLog` is not aged out; rows go with their user (Cole, 2026-11-11, replacing the 365-day purge) | with the account |
| 5 | `GrowthAction` | 365 days |
| 6 | `Feedback` (guarded on `prisma.feedback`) | 730 days |
| 7 | `BetaSignup.email` → null | every run |
| 8 | Catalog `gone` rows lose their metadata | every run |

Three things that look arbitrary but are not:

- **Step 0 runs first, before any delete in the run.** The user sweeps at
  steps 2 and 3 delete the accounts and cascade into `operation_logs`, so
  counting after them would drop exactly the departing users and their tracks
  from the all-time figures that exist to remember them. Each is a raw-SQL
  count or sum over rows newer than its cursor, added to the stored total;
  admin `/stats` surfaces them as `lifetimeUsers` (null before the first run)
  and, for `period=all`, as `tracksProcessed`.
  Every user delete also logs `[retention] <step> will remove N users` before
  it runs. That is useful while a sweep is happening, but it is **not a
  preview** — the line lands microseconds before the delete it describes, in
  the same pass. To see the numbers before anything is destroyed, set
  `RETENTION_DRY_RUN=true`: the job runs on its normal schedule, performs
  every count, logs the same `will remove N users` lines plus a
  `would remove N` per step, and issues no write at all.
  `RETENTION_ENABLED=false` is **not** the way to do this — it schedules
  nothing, so it produces silence, which reads exactly like "there was nothing
  to delete". `tests/retention-dry-run.test.js` mocks the client with a Proxy
  that records any `delete*`/`update*`/`upsert`/`create*`, plus `$executeRaw`
  and `$transaction`, on **any** delegate — including ones that file has never
  heard of — and fails if the set is non-empty under the flag. It is worded
  that way because the first version listed nine method names, and a rogue
  `user.delete` or `$executeRaw DELETE` left it green.
- **The disconnect window is 6 days, and a constant, not an env var.** The
  SoundCloud terms' deletion deadline is *7* days; the window is one day short
  of it on purpose, because the sweep is daily and the real worst case is the
  grace period plus up to one `RETENTION_INTERVAL_MS`. At 7 that worst case was
  up to 8 days — past the ceiling. At 6 it is ≈7 and inside it. It is a
  constant so it cannot be pushed past the deadline from a deployment
  dashboard, and `RETENTION_INTERVAL_MS` is clamped to 24h in code for the same
  reason — it would otherwise spend the margin the sixth day buys, from an env
  var and with no signal. See `docs/internal/TERMS-CHECK.md` finding B.
- **`INACTIVE_MONTHS` is calendar months in UTC.** Local-time `setMonth` shifts
  the cutoff by an hour across a DST boundary, making the same input produce
  different cutoffs depending on host timezone and time of year.

`GET /api/auth/export` is the read side of the same story: every row keyed to
the caller, as a dated JSON attachment. The `Token` record contributes
`expiresAt` only — `encrypted` and `refresh` are excluded at the `select`, so
the ciphertext never leaves Postgres. Note that `req.user` is the full row
**with its `tokens` relation included**, which is why the route names fields
explicitly instead of spreading it.

**"Every row keyed to the caller" is an invariant, not a description.** The
policy and the account page both promise exactly that, so a per-user table
missing from the export makes a published statement false — which is how the
four cross-branch tables (`chat_conversations` with its `chat_messages`,
`indexed_likes`, `indexed_playlist_tracks`, `library_snapshots`) came to be
absent for a while. `tests/routes/export.test.js` now derives the per-user
model list from `prisma/schema.prisma` the way
`tests/account-deletion-cascade.test.js` does and fails naming any model that
is neither queried nor on the explicit `EXPORT_EXCEPTIONS` list (today: `Token`,
which is exported as expiry only). A model whose delegate is absent from the
generated client contributes an empty array rather than a 500. `schemaVersion`
is `2` since those four were added and `3` since `experimentExposures` was.

> `docs/api.json` is **SoundCloud's own OpenAPI spec** (68 upstream paths under
> `https://api.soundcloud.com`), kept as a reference for what the upstream API
> offers. It documents none of this app's endpoints and is not an inventory of
> them. The authoritative list of what this server exposes is the source:
> `grep -n "router\." server/routes/*.js`.

### Rebrand announcements (and the retired name vote)

The product renamed from **SoundCloud Toolkit** ("SC Toolkit" in the UI) to
**Track Toolkit**, because SoundCloud's API Terms of Use forbid "SoundCloud" in
an app's name *or* its domain. References to SoundCloud that describe the
platform, the OAuth connection, the API or the trademark position stay — only
product-owned naming moved. **The domain has moved**: `tracktoolkit.com` is
canonical since 2026-09-20, and the remaining `soundcloudtoolkit.com`
references are the legacy hostnames bound to the same app for the 301 (see
Domain Strategy below) plus the historical record in
`docs/internal/MIGRATION.md`.

Two announcements carry the change, both gated in **localStorage only** — no
server call, no table, same posture as `lib/whatsNew.ts`:

| Surface | File | Gate |
|---------|------|------|
| Site-wide banner | [`RebrandBanner.tsx`](frontend-UI/src/components/RebrandBanner.tsx) | `track-toolkit-rebrand-banner` |
| One-time modal | [`RebrandAnnouncementModal.tsx`](frontend-UI/src/components/RebrandAnnouncementModal.tsx) | `track-toolkit-rebrand-ack` |

Both keys are namespaced by `REBRAND_ANNOUNCEMENT_VERSION` in
[`lib/rebrand.ts`](frontend-UI/src/lib/rebrand.ts); bump it to re-announce.
Acknowledging the modal also settles the banner, and
`REBRAND_STATE_EVENT` is what tells the banner (mounted by the root layout)
that the modal (mounted by the `(app)` layout) was acknowledged in this tab.

**Banner layout contract.** The banner sits in normal flow, sticky at `top: 0`
with `z-40`, and publishes its measured height as `--announcement-h` on the
document element. The two `position: fixed` headers that would otherwise sit
under it — the landing nav in `app/(home)/page.tsx` and the mobile header in
`AppShell.tsx` — read that variable as their `top`. It is declared `0px` in
`globals.css`, so both are correct before the banner mounts and after it is
dismissed. `z-40` is deliberate: above page content, below the mobile drawer
(z-50) and every modal (z-70).

**Tab bar layout contract.** Below `lg` the app's navigation is a fixed tab
bar (`components/MobileNav.tsx`, `z-50`) with five slots: Dashboard, Playlists,
Social, Downloads, More. `MOBILE_TABS` and `MORE_GROUPS` in `lib/nav.ts` are
derived from `NAV`, so a new tool lands in More without touching this. Playlists
and Social open a `Dialog` sheet of that group; More opens the account block,
then a filter over every tool, then everything without a tab. The bar's height
is `--mobile-nav-h` (`0px` from `lg` up, `3.5rem` plus the bottom safe area
below it). **Anything pinned to the bottom of an app page offsets by that
variable** (`SelectionBanner`, Growth's progress bar, `DownloadQueue`, the
Downloads selection bar); `bottom-0` puts it under the bar. `viewport-fit=cover`
is set in `(app)/layout.tsx` only, so `env(safe-area-inset-*)` is real there and
zero on public pages.

**Modal ordering — nothing stacks.** The rebrand modal is mounted by the
protected route group's layout, so it fires on first arrival anywhere in the
app, not only on the dashboard. The dashboard's "What's new" effect returns
early while `isRebrandAcknowledged()` is false, so the two never appear
together; "What's new" simply waits for the next visit.

**The name vote is closed.** Track Toolkit won (48/165), and
`REBRAND_VOTE_CONCLUDED` in [`routes/feedback.js`](server/routes/feedback.js)
retires the write path in code rather than by environment variable:
`GET /api/feedback/survey/status` reports `{ enabled: false, concluded: true,
decidedName }` and `POST /api/feedback/survey` answers **410**. The client
modal, `SurveyContext` and `survey-storage` are deleted.

Note the middleware order on that POST: `validateRebrandVote` still runs
*before* the closed-campaign check. That is what keeps a cross-site
form-encoded post failing with a 400 at the validator — the fail-closed CSRF
invariant `tests/routes/feedback-authz.test.js` guards. Putting the gate first
would retire that coverage along with the vote.

Nothing collected is deleted. `RebrandVote` rows stay, and the admin read
paths still serve the full tally and both write-in fields.

These four are the **closed vote**, not the live feedback form — that is
`POST /api/feedback` and `GET /api/feedback/mine`, documented under
[Feedback](#feedback-routesfeedbackjs) above. Both live in
`routes/feedback.js`; only the vote is retired.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/feedback/survey/status` | `{ enabled: false, concluded, decidedName, campaignId, submitted, submittedAt }` |
| `POST` | `/api/feedback/survey` | 400 on an invalid body, otherwise **410 Gone** — the vote is closed |
| `GET` | `/api/admin/rebrand/summary` | Admin-only tally by `nameChoice`, plus write-in and feature-request counts |
| `GET` | `/api/admin/rebrand` | Admin-only paginated vote list with user info and both write-in fields |

`REBRAND_NAME_ORDER` in the admin page is frozen as the order voters actually
saw; the slugs still match `REBRAND_NAME_SLUGS` in
[`validation.js`](server/middleware/validation.js), which the stored rows were
validated against. The retired SongSwipe beta survey (`BetaSignup`) and the
monetization survey before it (`SurveyResponse`) sit in the same read-only
posture.

---

## Keyword Search & Bulk Playlist Edits

**User-facing**: Search track titles and artist names across playlists by
keyword, then remove the matches in bulk or copy them into another playlist.

**Backend**: `GET /api/playlists/search-tracks` fetches a page of playlists with
their full track lists and matches them via `lib/playlist-search.js`. A match is
one *occurrence* — `(playlistId, trackId, position)` — so the same track in
three playlists yields three rows, which is what makes "remove from everywhere"
possible, and two copies inside one playlist yield two rows. The removal path
can only name track ids (the write replaces a playlist's whole list), so the UI
selects duplicate copies as a unit and says so. Results are capped at 2,000
matches; over that the response carries `capped: true`.

`POST /api/playlists/tracks/bulk-remove` re-PUTs each playlist's surviving track
list (SoundCloud has no per-track delete). It reads every playlist first, with
`mapWithConcurrency` at `SC_READ_CONCURRENCY`, then writes sequentially with
`SC_WRITE_PACING_MS` **between** writes — not after skipped rows, failed reads,
or the last write. Per-playlist status is returned so a partial failure is
visible. `POST /api/playlists/tracks/bulk-add` appends to one target, skipping
tracks already present and stopping at 500.

**Every full-list write goes through `readPlaylistForRewrite`**
(`lib/playlist-transfer.js`). These endpoints replace a playlist's entire track
list, and `extractOrderedTrackIds` drops entries whose id is unusable — so a
read that came back short of the playlist's own `track_count` would silently
delete the difference. A mismatch throws `PlaylistReadIncompleteError`:
bulk-remove reports that playlist as an error row and continues; bulk-add,
`PUT /api/playlists/:id`, merge-into-existing, from-likes-into-existing, the
followed-likes append (`createOrAppendTrackIds`) and transfer-track return 409.
Playlists with no `track_count` are not guarded.

**Append writers never write less than the existing list.** Merge-into-existing,
from-likes-into-existing and `createOrAppendTrackIds` grow the target through
`writeGrowingPrefix` with `floor = existingIds.length`: every PUT is a prefix of
`[...existing, ...new]`, so it contains the whole existing list, and a later
write that fails (429 after retries, 5xx, timeout) leaves the target with all its
old tracks plus some new ones. The route still answers an error, and nothing
claims success. A target that already holds more than 500 tracks is refused with
409 before any write (`assertAppendable`, `PlaylistTooLargeError`), because
rewriting it at 500 would drop the rest. `tests/routes/playlist-append-truncation.test.js`
pins both.

**Rewrite reads are all-access, because SoundCloud's default hides blocked
tracks.** `GET /playlists/{id}` defaults `access` to `playable,preview`, so a
default read omits blocked tracks while `track_count` still counts them — which
made the guard refuse every playlist containing one (101 of 148 PUTs in
production). `readPlaylistForRewrite` therefore always calls
`getPlaylistWithTracks(..., { allAccess: true })` (`&access=playable,preview,blocked`).
Everything else keeps the default: the merge's *source* reads still filter
blocked tracks out of what gets merged in. Merge & Delete therefore re-reads
every source and every written playlist (`findUncopiedSources`) and deletes
nothing unless every source track is in them; the kept sources come back in
`deleteErrors` with the reason. A short read that survives all-access
means entries SoundCloud will not return at any level (deleted/private); that
is still refused, and logs `[playlist-rewrite] refused short read`.
`GET /api/playlists/:id?access=all` returns the same all-access read for the
pages that write back; without the parameter the response is unchanged.

**`PUT /api/playlists/:id` takes a client-declared `remove: number[]`
(≤500 positive ints; an id in both `tracks` and `remove` is a 400).** The guard
compares the *server's* read to `track_count`; it never compared the *client's*
list to the server's read, so once blocked tracks were readable a client that
had not loaded them would have deleted them. Now a track can leave a playlist
only if the client named it: after the guarded read, any id the server read that
is in neither `tracks` nor `remove` is **undeclared** and the write is refused
with 409 `{ code: 'PLAYLIST_OUT_OF_SYNC', error, undeclared }`. A short read is
409 `{ code: 'PLAYLIST_READ_INCOMPLETE', error, seen, expected }`. Ids in
`tracks` the server did not read are appends and allowed; ids in `remove` it did
not read are ignored. The comparison is count-aware: if the server read more
copies of an id than `tracks` carries and the id is not in `remove`, it is
undeclared (an id in both lists is a 400, so deliberately dropping one copy of
a duplicate is not expressible and is simply refused). The five pages that PUT
(health-check, activity-to-playlist, recently-played, downloads,
playlist-modifier) read with `allAccess` and show the server's `error` text via
`readApiErrorMessage`. health-check, downloads and playlist-modifier send
`remove`; activity-to-playlist and recently-played are append-only and send
none. On a 409 the pages show the server's message first and then invalidate
the playlist caches so "reload and try again" fetches fresh data. The one
exception is playlist-modifier, which reads the body's `code` (via
`errorMessageFromBody`): only `PLAYLIST_OUT_OF_SYNC` refetches and resets its
list and shows fixed text saying the playlist was reloaded and unsaved edits
were dropped; `PLAYLIST_READ_INCOMPLETE` and any other failure show the
server's own text and keep the user's edits.

**Both `/api/library/audit` and `/api/playlists/search-tracks` page by `offset`
against the cached playlist list, not against SoundCloud.** `/me/playlists`
declares only `show_tracks`, `linked_partitioning` and `limit`, and marks the
shared `offset` parameter deprecated — sending one returned page 1 on every
page while the UI claimed "playlists 21-40". `lib/playlist-pages.js` slices the
list `loadCachedPlaylists` already crawls by cursor for `GET /api/playlists`, so
the order is SoundCloud's own, `total` and `hasMore` are exact, and a page walk
costs one crawl rather than one query per page. The page object also carries
`stale` and `truncated` from the cache tier, and `failed[]` names the playlists
whose track fetch did not come back.

Both routes are on `libraryReadRateLimiter` (60/hour), not
`heavyOperationRateLimiter`: they are bounded reads (≤50 SoundCloud calls per
page) and were otherwise spending the 20/hour write budget shared with merge,
clone, and every bulk write.

---

## Environment Variables

### Server (`server/.env`)

| Variable | Required | Description |
|----------|----------|-------------|
| `SOUNDCLOUD_REDIRECT_URI` | Yes | Must match the SoundCloud app registration. Production: `https://tracktoolkit.com/api/auth/callback` |
| `DATABASE_URL` | Yes | PostgreSQL connection string. Production reads it from Key Vault `tracktoolkit-kv/database-url` (Azure Flexible Server, `?sslmode=require&connection_limit=10&pool_timeout=30`) |
| `APP_URL` | Yes | Canonical origin, and the target of the legacy-host redirects. Production: `https://tracktoolkit.com` |
| `APP_URLS` | Yes | Comma-separated CORS allowlist, and (with `APP_URL`) the only origins the OAuth callback will redirect to (`safeAppOrigin` in `routes/auth.js`). Production is the single origin `https://tracktoolkit.com` — the app is same-origin, so there is nothing else to allow. A dev port that is not listed still signs in, but lands on `APP_URL` |
| `SURVEY_ENABLED` | No | Kill switch for a **future** in-app survey. It no longer affects the rebrand name vote, which is closed in code (`REBRAND_VOTE_CONCLUDED`) and cannot be switched back on from the environment |
| `SURVEY_CAMPAIGN_ID` | No | Campaign identifier for the (closed) vote, default `2026-rebrand-name-v1`. Only the admin read paths use it now; it no longer gates any prompt |
| `GROWTH_AUTOCHECK` | No | Set to `false` to disable the daily growth follow-back scheduler. This and the retention job only start when `NODE_ENV=production` |
| `ADMIN_IDS` | No | Comma-separated SoundCloud numeric user IDs allowed into `/api/admin/*`. Unset or empty = **nobody** (fails closed) |
| `DOWNLOAD_ALLOWLIST` | No | Comma-separated SoundCloud numeric user IDs (plus every admin) that get `canDownload`: the Downloads page's "Download all" queue and gate tools (Hypeddit always; Droploud and Cobrand gates get checkboxes when the extension reports support), and `POST /api/downloads/links`. One definition, `server/lib/download-access.js`, backs both `/api/auth/me` and `requireCanDownload`. Unset = admins only |
| `SC_ROTATION_MEMO_TTL_MS` | No | How long the refresh-rotation memo in `soundcloud-client.js` keeps the last exchange's plaintext pair (default `60000`). It exists so a route's second SoundCloud call is not told its already-spent refresh token means "revoked". Lowering it costs an extra refused exchange per multi-call request at a token boundary; raising it keeps decrypted tokens in memory longer. It is **not** the safety net — `_resolveInvalidGrant` is — so a wrong value here degrades latency, not correctness |
| `CHROME_EXTENSION_IDS` | No | Comma-separated extension IDs allowed as credentialed origins (CORS + `rejectUntrustedOrigin`) |
| `SESSION_COOKIE_SAMESITE` | No | `lax`, `none` or `strict` for the session cookie. Unset keeps the historical default (`none` in production). Same-origin hosting sets `lax` |
| `LEGACY_REDIRECT_HOSTS` | No | Comma-separated hostnames Express redirects to `APP_URL` (301 GET/HEAD, 308 otherwise). Unset disables the middleware |
| `FLAG_<KEY>_PERCENT` | No | Rollout percent for a flag in `server/lib/flags.js`, a whole number 0–100 (`guided-first-run` → `FLAG_GUIDED_FIRST_RUN_PERCENT`). Unset means the flag's default, which is 0. Anything else (`50%`, `0.5`) is refused and read as 0. Read per request; saving it restarts the app, no deploy. **Not in Bicep, so `infra/deploy.sh` removes it** and the flag falls back to 0 |
| `FLAG_<KEY>_START` / `FLAG_<KEY>_END` | No | An experiment's cohort: accounts whose first login (`users."createdAt"`) is in `[START, END)`. ISO-8601 **with a zone** (`2026-12-01T00:00:00Z`); a bare date is refused. An experiment limited to new users enrols nobody without a valid START. An END that does not parse closes enrolment rather than leaving it open |
| `FLAGS_KILL` | No | The kill switch: `all`, or comma-separated flag keys. A killed flag is off for everyone, admins and already-enrolled accounts included. An entry that is not a flag key kills every flag, on purpose: a typo must stop more, not less |
| `EXPERIMENT_EXCLUDE_IDS` | No | Comma-separated SoundCloud ids never enrolled in any experiment (the owner's other accounts, testers). Admins are excluded already. Numbers and commas only: one entry that is not an id (`900;901`, a username) stops every experiment enrolling until it is fixed, because dropping it would enrol the account it was meant to keep out |
| `RETENTION_ENABLED` | No | Set to `false` to disable the daily retention purge. **Defaults to on** — a retention policy that is off by default is not a policy. Do not use this to preview a sweep: it schedules nothing, so it logs nothing, and the silence is indistinguishable from "nothing to delete". Use `RETENTION_DRY_RUN` |
| `RETENTION_DRY_RUN` | No | Exactly `true` (case-insensitive, trimmed; `1` and `yes` are deliberately **not** accepted) makes each scheduled run count everything and write nothing — every step logs `would remove N`, the user sweeps still log `will remove N users`, and no delete, update or upsert is issued. Intended for the first deploy after a retention change: read the counts, satisfy yourself, then remove the variable. **Set it in the App Service configuration, not in Bicep** — `infra/main.bicep` declares `appSettings` as a complete list with no parameter for this flag, and ARM replaces the whole list, so any `infra/deploy.sh` run silently ends the dry run. Code deploys are safe: the GitHub workflow is a zip deploy and does not touch settings |
| `RETENTION_INTERVAL_MS` | No | Sweep period (default 24h), **clamped to a 24h maximum in code** (`resolveIntervalMs`) and logged when a larger value is refused. First run is always 10 min after boot. Compliance-relevant, not a tuning knob: a longer period would eat the day of margin the 6-day disconnect window buys against the terms' 7-day deletion deadline, so it is enforced rather than documented. Lowering it is always allowed |
| `INACTIVE_MONTHS` | No | Dormant-account window in **calendar months** (default `24`) |

`NEXT_PUBLIC_API_BASE` (`frontend-UI/.env.local`, dev only) — e.g.
`http://localhost:3001`; omit in prod, where the API is same-origin.

---

## Development Commands

### Frontend

```bash
cd frontend-UI
npm run dev          # Next.js dev server with turbopack
npm run build        # Static export → frontend-UI/out/
npm run lint         # ESLint (npx tsc --noEmit && next lint)
npm run contrast     # Colour-token gate — exits 1 if any pair is under threshold
npm run test:e2e     # Playwright against out/ — run `npm run build` first
```

The full check before claiming a change is done: `npm test` at the repo root,
then from `frontend-UI` `npm run lint`, `npm run build`, `npm run contrast`,
`npm run test:e2e`. `test:e2e` runs against `out/`, so a stale build tests
stale code.

**E2E port, and the orphan that eats an afternoon.** The harness serves
`frontend-UI/out/` on `E2E_PORT` (default 4173), and `webServer` is configured
with `reuseExistingServer: true` so a hand-started server survives a run. That
flag adopts *anything* already listening — an aborted run's leftover, or
another worktree's harness serving a different checkout's `out/`. Such a server
answers `/` with a healthy 200, so Playwright is satisfied, and the whole suite
then runs against someone else's HTML and fails in ways that describe code you
are not editing.

`e2e/global-setup.mjs` refuses to start in that case: the static server exposes
`/__e2e/identity` carrying the absolute `out/` path it is serving, and the run
aborts unless that matches this checkout. The message names the command:

```bash
lsof -nP -iTCP:$E2E_PORT -sTCP:LISTEN   # find the process holding the port
E2E_PORT=4211 npm run test:e2e          # or just use another port
```

Two checkouts running the suite at once need different `E2E_PORT` values.

**Jest, supertest and other local listeners.** supertest starts its server
with `listen(0)` (no host, so the wildcard address) and connects to
`127.0.0.1`. On macOS the kernel can give that bind a port another process
already holds on 127.0.0.1, and that process answers instead: a stray
`404 "not found"`, a `socket hang up`, a 200 that is not ours. With 25 such
listeners on the machine (developer tools and a browser) that was 1 to 3
failed tests in most runs, a different test each time.
`tests/setup-loopback.js` (a Jest `setupFiles` entry) points supertest
at `[::1]` when its server is bound to `::` **and** `::1` exists on an
interface. The second condition is not implied by the first: Linux with IPv6
disabled by sysctl still binds `::` but has no `::1`, and without the check
every request failed there with EADDRNOTAVAIL. A test that opens its own
server binds it explicitly: `app.listen(0, '127.0.0.1', done)`.

---

## Patterns & Conventions

### UI Primitives — the sanctioned way to build a control

These are not suggestions. Every page on `feat/trust-and-mobile` was converted
to them, the axe suite passes because of them, and a hand-rolled equivalent
re-introduces the defect the primitive exists to prevent.

- **Forms use `Field`** (`components/ui/Field.tsx`) — it owns the `<label
  htmlFor>` association, the error text and the `aria-describedby` wiring.
  `Field labelHidden` when a visible label genuinely does not fit (the three
  toolbar search boxes); never a placeholder as the only label. Raw
  `<select>` → `Select`.
- **Overlays use `Dialog`** (`components/ui/Dialog.tsx`, `variant="sheet"`
  for a bottom sheet on a phone) — focus trap, Escape, focus return, `aria-modal` and an
  accessible name from the heading. `ConfirmDialog` wraps it for the
  destructive-confirm case.
- **Icon-only controls use `IconButton`** with a `label` — never a bare
  `<button>` with a glyph, and never `title` as the accessible name.
- **Announce async results with `useAnnounce`** — it writes into the single
  `LiveRegion` mounted by `AppShell`, outside `<main>` so a route change
  cannot unmount it mid-announcement. Long operations also render a
  `ProgressBar` when there is something determinate to count.
- Errors are `InlineAlert variant="error"` (already `role="alert"`); lists of
  selectable things are `SelectableRow`/`SelectableList` (a real checkbox,
  `min-w-0` on the root); page chrome is `PageContainer` + `PageHeader`, which
  owns the single `h1`.

Above the primitives sits the page layer in `docs/internal/DESIGN-SYSTEM.md`:
`PageContainer kind`, `Panel`, `ToolLayout`, `ActionBar`, `ListSearch` /
`useListSearch`, `ResultPanel status=` for a run's outcome (under the
header, focused, announced), and `PlaylistPicker` / `PlaylistChooser` for
every playlist choice (pick-one rows are buttons, never radios). The
dashboard's order is `TOOL_RANKING` in `lib/tool-ranking.ts`.

Colours go through the HSL tokens in `globals.css` — never a raw hex (except
the brand gradient) and never an alpha-modified text colour
(`text-muted-foreground/70`); use `text-muted-foreground-subtle`. `*-text`
tokens (`primary-text`, `destructive-text`, `success-text`, `warning-text`,
`info-text`) are the ones safe for small text; the plain `--primary`,
`--destructive` and `--chart-*` are surfaces and graphics.

### SoundCloud calls and write pacing

Every SoundCloud call goes through `scRequest()` in `soundcloud-client.js`
(401 refresh, 429 backoff). A loop that writes to SoundCloud paces with
`sleep(SC_WRITE_PACING_MS)` from `server/lib/pacing.js` — don't hardcode a
delay.

**An id that goes into a SoundCloud path is validated as a whole positive
integer, never with `parseInt`.** `parseInt("2/../../me/followings/777?")` is
2, which is how a merge source id once reached `/playlists/${id}` (and its
DELETE) raw. In `validation.js`, `scalarIdField()` (or `wholeId()` around a
chain that is not a plain `body(field)` — a `.if()` branch or a `query()`)
does it for `sourcePlaylistIds.*`, `inspirationUserIds.*`, the bulk-unrepost
`items.*.id`, `targetPlaylistId` on merge, from-likes, followed-likes, bulk-add
and transfer-track, transfer-track's `trackId` and both `sourcePlaylistId`
branches, bulk-remove's `items.*.playlistId`, search-tracks' `?playlistId`,
growth engage's `targets.*.userId`/`likeTrackId`, the setlist playlist's
`tracks.*.id`, Sort Likes' `playlistId`, gate-results' `results.*.id`, and
every id-array element (`trackIds.*` on bulk-like, bulk-unlike, bulk-add,
followed-likes, Sort Likes apply/unlike and admin re-resolve; `userIds.*` on
bulk-unfollow; `playlistIds.*` on clone-followed; bulk-remove's
`items.*.trackIds.*` — `.isInt()` also passes a nested `[[5,6]]`, which became
`DELETE /me/followings/5,6`): a whole-value `.custom()` first (express-validator
applies `.isInt()` element-wise, so a bare `.isInt()` on a scalar field passes
`[1]` — which then never `===` the target and got past the merge's "never
delete the target" filter), then `.isInt({ min: 1, max: MAX_SAFE_INTEGER,
allow_leading_zeroes: false }).toInt()`, so routes receive numbers. Behind
that, `pathId()` in `soundcloud-client.js` guards `getPlaylistWithTracks`,
`addTracksToPlaylist`, `deletePlaylist`, both branches of `deleteRepost`
(`/reposts/playlists/${id}` and `/reposts/tracks/${id}`), `followUser`,
`unfollowUser`, `likeTrack` and `unlikeTrack`: each throws
`INVALID_PATH_ID` unless `Number(id)` is a positive safe integer and puts that
number, not the caller's value, in the path
(`tests/routes/playlist-id-validation.test.js`,
`tests/soundcloud-client.test.js`). The read paths (`/users/${id}/...`,
`/tracks/${id}/streams`) rely on their route validators alone. `PUT
/playlists/:id`'s `tracks`/`remove` and from-likes' `trackIds` only go into
the JSON body as `soundcloud:tracks:N` URNs, never into a path, and are up to
5,000 elements, so they are checked in a `.custom()` loop with
`wholeIdValue()` (a JSON number or a digits-only string that is a positive
safe integer) rather than a `field.*` chain. from-likes also converts them to
numbers: passed through as strings, `"5"` did not match the `5` already in
the target and was appended again
(`tests/routes/json-body-track-ids.test.js`).

### Error Sanitization

`server/middleware/rateLimiter.js` and the global error handler both strip patterns like `token=`, `secret=`, `password=`, `encryption_key=` from error messages and JSON responses before they reach the client.

`safeError()` (`server/lib/safe-error.js`) is **for logs only**. It keeps
`err.message` verbatim, and a Prisma message names the database host and
port, so its result never goes into a response: a 500 answers a fixed
`{ error: '<what failed>' }`. It takes one argument; a second "fallback"
string is silently ignored, which is how the feedback routes once sent
`safeError(error, 'Failed to …')` straight to the client
(`tests/routes/feedback.test.js` now pins the bodies).

**Per-item failure text that a page prints is a fixed phrase** picked from
the error's status or code, never `err.message`, which says whatever the
thrower wrote: `scItemErrorText(err, 'Unlike failed')` in `lib/sc-errors.js`
for bulk like, unlike, unfollow, repost removal, Sort Likes unlike and
transfer-track; `batchResolveErrorText` for `/resolve/batch`;
`mergeDeleteErrorText` for the merge's `deleteErrors`
(`tests/routes/item-error-text.test.js`). No page reads that text to detect a
rate limit: they use `rateLimited`, the item `status` and the HTTP status.

What is kept of the error instead:

- **Server log: `logFailure(what, fields, { first: err })`** (`safe-error.js`)
  writes one warn line and describes each error with `safeErrorBrief`. That is
  an allowlist, not a redaction: the error's `name`, `code` and `status` when
  they look like a name, a code and an HTTP status; its `message` only when it
  is exactly one of the SoundCloud client's own fixed messages
  (`API request failed: 403`, `Resolve error: 404`, `Token refresh failed`,
  `fetch failed`, …); and the name and code of its `cause`. A message that is
  not on the list is dropped whole, because it can quote an Authorization
  header, a pasted secret link, an email or a Prisma query, and no pattern
  list catches every shape of those. The cost is the free text: a database
  error is `PrismaClientKnownRequestError` and `P1001`, not the sentence
  naming the host, and a new client message appears only once it is added to
  `OWN_MESSAGE`. `logFailure` cannot throw, and the per-run lines are written
  last in their handler, so a log line never changes a response or skips the
  operation log. The lines, one per run that had a failed item: `<what>: items failed
  { failed, first }` for bulk like, unlike, unfollow, repost removal and Sort
  Likes unlike; `Batch resolve: links failed { failed, total, first?,
  firstPublic? }`. One per failure: transfer-track's two
  `[playlist-transfer]` lines and `[merge] source delete failed`.
  `tests/safe-error.test.js` pins the allowlist.
- **Operation log `errorMessage`: the first failure's raw message, when no
  item succeeded** (the route's label, such as "Like failed", if what was
  thrown has no message), for bulk like, unlike, unfollow and repost removal.
  For `/resolve/batch` it is the first failed link's: the message of its last
  attempt, or the item's fixed text when nothing was thrown. That is
  unchanged from before. Sort Likes unlike, transfer-track and the merge's
  `deleteErrors` have never written one. **Every write goes through
  `storedErrorText`** (`server/lib/safe-error.js`), in `logOperation`, and
  it is an allowlist, like `safeErrorBrief`: the SoundCloud client's own fixed
  messages, or a plain sentence of at most 200 characters (letters, digits,
  spaces, `. , ' ( ) ! ? : ; -`) with no credential word and no host or
  address shape, are kept; anything else is stored as "Error details
  withheld". Two rounds of review found a new secret shape each time a
  redaction pattern list was tried, which is why it is not one. A gate's
  extension-supplied `metadata.reason` goes through it too. The export, the
  admin Operations list (`errorMessage` and `metadata.reason`) and the admin
  Downloads events pass both through it again on the way out (idempotent),
  so rows written before it are cleaned without a migration. The raw text of
  older rows stays in Postgres until the 365-day purge, which is why the admin
  Operations search no longer looks in `errorMessage` (it would let a withheld
  value be confirmed one guess at a time): it searches user, SoundCloud id and
  error code.

Other log lines use `safeError` or the raw message. The logger's own redaction
(`sanitizeString` in `logger.js`) is the general guard there. In a string it removes what follows `OAuth` or `Bearer`, the value
after a secret-looking key (`token=`, `"access_token":"…"`, `password: …`)
and a `code=` in a query string. An email, a link with no such key or a
database host still pass.

**A batch resolve can fail twice per link**: with the user's token, then
without one. The item's phrase comes from the first failure when its status
picks one (404, 401/403, 429, 502-504 or a timeout), because that attempt
could see the link. When it picks none (no status at all, or a 400, 410 or
500) the public attempt may add only what it can know: not found, rate
limited, no answer. "Refused" without credentials is not reported as a
finding; the item then says "Resolve failed" and no cause. A link the public
retry resolved after a signed-in failure with no HTTP status is counted on its
own line, `Batch resolve: public retry covered a failed signed-in attempt
{ covered, total, first }`. Single `/resolve` already answered from its first
failure (`tests/routes/resolve-two-attempts.test.js` pins both).

### Login Pre-warming

Before the OAuth redirect, the frontend pings `/health` (with a 1.2s timeout) to
warm the backend and reduce OAuth callback latency. It was written for a
free-tier dyno that slept; App Service has `alwaysOn`, so it now buys much
less — the timeout means it costs nothing either way, so it stays.

---

## Known Limitations & Edge Cases

1. **500-Track Playlist Cap**: SoundCloud enforces this server-side. Auto-splitting creates multiple playlists (e.g., "My Mix (1/3)"). Users must manage multiple playlists instead of one.

2. **Rate Limiting (429)**: SoundCloud's limits are undocumented. The app uses 300–500ms delays between API calls and respects `Retry-After` headers. Large bulk operations (unlike 1000+ tracks) will be slow and may still occasionally 429.

3. **Token Refresh Timing**: Tokens are only refreshed on-demand when a 401 occurs. There's no proactive refresh daemon. If a token expires mid-session, the next request triggers a refresh and retry — transparent to the user, but adds latency.

4. **Reposts API Inconsistency**: SoundCloud's V2 reposts endpoint is unreliable (sometimes returns 0 even when the user has reposts). The multi-fallback chain mitigates this but adds latency and complexity.

5. **Session cookie lifetime, not cross-origin**: the cross-site cookie
   requirement is gone — production is one origin with `SameSite=Lax; Secure`.
   What remains is that there is **no server-side session revocation list**:
   logout clears the cookie, but a previously exfiltrated cookie stays valid
   until its signed `iat` passes `SESSION_TTL_MS` (7 days). The `none` default
   in `resolveSessionSameSite` is still in the code for a split-host
   deployment, so `SESSION_COOKIE_SAMESITE=lax` is set explicitly rather than
   left implied. Local dev uses `Lax` over HTTP with the `next.config.js`
   rewrites.

6. **In-Memory URL Cache**: The `/api/resolve` cache is per-process and resets on restart. Not shared across multiple server instances. Cache TTL is 5 minutes. It **is** shared across users and keyed by URL alone, so `/resolve` and `/resolve/batch` only write a result when the raw upstream resource is a `user` or has `sharing === 'public'` (`isShareableResolve` in `server/lib/resolve-cache.js`); a private track or playlist — or any shape without a `sharing` field — is never cached, so another user gets SoundCloud's answer for their own token. Entries are `{ v1, v2 }`, both built from the raw resource, because the v2 payload cannot be rebuilt from v1. `tests/routes/resolve-cache-privacy.test.js` pins both. (The *library* cache — likes/playlists/followings/followers/reposts — is different: since the 2026-09 performance work it has a Postgres tier underneath that survives restarts. See `docs/performance-audit-2026-09.md`. Its invalidation marks are per-process, though: with more than one worker a second instance can republish a pre-mutation snapshot as `complete`, so the durable tier is only safe single-instance — which is why `infra/main.bicep` pins `capacity: 1` and `numberOfWorkers: 1`. See the header comment in `server/lib/social-cache.js`.)

   **The single worker is now load-bearing for more than the cache.** The
   revocation classifier (`_resolveInvalidGrant` in
   `server/lib/soundcloud-client.js`) decides whether a grant is gone by
   comparing the refresh token presented against the one in the row. Within one
   process the token lane guarantees the row has been updated before
   any second caller reads it; across processes it does not, so two instances
   presenting the same token at a 401 can have the loser read a pre-update row,
   find it equal to what it presented, and **disconnect a live user**. The
   worst case of scaling out is therefore a destroyed account, not a stale
   list. Before raising `numberOfWorkers`, give one process a way to see that
   another is mid-rotation: the `rotationStartedAt` marker described under
   Account lifecycle (proposal (a)). The conditional save that exists now
   protects a write and does not do this.

7. **Static Export Limitation**: `next export` doesn't support Next.js API routes. All server logic must live in the Express backend. The frontend is pure client-side React.

8. **Bulk Operation Limits**: Bulk unlike and bulk unfollow are capped at 100 IDs per request (validated by middleware). Clients must chunk larger operations.

9. **SoundCloud Track Filtering**: Blocked (`blocked_at` set) and non-streamable tracks are silently excluded from merges. Users won't see an explicit count of what was filtered (only `acceptedTotal` vs `fetchedTotal` in the stats).

10. **Playlist Verification**: After creating a merged playlist, the app re-fetches it to verify the track count. If SC returns a lower count than expected (e.g., due to SC-side deduplication or delayed indexing), this is reported in stats but not retried.

---

## Deployment

### Architecture

One app, one origin. The Vercel + DigitalOcean + Neon split was retired at the
2026-09-20 cutover; `docs/internal/MIGRATION.md` is the record of it and
`infra/README.md` is the operator reference.

| Component | Platform | Notes |
|-----------|----------|-------|
| Frontend + backend | **Azure App Service** (`tracktoolkit`, Linux B1, Node 22) | One Express process serves `/api` and `frontend-UI/out/`. **One worker, pinned** — `capacity: 1` on the plan and `numberOfWorkers: 1` on the site (`infra/main.bicep`), because the library cache's invalidation marks are per-process (see `server/lib/social-cache.js`). The plan's 1.75 GB is **shared** with `unfollowr-api` (resource group `rg-unfollowr`), so Node has less headroom than the SKU suggests |
| Database | **Azure Database for PostgreSQL Flexible Server** (`tracktoolkit-pg`, PG 17, Burstable B1ms) | `DATABASE_URL` comes from Key Vault `tracktoolkit-kv` |
| Secrets | **Azure Key Vault** (`tracktoolkit-kv`) | RBAC; the app reads by reference, so no secret is in the App Service config |
| Infrastructure | **Bicep** (`infra/main.bicep`, `infra/deploy.sh`) | `infra/main.cutover.bicepparam` is the live parameter set |

Retired, kept only as rollback until decommission: the DigitalOcean app,
the Vercel project and the Neon database. None of the three is in the serving
path. Their repo configs are gone (restore from `b05ec2f` if ever needed).

### Domain Strategy

- One origin, `https://tracktoolkit.com` — the apex is canonical.
- `www.tracktoolkit.com`, `soundcloudtoolkit.com`, `www.soundcloudtoolkit.com`
  and `api.soundcloudtoolkit.com` are bound to the same app and 301/308 to the
  apex via `server/middleware/legacy-redirect.js` (`LEGACY_REDIRECT_HOSTS`).
  301 for `GET`/`HEAD`, 308 otherwise, path and query preserved — except
  that a `GET`/`HEAD` page path gains its trailing slash in the same hop
  (`/faq` → `https://tracktoolkit.com/faq/`), so an old link reaches the page
  in one redirect rather than two. Files, `/api/` and `/health` are untouched.
- `robots.txt` disallows only `/api/` and `/admin`. The signed-in tool pages,
  `/login`, `/account`, `/feedback` and `/extension/` are kept out of the index
  by `<meta name="robots" content="noindex">` alone — a `Disallow` would stop
  crawlers reading that tag. `frontend-UI/e2e/seo.spec.ts` pins this, plus a
  per-page `og:url`/canonical and no `SearchAction` in the JSON-LD.
- One URL per page (`server/lib/static-site.js`): `<route>/index.html` 301s to
  `<route>/`, and a direct request for the 404 page (`/404.html`, `/404/`)
  answers 404. Every redirect target built from the request path goes through
  `sameSitePath()`, so `//host/...` can never become an off-site `Location`.
  `tests/routes/static-404.test.js` pins all three.
- Session cookie is host-only and `SameSite=Lax` (`SESSION_COOKIE_SAMESITE=lax`);
  the OAuth redirect URI is `https://tracktoolkit.com/api/auth/callback`.
- Each of the five hostnames has an App Service managed certificate.

### CI/CD

**`main` deploys itself.** `.github/workflows/azure-deploy.yml` runs on every
push to `main` (PR #52, 2026-09-22, which replaced DigitalOcean's
`deploy_on_push`). It builds on Linux so the Prisma engine matches the App
Service image, runs the Jest suite, builds the Next.js static export, and
ships one zip. Oryx is disabled on the app
(`SCM_DO_BUILD_DURING_DEPLOYMENT=false`), so what the workflow zips is exactly
what runs.

Two consequences worth holding onto:

- **Merging to `main` is deploying.** Anything that has to happen before the
  code runs — the two unapplied files in `docs/sql/`, an App Service setting —
  has to happen *before* the merge, not after it.
- Pushes that only touch `**.md`, `docs/**`, `infra/**`,
  `tools/uptime-worker/**`, `.gitignore` or `LICENSE` skip the run.
  Infrastructure changes go through `infra/deploy.sh` instead, and manual
  `workflow_dispatch` stays for redeploys, including an older commit on `main`
  (the `ref` input). Commits that are not on `main` are refused.

Auth is OIDC through the `azure` GitHub environment: `AZURE_CLIENT_ID`,
`AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` are repository *variables*, not
secrets — they are identifiers, and there is no long-lived credential.

`.github/workflows/keep-api-warm.yml` curls `https://tracktoolkit.com/health`
every five minutes. It existed to keep a free-tier dyno awake and is redundant
now that App Service has `alwaysOn`; it is kept as an external uptime probe
and is marked for retirement in its own header.

The frontend has no separate pipeline: it is built inside that same workflow
and served by Express. There is no Vercel deployment any more.
