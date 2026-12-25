# Review prompt: `sweep/tests-flake-fixes`

Review the diff of this branch against `origin/main` (`git diff origin/main...HEAD`).

This branch holds the part of the test work that does not touch the
token-lifecycle test files or the Jest timeout: items 3 to 6 and 8 below
(of item 5, only `growth-job-429-cancel`). Items 1, 2 and 7 are in
`sweep/tests-fast-stable`.

## Goal of the change

Make the Jest suite faster and remove flaky tests **without checking less**.
Only test files and the `jest` block of the root `package.json` change. No
test is deleted. A test that now asserts less than it did, or that can pass
where it used to fail, is a finding.

What was done:

1. Tests that sat through the real save-retry delays (50 + 150 + 400 ms)
   mock `sleep` from `server/lib/pacing.js`: `token-refresh` resolves at once;
   the `token-lifecycle-adversarial`, `-round3` and `-round4` files keep one
   event-loop turn per sleep.
2. `token-lifecycle-schedules`: `settle` waits one event-loop turn instead of
   four.
3. `flags`: loops that called `expect` once per id collect the offending ids
   and assert once.
4. `soundcloud-signout`: the 5-second deadline is driven by fake timers.
5. Tests that waited on a real `Retry-After` drive it with fake timers.
6. `growth-engine`: a budget that raced a real timer is driven by a mock
   clock. `stored-error-text`: a 200 ms wall-clock bound is 2 s.
7. Jest's `testTimeout` is 20 s (was the 5 s default).
8. e2e: the More-sheet axe scan runs with reduced motion; two reads wait for
   the links to exist; the gate-usage test waits for the sent set to be
   stored before reloading.

## What to look for

Report every finding, each with a file and line and a concrete way it fails.

- For each changed test: name a defect in the code under test that the old
  test caught and the new one would miss. In particular:
  - the lifecycle files: does any case that acts "inside the save-retry
    loop" still reach that window now that `sleep` no longer takes real
    time? Read `server/lib/soundcloud-client.js` around
    `PERSIST_RETRY_DELAYS_MS` and each such test.
  - `settle`: can one event-loop turn leave work pending that four turns
    drained (a timer, an I/O callback, a `setImmediate` chain)? What in the
    file would then fail, and would it fail loudly?
  - `flags`: `isDeepStrictEqual` against `toEqual`; are the same ids and the
    same conditions checked, and does a failure still name the ids?
  - fake timers: is anything now skipped that used to be awaited for real;
    are real timers restored for the tests that follow, including when a
    test fails; does `doNotFake` leave the clock the code reads untouched?
  - `growth-engine`: does the budget still expire mid-scan in the test, at
    the point the test's name says, and would the test fail if the engine
    ignored its budget?
  - the 2 s bound: would a regex that backtracks badly still fail it?
- `testTimeout`: any test that relied on timing out at 5 s to fail.
- e2e: reduced motion hides a real contrast problem only if the settled
  colours fail; do they? Waiting for a storage key: could that wait hide a
  double send?
- `.claude/rules/testing.md` (fake-timer rules for `soundcloud-client`).

Start with a count of findings. If there are none, say so. At most three nits.
