---
paths:
  - "frontend-UI/src/app/**/downloads/**"
  - "frontend-UI/src/lib/download-*.ts"
  - "frontend-UI/src/lib/gate-*.ts"
  - "frontend-UI/src/components/downloads/**"
  - "frontend-UI/src/components/GateUsageReporter.tsx"
  - "server/lib/download-*.js"
  - "server/lib/gate-results.js"
  - "tests/routes/download*"
---

# Downloads

The decisions are in `docs/decisions.md` (2026-10-08, 2026-11-03, 2026-11-04,
2026-11-10); the mechanics are commented in the files named here.

- The server never touches a file: it exchanges SoundCloud's own download
  URL (`isAllowedDownloadUrl`) for a CDN link. Do not add a streaming proxy.
- Folder mode (default in Chromium, `lib/download-folder.ts`) fetches each
  CDN file in the page and writes it with the File System Access API. Links
  are fetched one per call (`FOLDER_BATCH_SIZE = 1`): a signed link dies
  about 90 s after issue and a wav takes 2 to 3 minutes.
- Without folder mode, Chrome holds every automatic download after the first
  behind a prompt the page cannot see. The "Did X save?" check
  (`lib/download-queue.ts`, `DownloadCheckDialog`) is a modal on every width,
  is also painted into the helper tab, and blocks a new queue until answered.
  As a panel card it was never answered and three runs in a row stopped at
  two files. Do not turn it back into a card.
- `download-links` logs only the tracks that got a link; log a failed one and
  it shows as downloaded. The history (`GET /api/downloads/history`, admin
  only) has no table: it reads those OperationLog rows, so it means "a link
  was fetched", not "the file is on disk".
- Row checkboxes are the everyday way to pick; Auto-Download stays for
  select-all. Checkboxes, the bar and Auto-Download share `isGatePick`.
  Droploud and Cobrand gates appear only when the extension lists them in
  `localStorage['sc-toolkit-ext-gates']`, and a confirmation says what those
  gates do from the person's own accounts before anything is sent.
- What a track's download situation is, is decided only by
  `lib/download-status.ts`.
- Gate outcomes reach the server through the page (`GateUsageReporter` to
  `POST /api/downloads/gate-results`), because the extension never calls the
  server: only if a Track Toolkit tab is open during the run or before the
  next run replaces the stored results.
- `DOWNLOAD_ALLOWLIST` plus admins get `canDownload`
  (`server/lib/download-access.js`, one definition).
