---
paths:
  - "server/routes/api.js"
  - "server/lib/playlist-*.js"
  - "frontend-UI/src/app/**/playlist-*/**"
  - "frontend-UI/src/app/**/combine/**"
  - "frontend-UI/src/app/**/library-audit/**"
  - "frontend-UI/src/app/**/activity-to-playlist/**"
  - "frontend-UI/src/app/**/recently-played/**"
  - "frontend-UI/src/lib/playlist-covers.ts"
  - "frontend-UI/src/components/playlists/**"
  - "tests/routes/playlist-*"
---

# Playlist writes, keyword search and covers

SoundCloud has no per-track delete: every edit replaces a playlist's whole
track list. The guards below exist because each failure deleted, or would
have deleted, users' tracks. Reasons are commented in
`server/lib/playlist-transfer.js` and at the routes in `server/routes/api.js`.

- **Every full-list write reads through `readPlaylistForRewrite`.** A read
  shorter than the playlist's own `track_count` throws
  `PlaylistReadIncompleteError` (409 `PLAYLIST_READ_INCOMPLETE`; bulk-remove
  reports that playlist as an error row and continues). Never loosen it.
- **Rewrite reads are all-access** (`access=playable,preview,blocked`),
  because SoundCloud's default hides blocked tracks while `track_count`
  counts them: the guard refused 101 of 148 PUTs in production. Everything
  else keeps the default read. A short read that survives all-access is still
  refused and logs `[playlist-rewrite] refused short read` (deleted or
  private entries; loosening that, "design B", waits on how often the log
  shows it).
- **Appends never write less than the existing list**: `writeGrowingPrefix`
  with `floor = existingIds.length`. A target already over 500 is refused
  with 409 before any write (`assertAppendable`). Users: merge into existing,
  from-likes into existing, `createOrAppendTrackIds`, Sort Likes apply.
- **`PUT /api/playlists/:id` drops only ids the client names in `remove`**
  (≤500, count-aware). Once blocked tracks were readable, a client that had
  not loaded them would have deleted them. An id the server read that is in
  neither list: 409 `PLAYLIST_OUT_OF_SYNC`. Pages that PUT read with
  `?access=all`; playlist-modifier resets its list only on that code.
- Merge & Delete deletes nothing unless every source track is in the written
  playlists (`findUncopiedSources`). Merge says "Nothing was changed" only
  when no write was attempted (`writeAttempted` is set before each write).
- Bulk writes read with `mapWithConcurrency`, then write one at a time with
  `SC_WRITE_PACING_MS` between writes only.
- A keyword-search match is one occurrence (playlist, track, position). The
  removal can only name track ids, so the UI selects duplicate copies inside
  one playlist as a unit and says so. Results cap at 2,000 (`capped: true`).
- `/api/library/audit` and `/api/playlists/search-tracks` page by `offset`
  over the cached list (`lib/playlist-pages.js`): SoundCloud's `/me/playlists`
  ignores `offset` and returned page 1 every time. Both are on
  `libraryReadRateLimiter`, not the shared write budget.
- A copy of a private playlist is private. Clone-a-user's-likes keeps the
  follow gate (`assertFollowedUser`, 403 `NOT_FOLLOWED`).
- Covers (`GET /api/playlists/covers`) are a lazy, bounded second read, by
  design in `server/lib/playlist-covers.js`. Do not move them into
  `loadCachedPlaylists`: that is the per-playlist fan-out its comment warns
  about.
- Not yet seen live: that `track_count` includes blocked tracks. If it does
  not, the all-access read comes back longer and the guard refuses.
