---
paths:
  - "tests/**"
  - "frontend-UI/e2e/**"
  - "frontend-UI/playwright.config.*"
  - "scripts/check.sh"
  - ".github/workflows/verify.yml"
---

# Running the test suites

- `npm run verify` (Jest, `lint:server`, tsc + next lint, contrast) is what
  the PR "Verify" check and the Stop hook run through `scripts/check.sh`.
  `npm run verify:full` adds `next build` and Playwright. The deploy workflow
  runs Jest and the build only.
- The e2e suite runs against `frontend-UI/out/` at 1280/430/390/360 and
  asserts zero serious or critical axe violations and no horizontal overflow.
  Build first: a stale `out/` tests stale code.
- Each worktree needs its own `E2E_PORT` (default 4173).
  `reuseExistingServer` adopts anything listening, so `e2e/global-setup.mjs`
  aborts when the server on the port is serving another checkout's `out/`
  and prints the `lsof` command to find it.
- Read the Playwright summary for `failed`, not only `passed`: failing names
  print above the `N passed` line. Check the exit code.
- A Jest test that opens its own server binds it explicitly:
  `app.listen(0, '127.0.0.1', done)`. `tests/setup-loopback.js` explains the
  macOS port collision behind that.
- Fake-timer tests of `soundcloud-client` use `advanceTimersByTimeAsync` and
  attach `.rejects` before advancing.
- Integration suites need `TT_TEST_DATABASE_URL` pointing at a throwaway
  database on localhost with `test` in its name (`tests/setup-env.js` stops
  the run otherwise) and skip without it, so no workflow runs them:
  `tests/routes/token-lifecycle.integration.test.js`,
  `catalog-reads.integration.test.js`,
  `experiment-readout.integration.test.js`,
  `downloads-usage.integration.test.js` (`--runInBand` when two run together),
  `tests/job-trace.integration.test.js` (the baseline SQL against the trace
  exporter; it touches only users whose id starts with `jt-`).
- `tests/setup-env.js` supplies dummy SoundCloud credentials so `npm test`
  loads on a fresh clone; do not remove it.
