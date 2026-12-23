---
paths:
  - "server/lib/flags.js"
  - "server/lib/experiment*.js"
  - "server/routes/experiments.js"
  - "docs/experiments/**"
  - "frontend-UI/src/components/FirstRunGuide.tsx"
  - "frontend-UI/src/components/admin/views/ExperimentsView.tsx"
  - "tests/**/experiment*"
---

# Flags and experiments

The design and its reasons are the header comments of `server/lib/flags.js`
and `server/lib/experiments.js`. The rules that bite:

- Do not edit a flag's key, or a running experiment's variants or weights:
  all three feed the hash and every account is reassigned. Make a new flag.
- Settings are App Service settings (`FLAG_<KEY>_PERCENT`, `_START`, `_END`,
  `FLAGS_KILL`, `EXPERIMENT_EXCLUDE_IDS`), changed by Cole, never in Bicep,
  so `infra/deploy.sh` removes them. Do not run an infra deploy mid-run.
- Agents cannot set them (`az webapp config appsettings set` is denied).
  Hand Cole the command, for example:
  `az webapp config appsettings set -n tracktoolkit -g rg-tracktoolkit --settings FLAG_GUIDED_FIRST_RUN_PERCENT=10 FLAG_GUIDED_FIRST_RUN_START=2026-12-26T00:00:00Z FLAG_GUIDED_FIRST_RUN_END=2027-01-26T00:00:00Z`.
  The cohort is `[START, END)` on first login, both ISO-8601 with a zone;
  saving restarts the app; the readout is `final` only after END + 7 days.
  Record the dates and percent in the experiment's pre-registration.
- Every misread fails towards off (`50%` is 0, a date with no zone is no
  start, a bad end closes enrolment, one bad exclude id stops all enrolment,
  an unknown name in `FLAGS_KILL` kills every flag). After a change read the
  admin Experiments tab or the `[flags]` boot line; do not assume it took.
- An exposure is written only by `POST /api/experiments/exposure`, called by
  the page at the moment it renders the difference. `/api/auth/me` lists
  candidates and writes nothing. A new page that needs an arm must call the
  route itself or its users see a variant with no row.
- Exposures are a table, not an operation-log action; the unit is the
  SoundCloud id; one look (no comparison until the readout is `final`);
  staged rollouts halt by hand (`docs/experiments/staged-rollout-runbook.md`).
- `tests/routes/experiment-readout.integration.test.js` needs
  `TT_TEST_DATABASE_URL` (`--runInBand` beside the downloads integration
  suite); `tests/experiment-docs.test.js` fails when the document's action
  list drifts from `WRITE_ACTIONS`; `e2e/first-run.spec.ts` checks that the
  controls the "Start here" panel names still exist.
- `/dashboard/?first-run=preview` shows the panel to an admin without
  enrolling them.
