# Split by genre

Written 2026-12-23. Branch `feat/split-by-genre`, worktree
`.worktrees/feat-split-by-genre`. Nothing is built yet.

## What it is

A tool that takes your liked tracks, or one of your playlists, groups the
tracks by genre and creates one new playlist per group you tick. The source
is never changed: no unlike, no removal, no rewrite of an existing playlist.

It uses the genre taxonomy that already ships (`server/lib/genre-canon.js`,
`server/lib/genre-taxonomy.json`, 28 families and about 200 labels). There
is no model: a track's group comes from its own genre text and tags.

First user: Cole, on his own library.

## Decisions (Cole, 2026-12-23)

- **Admin only at first**, the way Sort Likes is: reachable by URL
  (`/split-by-genre`), not in `NAV`, the dashboard's `FEATURES`,
  `TOOL_RANKING` or the recent-tools slugs; every route runs
  `authenticateUser, adminAuth`; the page mounts only when `/api/auth/me`
  says `isAdmin`. Opening it later is those four lists plus dropping
  `adminAuth`.
- **Source is likes or one playlist** the user owns.
- **Groups are families by default, with a switch to subgenres.** In subgenre
  view a group under a minimum size (default 5 tracks, adjustable) folds back
  into its family.

## How a track gets its group

`classifyTrack({ genre, tag_list })` in a new `server/lib/genre-split.js`:

1. `canonicalizeGenre(genre)`. If it names a label, that is the group.
2. Otherwise each tag in `tag_list` order (SoundCloud's format: space
   separated, multi-word tags in double quotes; reuse the parser in
   `server/lib/growth-engine.js` `extractGenres`, moved to a shared helper).
   The first tag that names a label wins.
3. Otherwise the track is **ungrouped**. Ungrouped tracks are counted and
   listed on the page and are never written anywhere. No guessing from the
   title.

A track goes into exactly one group, so no track is duplicated across the
new playlists. A multi-genre string follows the existing rule (first listed
genre wins). The result carries `via: "genre" | "tag"` so the page can show
why.

## Server

Two routes in `server/routes/api.js`, both `authenticateUser, adminAuth,
validator, limiter, handler` (validator before limiter):

- `POST /api/genres/classify`: body `{ tracks: [{ id, genre, tag_list }] }`,
  at most 2,000 per call (the page chunks). Returns per id
  `{ slug, family, via }` or nulls, plus the label for each slug and family.
  Pure function, no SoundCloud call. Classification stays on the server so
  the table has one home; the browser never gets a second copy of the rules.
  Strings are checked whole (`.isString()`, length caps) before anything
  else, per `.claude/rules/validation-and-errors.md`.
- `POST /api/playlists/split`: body `{ groups: [{ title, trackIds }],
  run }`, at most 10 groups and 5,000 track ids per call (the page sends
  more groups as further calls of the same run). For each group in order it
  calls the existing `createPlaylistFromTrackIds` with `sharing: 'private'`
  (which already splits past 500 into "(1/2)", "(2/2)" through its caller's
  chunking; reuse `splitIntoChunks` and the part-title helper the merge
  route uses), with `SC_WRITE_PACING_MS` between writes. Answers one row per
  group: `created` with the playlist ids and counts, or `failed` with a
  fixed phrase. A failed group does not stop the later ones; a 429 after
  retries does, and the rest come back as `not_started`.
  - Track ids are re-read with `getTracksByIds` first, as Set → Playlist
    does, so a blocked or deleted track is reported as `missing` instead of
    silently shortening a playlist.
  - `markRunStart('split-by-genre')` as the last middleware, and the page
    sends `run: { id, total, index, chunks }` from `startRun`
    (`frontend-UI/src/lib/run-id.ts`), so the job-platform instrumentation
    sees it like the other write routes. Read
    `docs/plans/job-platform/contracts/README.md` before writing the route.
  - Its own per-user limiter (`createUserLimiter`, mounted after
    `authenticateUser`), because one run is several calls and would spend
    the shared 20/hour write budget.
  - One `OperationLog` row per call, `action: 'split-by-genre'`,
    `trackIds` set, group count and source kind in metadata. No titles or
    genre text in logs.

New playlists are private. Titles default to `<source name> · <label>`
("Likes · House"); the user can edit each before creating. Titles are plain
text (`stripControlChars`, never `.escape()`).

No schema change, no new table, no App Service setting.

## Page (`frontend-UI/src/app/(app)/split-by-genre/page.tsx`)

Built from the primitives and `docs/internal/DESIGN-SYSTEM.md`
(`PageContainer`, `PageHeader`, `ToolLayout`, `Panel`, `ActionBar`,
`ResultPanel`, `PlaylistPicker`, `SelectableList`, `Field`, `Select`,
`ConfirmDialog`, `useAnnounce`). Read `.claude/rules/frontend-ui.md` first.

1. **Source.** "Liked tracks" or pick one playlist (`PlaylistPicker`). Check
   which existing read carries `genre` and `tag_list` for each: Sort Likes'
   likes read does; for a playlist use `GET /api/playlists/:id`. If the
   cached likes read drops those fields, add them there instead of making a
   new read.
2. **Groups.** After classifying: a list of groups, largest first, each a
   checkbox row with label, track count, how many came from tags, and an
   editable title. A switch for Family / Subgenre and the minimum group
   size. An "Ungrouped" row that cannot be ticked, with a disclosure listing
   its tracks. A summary line: "1,240 tracks, 1,102 in 14 groups, 138
   ungrouped". Expanding a group lists its tracks (first 50, then "show
   all") so a wrong placement is visible before anything is created.
3. **Create.** "Create N playlists" in a sticky `ActionBar` offset by
   `--mobile-nav-h`, then a `ConfirmDialog` that states the count, that they
   will be private, and that the source is not changed. A determinate
   `ProgressBar` while it runs.
4. **Result.** `ResultPanel status=` with one line per group: created (link
   to the playlist), failed, not started, and any missing tracks. Announced
   through `useAnnounce`.

Selection, titles and the grouping mode are page state only; nothing is
stored. Pure logic (folding small groups, default titles, chunking groups
into calls) goes in `frontend-UI/src/lib/genre-split.ts` so it is unit
tested without a browser.

## Tests

- `tests/genre-split.test.js`: `classifyTrack` (genre wins over tags, tag
  order, quoted multi-word tags, empty and non-genre text gives ungrouped,
  `via`).
- `tests/routes/genre-split.test.js`: both routes refuse a non-admin; a
  cross-site form post dies at the validator; array-for-string and oversized
  bodies are 400; validator runs before the limiter; `split` creates in
  order, paces only between writes, reports a failed group and continues,
  stops on 429 with `not_started`, reports missing ids, never calls a
  playlist PUT on an existing playlist, never calls unlike.
- `tests/routes/admin-auth.test.js` already fails if an admin route lacks
  the pair; make sure the new routes are covered by it.
- `frontend-UI/e2e/genre-split.unit.spec.ts`: folding, titles, chunking.
- `frontend-UI/e2e/split-by-genre.spec.ts` at all four widths: non-admin
  sees "Not available"; admin flow with mocked API from source to result;
  zero serious or critical axe violations; no horizontal overflow; the
  action bar clears the mobile tab bar.

## Order of work

1. `genre-split.js` + its tests (move the tag parser, keep growth's tests
   green).
2. `classify` route + tests.
3. `split` route + tests.
4. `genre-split.ts` + unit spec.
5. Page + e2e spec; view every state by eye at Cole's width (below `lg`),
   desktop and 360, light and dark; then `/fresh-eyes`.
6. `.claude/rules/genre-split.md` (admin-only note, how to open it up, the
   never-changes-the-source rule), a line in `docs/decisions.md`, STATE via
   `/handoff`.
7. `npm run verify:full` once at the end; PR; merge when Verify is green
   (ship policy allows: no SQL, settings, retention, auth or token code is
   touched); wait for the deploy; `/verify-deploy`.

## Done means

- Live commit on `/health` equals the merge commit, `/split-by-genre/`
  loads for Cole and shows "Not available" signed out.
- The classify step is run live on Cole's likes (read-only) and the group
  counts are in the report.
- **Not run without Cole saying so:** the create step on his real account.
  It writes playlists to SoundCloud; the report says plainly that it was
  not run live, with the exact clicks to run it.

## Open points to settle while building, not before

- Whether SoundCloud's `track_count`-style limits make 10 groups per call
  too many inside one request; if a run of 10 creates passes about 60
  seconds, lower the cap and let the page send more calls.
- Whether subgenre view should show the family as a heading. Decide by
  looking at it with real data.

## Not in this plan

Appending to existing playlists, re-running to top up earlier results,
moving or unliking tracks after the split, a model of any kind, and
opening the tool to everyone.
