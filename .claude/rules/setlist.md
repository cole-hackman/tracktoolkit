---
paths:
  - "frontend-UI/src/app/**/set-to-playlist/**"
  - "frontend-UI/src/lib/setlist.ts"
  - "frontend-UI/src/lib/library-match.ts"
  - "server/lib/setlist.js"
---

# Set to Playlist

- **Never fetch 1001Tracklists from the server.** It answers a plain request
  with a captcha (checked 2026-11-02); getting past that is circumventing a
  bot check. The tool works on text the user pastes from their own browser,
  and `sourceUrl` is printed in the description, never requested. Do not call
  its `/ajax/get_medialink.php` in bulk either (`docs/internal/LANDMINES.md`).
- Parser and ranking: `frontend-UI/src/lib/setlist.ts` with `library-match.ts`,
  pinned against two real sets in `e2e/fixtures/setlists/`.
- Only a confident, fully playable match is pre-selected; every line not
  added is listed with its reason. Labels and titles are plain text
  (`stripControlChars`, never `.escape()`).
- `SC_PLAYLIST_DESCRIPTION_MAX` (4000) is unverified: SoundCloud's spec
  documents no limit.
