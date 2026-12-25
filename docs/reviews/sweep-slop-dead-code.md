# Review prompt: `sweep/slop-dead-code`

Review the diff of this branch against `origin/main` (`git diff origin/main...HEAD`).

## Goal of the change

Remove code that can be proven unused (files, exports, routes, helpers that
only their own tests call, leftover configuration) and merge copies of small
helpers into one. **Nothing the product does, and nothing a user sees, may
change.** Any change in behavior is a finding, however small.

## What to look for

Report every finding, each with a file and line and a concrete way it fails.

1. Anything removed that still has a user. Check for yourself, do not trust
   the commit messages: `git grep -nw <name>` across `server/`, `tests/`,
   `frontend-UI/src`, `frontend-UI/e2e`, `scripts/`, `docs/` and
   `.claude/`; dynamic or string references; barrel files; routes called by
   the browser extension (it calls only `auth/me`, `auth/login`,
   `auth/logout`, `resolve/batch` and `playlists/from-likes`).
2. The shared `formatDuration`: for each of the ten pages that had its own
   copy, compare the old body with what the page now calls, for `0`,
   `undefined`, `null`, `NaN`, negative numbers, a fractional number of
   milliseconds, and durations over an hour. Any page whose rendered text
   differs for any input is a finding.
3. `mapWithConcurrency` in the growth engine now comes from `pacing.js`:
   compare result order, what happens when a worker throws, and how many
   run at once, against the copy that was removed.
4. Every deleted test: does a remaining test cover the same behavior, or did
   it only test code deleted in the same change? Name any behavior of live
   code that lost its only test. Tests that were pointed at another function
   (`genres.test.js`): do they still assert what they did?
5. The two removed API routes and `getUserProfile`: confirm nothing else
   reaches them, and that nothing was removed from the token refresh code in
   `server/lib/soundcloud-client.js`.
6. Files the repo reserves: no change may touch `.claude/`,
   `scripts/check.sh`, `.github/workflows/`, `prisma/schema.prisma`,
   `docs/sql/`, `infra/`, `server/lib/retention.js`, `server/routes/auth.js`,
   `server/middleware/auth.js`, `server/lib/pkce.js`.
7. `docs/decisions.md`: nothing kept by a recorded decision may be removed
   (the unused animation component files are kept on purpose).
8. `CLAUDE.md` "Rules that hold everywhere" and the matching
   `.claude/rules/*.md`.

Start with a count of findings. If there are none, say so. At most three nits.
