# Contract C9: metric and span names

Status: proposed. Every binary, and the web app's job routes, emits these
names and no near-duplicates. A new metric or label is a change to this file.

## Rules

- Prometheus naming, prefix `tt_`. Counters end in `_total`, durations are in
  seconds.
- **No label ever holds an id**: no user, account, job, track or playlist.
  Labels are the closed sets listed here, so the number of series is known in
  advance. An id belongs on a span, and only a job id or a hashed user key.
- `kind` is a job kind and `engine` is `pgqueue` or `broker` (the inline path
  emits nothing here; it is measured from `operation_logs`).
- `endpoint_class` is the set the web app already records:
  `likes`, `reposts`, `followings`, `playlists`, `tracks`, `auth`, `other`
  (`server/lib/sc-call-summary.js`).
- Nothing is sent to SoundCloud: no trace header leaves the client
  (`scclient.go`).

## Metrics

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `tt_jobs_submitted_total` | counter | `kind`, `engine`, `mode` | Jobs inserted by the web app |
| `tt_jobs_finished_total` | counter | `kind`, `engine`, `outcome` | Jobs that reached a terminal state; `outcome` is the job state |
| `tt_job_end_to_end_seconds` | histogram | `kind`, `engine`, `size_bucket` | Submission to terminal state |
| `tt_job_queue_wait_seconds` | histogram | `kind`, `engine` | Submission to first claim |
| `tt_job_run_seconds` | histogram | `kind`, `engine` | Time a worker held the job, summed over slices |
| `tt_job_parked_seconds` | histogram | `kind` | Time spent parked, per job |
| `tt_job_items_total` | counter | `op`, `result` | Items settled; `result` is the item state |
| `tt_sc_requests_total` | counter | `endpoint_class`, `method`, `status` | HTTP exchanges with SoundCloud; `status` is the code, or `0` for no response |
| `tt_sc_request_duration_seconds` | histogram | `endpoint_class`, `method` | |
| `tt_budget_acquire_wait_seconds` | histogram | `bucket` | From a worker's first refused Acquire for a call to its grant |
| `tt_budget_remaining` | gauge | `bucket` | The service's view of the allowance left |
| `tt_budget_header_remaining` | gauge | `bucket` | SoundCloud's own last plausible `X-RateLimit-Remaining`, to compare with the above |
| `tt_budget_refusals_total` | counter | `bucket`, `reason` | |
| `tt_queue_ready` | gauge | `engine` | `Runtime.Depth`: wakes ready now |
| `tt_queue_oldest_age_seconds` | gauge | `engine` | `Runtime.Depth`: age of the oldest ready wake |
| `tt_worker_lease_lost_total` | counter | | A fenced write changed zero rows |
| `tt_items_unknown_total` | counter | `op` | Items that became `unknown` |
| `tt_reconcile_total` | counter | `op`, `result` | Reconciliations of an `unknown` item; `result` is `applied`, `noop`, `failed`, `still_unknown` |
| `tt_slo_jobs_valid_total` | counter | `kind` | Jobs that count towards the objective |
| `tt_slo_jobs_good_total` | counter | `kind` | Of those, the ones that met it |
| `tt_token_endpoint_requests_total` | counter | `result` | `ok`, or the refusal code, or `unavailable` |

Added to the plan's list while writing this: `tt_budget_header_remaining`
(the cutover halts when the service's view and SoundCloud's diverge, which
needs both as series) and the `method` label on the request duration (a list
read and a single delete are different distributions).

### Histogram buckets

- Durations of SoundCloud calls use the edges the web app already records, so
  production samples and worker samples can be laid side by side:
  0.05, 0.1, 0.2, 0.4, 0.8, 1.6, 3.2, 6.4, 12.8, 30 seconds.
- Job durations span seconds to days: 1, 5, 15, 60, 300, 900, 3600, 14400,
  86400, 259200, 604800 seconds.

### Size buckets

`size_bucket` is the job's item count in fixed ranges. The baseline query
uses provisional edges: `1-50`, `51-100`, `101-500`, `501-2000`, `2001+`.
They are **frozen only after the baseline's size distribution is in**
(`../baseline.md`); until then no dashboard depends on them.

## Spans

| Span | Emitted by | Notes |
|---|---|---|
| `job.submit` | web app | One per submission. Its context is stored in `jobs.traceparent` |
| `job.slice` | worker | One per slice, as the root of a **new** trace with a link to `job.submit`. A job can run for days, and a trace that long is unusable |
| `job.item` | worker | One per item per slice |
| `budget.acquire` | worker | Includes refusals; attribute `reason` |
| `sc.http` | worker | One per attempt; attributes `endpoint_class`, `method`, `status` |
| `token.fetch` | worker | One per call to the token endpoint; attribute `result` |

Span attributes may carry `job.id`, `job.kind`, `job.fence`, `item.seq`,
`item.op`. They never carry a SoundCloud id, a title or a token.

## The objective's two counters

`tt_slo_jobs_valid_total` and `tt_slo_jobs_good_total` are incremented by the
worker in the same transaction boundary that writes the terminal state, from
the definitions in the plan (valid: live jobs, minus cancelled by the user and
stopped by a disconnect; good: `succeeded`, and within the limit for its size
bucket or by `promised_finish_at` when it parked for allowance). The numbers N
and M are Cole's, set after the baseline. This file fixes only the names.
