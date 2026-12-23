# Contract C10: flags and operation-log fields

Status: the operation-log fields in sections 2 to 4 are **implemented** by the
phase-one instrumentation. The flags and the platform's own log row (sections
1 and 5) are proposed.

`operation_logs` stays the one place the before-and-after comparison, the
public figures and the rollout gate read from. A platform job therefore
writes the same row, with the same action name, that the inline route writes
today.

## 1. Flags (proposed)

One rollout flag per job kind, defined in `server/lib/flags.js` and set by
Cole as App Service settings. A flag's key is never edited once it exists.

| Kind | Flag key | Operation-log action (`guard.actions`) |
|---|---|---|
| `bulk_unfollow` | `jobs-bulk-unfollow` | `bulk-unfollow` |
| `bulk_unlike` | `jobs-bulk-unlike` | `bulk-unlike` |
| `bulk_unrepost` | `jobs-bulk-unrepost` | `bulk-remove-reposts` |
| `bulk_like` | `jobs-bulk-like` | `bulk-like` |
| `likes_to_playlist` | `jobs-likes-to-playlist` | `from-likes` |
| `playlist_clone` | `jobs-playlist-clone` | `clone` |
| `playlist_merge` | `jobs-playlist-merge` | `merge` |

- An account's path is decided when it submits: flag on, `POST /api/jobs`;
  flag off, the inline route. No job is ever run by both.
- The rollout gate (`rolloutGate` in `server/lib/experiments.js`) counts every
  row of the flag's actions. During a rollout that mixes inline and platform
  rows, so **the gate must take an engine filter** and judge
  `metadata.engine` in (`pgqueue`, `broker`) alone. That change is part of
  the web integration work, not of phase one.
- Shadow mode has its own flag, `jobs-shadow`, with no guard: a shadow job
  writes no operation-log row.
- `infra/deploy.sh` removes every flag setting. No infrastructure deploy
  while any of these is above 0.

## 2. `metadata.run` (implemented: `server/lib/run-info.js`)

Stamped by `logOperation` on the finishing row of the seven write routes.

```json
{ "v": 1, "req": "<uuid>", "id": "<run id>", "total": 250, "index": 2, "chunks": 3 }
```

| Field | From | Meaning |
|---|---|---|
| `v` | server | Shape version, 1 |
| `req` | server | One id per HTTP request, shared with that request's start marker |
| `id` | browser | One id per action the user confirmed; the same on every chunk. `^[A-Za-z0-9_-]{16,64}$`, so it is the one stored value here that is client-chosen text rather than a number. Becomes `clientRunId` in the job API |
| `total` | browser | Items planned, in the tool's own unit (tracks, users, reposts; source playlists for merge; 1 for clone) |
| `index` | browser | Which request of the run this is, from 0 |
| `chunks` | browser | Requests planned |

`id`, `total`, `index` and `chunks` come together or not at all. They are
optional in every request body (`run: { id, total, index, chunks }`): the
Chrome extension, which calls `POST /api/playlists/from-likes`, and a page
cached before the change send none, and their rows carry `v` and `req` only.
A malformed `run` is a 400 like any other invalid field.

A **job**, for every measurement, is the rows of one user and one action that
share `run.id`, or the single row when there is no `id`.

## 3. The start marker (implemented)

A row with action `read:run-start`, written when a write request passes
validation and before its handler runs:

```json
{ "run": { "v": 1, "req": "<uuid>", "...": "as above" }, "for": "bulk-unlike" }
```

`for` is the action the handler logs when it ends. When the response ends and
the handler wrote **no** finishing row, one of two annotations is added:

| Added | When | Meaning |
|---|---|---|
| `answered`, `ms`, and `sc` if any call was made | The response was sent | `answered` is the HTTP status and `ms` the time taken. Under 500 it is a refusal (the per-user run lock's 409, a guard). 500 and over it is a failure the handler does not log: clone and from-likes answer most failures this way. Such a marker **counts as a failed request of its job** in the baseline query and the trace |
| `clientGone: true` | The client left before an answer | Only that. The handler may still be running and may log later; if it does not, the request's end is unknown |

A marker with no finishing row and no annotation is a request that was cut
off: a deploy, a crash, a kill. That count did not exist before.

Limits, stated so the numbers are read correctly:

- If the finishing row's insert fails, the marker is not annotated and the
  request reads as cut off. `GET /api/admin/stats` shows failed log writes.
- A request still running when a query runs also reads as cut off.

Why a row with a `read:` action, and not a new table, a new prefix or a log
line (confirmed by Cole, 2026-12-23):

- A table needs a SQL file, a preflight entry, a cascade and an export entry.
  A row in `operation_logs` already has all four.
- A log line cannot be joined to the finishing rows by a SQL query, and the
  app's logs are kept 30 days.
- The aggregates that must not count the marker already exclude `read:%`:
  the admin tool statistics, the lifetime metrics in the retention job, the
  experiment readout, the tool-sequence analysis. A new prefix would need a
  change to each, including `server/lib/retention.js`.
- The cost: the name is a stretch (a start marker is not a read), and two
  admin views that show every `read:` row show these too: the daily
  operations chart (one more operation per write request) and the default
  Operations list.

## 4. `metadata.sc` (implemented: `server/lib/sc-call-summary.js`)

A summary of the SoundCloud calls made in the request since the previous
logged row, on every row whose request made at least one call (writes and
`read:` rows alike). Numbers only.

```json
{
  "v": 1,
  "calls": 104,
  "retries": { "r429": 3, "gateway": 0 },
  "by": {
    "likes:DELETE": {
      "n": 104,
      "st": { "200": 98, "404": 2, "429": 4 },
      "lat": [0, 3, 61, 30, 6, 0, 0, 4, 0, 0, 0],
      "to": 0,
      "ra": { "n": 3, "bad": 0, "min": 1, "max": 30 },
      "rl": { "seen": 104, "bad": 0, "limit": 500, "limitMax": 500, "remaining": 12, "reset": 1798000600 }
    }
  }
}
```

| Field | Meaning |
|---|---|
| `calls` | HTTP exchanges, re-sends included |
| `retries.r429` | Re-sends the client made after a 429 |
| `retries.gateway` | Re-sends after a 502, 503 or 504 on a GET |
| `by` | Keyed `class:METHOD`. Classes: `likes`, `reposts`, `followings`, `playlists`, `tracks`, `auth`, `other`. At most 24 keys |
| `n` | Exchanges for the key |
| `st` | Count by HTTP status. `0` is no response (a timeout or a network error) |
| `lat` | Count per latency bucket. Upper edges in ms: 50, 100, 200, 400, 800, 1600, 3200, 6400, 12800, 30000; the eleventh bucket is anything slower |
| `to` | Of the `0`s, how many were the client's own 30-second timeout (absent when none) |
| `ra` | `Retry-After` headers: `n` usable, `bad` unusable, smallest and largest in seconds (absent when none was sent) |
| `rl` | `X-RateLimit-*` headers (absent when none was sent): `seen` responses carrying any of the three; `bad` of those with an unusable limit or remaining (missing, `-1`, `0` as a limit, text, remaining above limit); `remaining` the lowest seen; `limit` and `reset` (Unix seconds) from that same response; `limitMax` the largest limit seen |

What is not known yet and the baseline will show: whether one response's
headers describe the per-minute window or the daily one, and so whether
`limit` moves between the two within a class. `limit` and `limitMax` are both
kept for that reason.

The summaries are a **lower bound** on what the application sent. Calls made
after a row is written (the background enrichment some routes start) and
calls by routes that log nothing (playlist covers, for one) are in no
summary. A failure answered without a finishing row keeps its summary on the
start marker (section 3).

## 5. The platform's row (proposed)

One row when a job ends, written by the web app's `logOperation` or by a
worker with the identical shape:

| Column | Value |
|---|---|
| `action` | The action in section 1's table |
| `status` | `success` for `succeeded`; `error` for `failed`; `partial` for `partial` and for `cancelled` with anything applied; `split` keeps its one meaning (output divided at the 500-track cap) |
| `trackCount`, `itemCount` | As the inline route sets them |
| `durationMs` | Submission to terminal state |
| `errorCode` | The job's `state_reason`, upper-cased |
| `metadata.engine` | `pgqueue` or `broker`. Inline rows carry no `engine`; a reader treats absent as `inline` |
| `metadata.jobId` | The job id |
| `metadata.run` | `{ v: 1, id: <clientRunId>, total, index: 0, chunks: 1 }`, so the job definition in section 2 holds for both engines |
| `metadata` counts | `total`, `succeeded` (applied + noop), `failed`, `skipped`, `alreadyGone` (noop), `unknown`, `rateLimited`, `parkedMs`, `slices` |
| `metadata.sc` | The same summary, summed over the job's slices |
