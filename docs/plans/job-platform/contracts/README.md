# Job platform contracts

Status: **proposed, not yet accepted.** Cole accepts them by merging the pull
request that adds this folder. After that, a change to any file here is a pull
request that names every work stream it touches.

These are the interfaces the platform's parts are built against, so that the
parts can be built at the same time. The Go code will live in a separate
public repository (name still open); these files are copied there when it is
created, and this folder remains the copy the web app is checked against.

| # | Contract | File | Written by | Read by |
|---|---|---|---|---|
| C1 | Database schema | [schema.sql](schema.sql) | job model | budget, queue, telemetry, checker, web, browser |
| C2 | Job API, browser to web app | [job-api.openapi.yaml](job-api.openapi.yaml) | web | browser |
| C3 | Wake message and queue runtime | [wake.schema.json](wake.schema.json), [runtime.go](runtime.go) | queue | job model, simulator, checker |
| C4 | Rate-budget API | [budget.proto](budget.proto) | budget | job model, simulator, checker |
| C5 | Token endpoint | [token-api.md](token-api.md) | web | job model, simulator |
| C6 | SoundCloud client and simulator admin API | [scclient.go](scclient.go), [sim-admin.openapi.yaml](sim-admin.openapi.yaml) | simulator | job model, checker |
| C7 | History format for the checker | [history.schema.json](history.schema.json) | checker | job model, simulator |
| C8 | Trace file format | [trace.schema.json](trace.schema.json) | baseline | simulator |
| C9 | Metric and span names | [telemetry.md](telemetry.md) | telemetry | all |
| C10 | Flags and operation-log fields | [cutover.md](cutover.md) | web | telemetry, browser |

C8 and the operation-log half of C10 are implemented by the phase-one
instrumentation (`server/lib/run-info.js`, `server/lib/sc-call-summary.js`,
`server/lib/job-trace.js`). Everything else describes code that does not exist
yet.

## Shared vocabulary

- **Job**: one thing a user asked for ("unlike these 2,000 tracks").
- **Item**: one intended change at SoundCloud (unlike one track, write one
  playlist's list).
- **Slice**: one worker's turn on a job.
- **Attempt**: one HTTP call for one item.
- **Kind**: `bulk_unfollow`, `bulk_unlike`, `bulk_unrepost`, `bulk_like`,
  `likes_to_playlist`, `playlist_clone`, `playlist_merge`. The matching
  operation-log actions are in [cutover.md](cutover.md).
- **Engine**: `inline` (today's request handlers), `pgqueue` (the Postgres
  queue), `broker` (the log-based broker).
- Codes are fixed words. No contract carries free text from an error, a title
  or a username.

## A reading that is not Cole's own words

Cole decided on 2026-12-22 to ask SoundCloud whether a bulk job may continue
after the user leaves, and to build meanwhile. Until SoundCloud answers, these
contracts assume the conservative position: **unlike, unfollow, unrepost and
playlist jobs may continue in the background; like jobs may not outlive the
user's session.** Cole did not state that position himself. It appears as
`session_bound` in C1 and C2 and as a refusal reason in C4 and C5, and each
place is marked "session rule". If the answer or Cole's decision differs,
those are the places to change; nothing else depends on it.

## Decisions made while writing these, for Cole to confirm

Each is argued in the file named.

1. The job tables live in the `public` schema as ordinary Prisma models; only
   the queue library's own tables get a separate schema (`schema.sql`).
2. The budget API is gRPC between Go services, not HTTP and JSON
   (`budget.proto`).
3. A job's deadline is seven days after submission for background kinds, and
   a session-bound job never parks (`schema.sql`, "Deadline"). The seven days
   is a placeholder for Cole to set.
4. The trace carries an `incomplete` flag beside the outcome, which the plan's
   example line did not have (`trace.schema.json`).
5. The start marker is an operation-log row with a `read:` action
   (`cutover.md`).
