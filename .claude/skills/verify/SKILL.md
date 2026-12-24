---
name: verify
description: Verify a Track Toolkit change by running the real app and trying to break it, in a fresh clone, worktree or cloud session, before saying it is done. Skip for docs-only changes.
---

Setup needs no real secrets: `npm ci && npm --prefix frontend-UI ci`. Tests take
dummy values from `tests/setup-env.js`; do not read `.env` or `server/.env`.

For each change:

1. Run `bash scripts/check.sh` and quote its final lines.
2. Server change: find the test in `tests/` or `tests/routes/` that covers it, and
   add one if none does. For a bug fix, show it failing before the fix.
3. Frontend change: `npm --prefix frontend-UI run build`, then
   `npm --prefix frontend-UI run test:e2e` (e2e serves `out/`, so build first; the
   API is faked). Set `E2E_PORT` if port 4173 is taken. The full run takes several
   minutes: run it in the background.
4. Run the real app: `node scripts/start-local.mjs --smoke` (build first to include
   pages). It starts Express against a throwaway Postgres, needs a Postgres server
   on PATH, and ends with `N of N checks passed`. `PORT` defaults to 4310.
5. Exercise the changed flow: `node scripts/start-local.mjs` stays up and prints a
   signed-in cookie for `curl` and the browser. For UI, check 1280 and 390 wide.
   Anything that needs SoundCloud answers with an error here (outbound
   connections are blocked), so those flows are "not tested": say so.
6. Try to break it: bad input, no cookie, a count of 0, the same action twice,
   reload midway. Show the response.
7. Report the exact commands, what you saw, and what was not tested. Never report
   a pass you did not see.

Never as part of verifying: sign in to SoundCloud or use any real account or
token; follow, like, repost or write a playlist; point anything at the Azure or
Neon database; run `prisma db push` or `migrate`, `az`, `infra/deploy.sh` or the
scripts in `server/scripts/`; remove the outbound block to make a flow pass.

After a merge to `main` (production): wait for the "Deploy to Azure App Service"
run to succeed, then `curl -s https://tracktoolkit.com/health` must show `commit`
equal to the merge commit. A merge that only touches the paths the deploy
workflow ignores does not deploy; there, check the commit is on `origin/main`.
