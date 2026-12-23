---
paths:
  - "server/routes/admin.js"
  - "server/middleware/adminAuth.js"
  - "server/lib/catalog-reads.js"
  - "frontend-UI/src/components/admin/**"
  - "frontend-UI/src/app/admin/**"
  - "frontend-UI/src/lib/csv.ts"
  - "frontend-UI/src/lib/export.ts"
  - "frontend-UI/src/lib/resolver/csv.ts"
  - "tests/routes/admin-*"
  - "tests/csv-guard-parity.test.js"
---

# Admin routes and console

- Every admin route is `authenticateUser` then `adminAuth`, which fails
  closed on an empty `ADMIN_IDS`; `tests/routes/admin-auth.test.js` fails for
  a route without the pair. The console's `isAdmin` gate is not the boundary.
- Catalog listings go through `server/lib/catalog-reads.js` (faster shapes,
  two caches; its header explains). CSV exports and `action=` keep the plain
  SQL. After touching either, run
  `tests/routes/catalog-reads.integration.test.js` (`TT_TEST_DATABASE_URL`).
- `/feedback/*` (retired beta survey, `BetaSignup`; its response list is
  reachable by URL only) and `/feedback-items*` (the live form) are different
  tables. Do not tidy one into the other.
- The feedback `PATCH` writes `status` and `adminNote` only and refuses an
  empty patch (`updatedAt` would move and the row look freshly triaged).
- The console's writes are Re-resolve (≤200 ids) and feedback triage. Flags
  are never changed from the console.
- `frame-src https://w.soundcloud.com` is allowed on the `/admin` and
  `/sort-likes` documents only (`server/middleware/security.js`,
  `tests/routes/csp-admin-frame.test.js`).
- The console is eight hash-routed views (`components/admin/types.ts`); live
  views poll every 30 s and keep stale data on screen, never a skeleton
  flash. Feedback and Experiments take no period.

## CSV formula guard

Every admin CSV goes through `sendCsv` → `csvCell` in `routes/admin.js`; in
the browser the one definition is `csvEscape` in `frontend-UI/src/lib/csv.ts`.
Do not add a CSV route or export with its own escape. A string a spreadsheet
could read as a formula gets a leading apostrophe; numbers are never prefixed.

"Could read as a formula" is one pattern, `CSV_FORMULA_PREFIX_RE`, written
out in both files and held identical by `tests/csv-guard-parity.test.js`. It
matches a leading tab, CR or LF, and otherwise skips what a spreadsheet does
not show or may trim (spaces of any width, control characters, the common
zero-width and direction marks, a stray BOM) and then looks for `=`, `+`, `-`, `@` or their
full-width forms `＝ ＋ － ＠`. The reasons: OWASP's list names the line feed and
the full-width forms ("may be interpreted as formulas in some locales");
Google's TRIM help says "Google Sheets trims text input into cells by
default"; LibreOffice's CSV import has a "Trim spaces" option. Whether Excel
or a Sheets *import* evaluates ` =1+1` is not established by any
documentation found, so the leading-space case is defence in depth, not a
known exploit. The value is never changed, only prefixed, and a trigger that
is not the first visible character (`a=b`, `re-edit`, `x@y.z`,
`Artist - Title`) is left alone. Not covered: OWASP notes Excel may drop the
apostrophe when a CSV is saved and reopened, and suggests a tab prefix
instead, which would put a tab in the data. Nor is a reader that splits on
semicolons: `a;=1+1` is one safe cell in a comma file, but split on `;` its
middle starts with `=` (shown with a CSV parser; not tried in Excel with a
semicolon list separator). Rarer invisible characters (U+061C, variation
selectors, tag characters) and other compatibility forms of the operators are
not matched either. Tests:
`tests/routes/admin-catalog.test.js`,
`tests/routes/admin-csv-adversarial.test.js`,
`tests/routes/admin-feedback.test.js`,
`frontend-UI/e2e/export-csv.unit.spec.ts`,
`frontend-UI/e2e/export-csv-adversarial.unit.spec.ts`,
`frontend-UI/e2e/resolver-csv.unit.spec.ts` and
`frontend-UI/e2e/link-resolver-export.spec.ts` (clicks Export CSV and reads
the saved file).
