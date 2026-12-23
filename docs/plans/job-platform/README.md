# Job platform: phase one

Written 2026-12-23. This folder is the engineering record of moving Track
Toolkit's bulk SoundCloud operations off the web request and onto a durable
queue with workers. Phase one builds none of that. It measures the system as
it is and fixes the interfaces the later phases are built against.

## The problem

Every bulk tool is an ordinary HTTP request that the browser waits on. The
larger ones (bulk unlike, like, unfollow, remove reposts) are split by the
browser into requests of up to 100 items.

- **Nothing survives a restart.** The list of ids and the position in the loop
  are local variables of a request handler. A deploy, a settings change or a
  crash ends the run, and because the operation-log row is written when a
  request ends, a run that was cut off leaves no record at all.
- **Nothing is shared between users.** SoundCloud's published limits are per
  application: about 100 requests a minute, and 500 like-related requests per
  24 hours, with listing likes counted in the same 500. Each request here
  paces itself with fixed sleeps and knows nothing of the others.
- **The app does not know how much allowance is left.** Until phase one it
  recorded none of SoundCloud's rate-limit headers, and `server/lib/pacing.js`
  still describes the limits as undocumented.

Two facts shape the design and are easy to lose:

1. The real workload is small. Correctness is shown on real traffic. Scale is
   shown later by replaying real job traces against a simulator, and is always
   labelled as replay.
2. SoundCloud, not compute, limits throughput. No number of workers raises a
   per-application allowance. What a queue can change is: allowance no longer
   spent on retries that cannot succeed, a fair share between users, a job
   that waits for a reset and then finishes, and an honest finish time.

## What phase one delivers

| # | Deliverable | Where |
|---|---|---|
| 1 | A run id per user-level action, a start marker per write request, and a summary of SoundCloud calls, all in the existing `operation_logs.metadata` column | `server/lib/run-info.js`, `server/lib/sc-call-summary.js`, `server/lib/analytics.js`, `frontend-UI/src/lib/run-id.ts` |
| 2 | One read-only baseline query | `docs/sql/analysis-job-baseline.sql` |
| 3 | A trace exporter | `scripts/export-job-trace.mjs`, `server/lib/job-trace.js` |
| 4 | The ten contracts | [contracts/](contracts/README.md) |
| 5 | The baseline report | [baseline.md](baseline.md) |
| 6 | A skeleton for the design note Cole writes | [design-note-skeleton.md](design-note-skeleton.md) |

Phase one changes no behaviour for users, adds no table or column, and costs
nothing.

## How the instrumentation works

**Run id.** When the user confirms a bulk action the page makes one id
(`startRun` in `lib/run-id.ts`) and sends `run: { id, total, index, chunks }`
with every request. The server validates the whole value
(`checkRunField`) and treats it as optional, so the Chrome extension and an
old cached page keep working.

**Start marker.** `markRunStart(action)` is the last middleware on the seven
write routes. It writes a `read:run-start` row without waiting for it and
puts the run on the request's token context. A request the handler answers
without logging has its marker annotated with the status, the time taken and
the call summary: under 500 that is a refusal (the per-user lock's 409), and
500 or over it is a failure, which clone and from-likes do not log and which
is counted as a failed request of its job. A client that leaves before an
answer is marked `clientGone`. A marker with no finishing row and no
annotation is a request that was cut off. Why this mechanism and not a table, a new action prefix or
a log line: [contracts/cutover.md](contracts/cutover.md), section 3.

**Call summary.** `fetchWithTimeout` is the one function every SoundCloud
request passes through, and it already counted round trips. It now also
records status, latency and the `X-RateLimit-*` and `Retry-After` headers into
the per-request metrics object. Missing, `-1`, `0` and non-numeric header
values are counted as unusable and otherwise ignored.

**No handler changed.** `logOperation` reads the run and the summary from the
token context and adds `metadata.run` and `metadata.sc` to the row it was
already writing. The summary is taken, not copied, so two rows from one
request never count a call twice.

**What is recorded.** Counts, durations and the numbers SoundCloud sends in
its rate-limit headers. No URL, no id beyond what the row already held, no
response body, no token. `tests/sc-call-summary.test.js` asserts that every
leaf of a summary is a number.

**What it cannot fail.** Recording is wrapped so that it cannot throw into a
SoundCloud call, and the marker cannot throw into or delay a request, even
when the database or the console is failing (`tests/run-info.test.js`).

## What a job is, for every number in this project

The rows of one user and one action that share `run.id`; or, when the client
sent no run, the single row. A request that failed with a 5xx and wrote no
row is counted through its start marker. Rows from before the
instrumentation carry no run and are not jobs: stitching them together by
time would be a guess. The
query and the exporter both select rows by `createdAt` and then group, so
their job counts are equal for the same window
(`tests/job-trace.integration.test.js` runs both against the same rows).

## Overlap with other branches

`feat/bulk-run` was read against `origin/main` before the run id was
designed. Despite its name it changes only the downloads queue
(`downloads/page.tsx`, `DownloadQueue.tsx`, `GateRun.tsx`, `lib/gate-run.ts`
and their tests). It touches no bulk route and none of the pages changed
here, so the two merge without conflict.

The Chrome extension (private repository) calls one of the seven routes,
`POST /api/playlists/from-likes`, with `trackIds` and `title`. It sends no
`run`, which the route accepts.

## Decided by Cole, 2026-12-23

The nine questions the contracts raised, each answered as recommended. They
are also in `docs/decisions.md`.

1. **Background jobs for likes.** Like jobs may not outlive the user's
   session until SoundCloud answers. Playlist jobs may continue in the
   background (contracts/README.md, "session rule").
2. **Postgres schema.** Job tables in `public` as Prisma models; only the
   queue library's tables in a schema of their own (contracts/schema.sql).
3. **The start marker** stays an operation-log row with the action
   `read:run-start` (contracts/cutover.md).
4. **A job's deadline** is seven days after submission for background kinds
   (contracts/schema.sql).
5. **A playlist title may be held in `jobs.params`** for as long as the job
   row lives. It is the one piece of user text the job tables hold
   (contracts/schema.sql).
6. **The export shows `jobs` and `job_items`.** `job_events`, `job_outbox`
   and `rate_grants` are export exceptions (contracts/schema.sql).
7. **The budget API is gRPC** between the Go services (contracts/budget.proto).
8. **The token route is protected by its signature only** for now, with no
   network restriction (contracts/token-api.md).
9. **The size buckets** are frozen only once the size distribution is
   measured (contracts/telemetry.md).

## Not in phase one

No worker, queue, Go code or cloud resource. No change to how any bulk tool
behaves. `server/lib/pacing.js` and the rule files still call SoundCloud's
limits undocumented; correcting them waits for the headers to say which
limits apply to this app.
