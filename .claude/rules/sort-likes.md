---
paths:
  - "frontend-UI/src/app/**/sort-likes/**"
  - "frontend-UI/src/lib/sort-session.ts"
  - "frontend-UI/src/components/sort/**"
  - "server/lib/sort-likes.js"
  - "tests/routes/csp-sort-likes.test.js"
---

# Sort Likes

**Admin-only for now (Cole, 2026-11-16).** Reachable by URL only: it is not
in `NAV`, the dashboard's `FEATURES`, `TOOL_RANKING` or the recent-tools
slugs. All three routes run `authenticateUser, adminAuth` first, and the page
mounts the tool (and every request it makes) only when `/api/auth/me` says
`isAdmin`; anyone else gets "Not available". To open it to everyone, add it
back to those four lists and drop `adminAuth` from the routes.

- The session is localStorage only (`track-toolkit-sort-session-v1`, decision
  2026-11-16); nothing is written to SoundCloud before the commit. Logic and
  its tests: `lib/sort-session.ts`, `e2e/sort-session.unit.spec.ts`.
- `POST /api/sort/apply` appends through `readPlaylistForRewrite`,
  `assertAppendable` and `writeGrowingPrefix` and answers `filedTrackIds`,
  the only ids the client may unlike. A track is unliked only if every
  destination it was marked for filed it.
- Its limiters are per user (`createUserLimiter`): one session is a
  dozen-plus calls and would spend the shared 20/hour budget.
- Two preview players exist on purpose until Cole picks one ("own" and
  "embed", `components/sort/PreviewPlayer.tsx`). The `/sort-likes` document
  has its own CSP (`isSortLikesPagePath` in `server/middleware/security.js`).
- Not yet seen live: the `/tracks/{id}/streams` response shape (from
  SoundCloud's spec), the embed postMessage protocol, hls.js on an HLS-only
  track.
- The page keeps the visible list array stable while its tracks are
  unchanged: a new array resets `useListSelection`'s shift-click anchor.
