---
paths:
  - "frontend-UI/src/app/**/split-by-genre/**"
  - "frontend-UI/src/lib/genre-split.ts"
  - "server/lib/genre-split.js"
  - "tests/genre-split.test.js"
  - "tests/routes/genre-split.test.js"
---

# Split by Genre

**Admin-only for now (Cole, 2026-12-23).** Reachable by URL only
(`/split-by-genre`): it is not in `NAV`, the dashboard's `FEATURES`,
`TOOL_RANKING` or the recent-tools slugs. Both routes run
`authenticateUser, adminAuth` first, and the page mounts the tool (and every
request it makes) only when `/api/auth/me` says `isAdmin`; anyone else gets
"Not available". To open it to everyone, add it to those four lists and drop
`adminAuth` from the routes.

- **It only ever creates.** `POST /api/playlists/split` makes new private
  playlists and never writes to a playlist that existed before the call,
  never unlikes and never deletes. `tests/routes/genre-split.test.js` pins
  that; do not add an "append to existing" or "unlike after" step without
  Cole.
- A track's group comes from `classifyTrack` (`server/lib/genre-split.js`):
  the `genre` field through `canonicalizeGenre`, then the tags in order,
  otherwise ungrouped. No title guessing and no model. One group per track.
  The rules stay on the server (`POST /api/genres/classify`); the browser
  has no copy of the table.
- Ungrouped tracks are listed on the page and never sent to the split route.
- Sources are likes or one playlist (Cole, 2026-12-23). Groups are families
  by default with a subgenre switch; a subgenre under the chosen minimum
  joins its family's group (`buildGroups` in `lib/genre-split.ts`).
- Request sizes: `express.json()` takes 100 kB, so the page plans classify
  calls by size (`planClassifyCalls`) and sends at most 4 playlists or about
  1,200 tracks per split call (`planSplitCalls`). The server caps are 2,000
  tracks, and 10 groups or 5,000 ids. The page cuts groups past 500 tracks
  into "(i/n)" parts itself; `planGroupParts` on the server is the guard for
  a client that does not.
- Track ids are read back before any write; one SoundCloud no longer serves
  is `missing` on its row. A failed group does not stop later ones; a rate
  limit or an outage does, and the rest are `not_started`.
- A retry never copies: the page remembers each playlist a run created, or
  sent and got no answer for (`doneParts`, keyed by group and part), skips
  them, and unticks a group with nothing left to send. A lost answer is an
  `unknown` row ("may or may not exist"), never "not started". Ticking a
  finished group again is the one way to make a second copy.
- Limiters are per user (`genreClassifyLimiter`, `genreSplitLimiter`).
- Not yet seen live: a real create run (it needs Cole's account).
