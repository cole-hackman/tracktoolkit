---
name: verify
description: Check a Track Toolkit change from outside, in a fresh clone or a cloud session, before saying it is done.
---

Setup needs no real secrets: `npm ci && npm --prefix frontend-UI ci`. Tests take
dummy values from `tests/setup-env.js`; do not read `server/.env`.

For each change:

1. Run `bash scripts/check.sh` and quote its final lines.
2. Server change: find the test in `tests/` or `tests/routes/` that covers it, and
   add one if none does. For a bug fix, show it failing before the fix.
3. Frontend change: `npm --prefix frontend-UI run build`, then
   `npm --prefix frontend-UI run test:e2e` (e2e serves `out/`, so build first).
   Set `E2E_PORT=4211` if port 4173 is taken.
4. Try one input that should fail (bad input, missing cookie, a count of 0) and
   show the response.
5. Never run `prisma` against a shared database, `az`, `infra/deploy.sh` or the
   scripts in `server/scripts/`.

After a merge to `main` (production): wait for the "Deploy to Azure App Service"
run to succeed, then `curl -s https://tracktoolkit.com/health` must show `commit`
equal to the merge commit. A merge that only touches the paths the deploy
workflow ignores does not deploy; there, check the commit is on `origin/main`.
