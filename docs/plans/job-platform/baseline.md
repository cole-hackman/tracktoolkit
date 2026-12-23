# Baseline: the bulk tools before the job platform

Status on 2026-12-23: **every row is still collecting.** The instrumentation
is not live yet, and the query has not been run against production. Nothing
below is a measurement.

The baseline is complete when the instrumented data covers at least 500
user-level write jobs and at least 14 consecutive days, including at least 30
Bulk Like jobs, and the rate-limit tier has been read from headers on at
least 100 like-related responses (Cole, 2026-12-22). The query's `coverage`
section prints all four amounts.

## How to fill it

```bash
psql "$AZURE_PROD" -v ON_ERROR_STOP=1 --csv -f docs/sql/analysis-job-baseline.sql > job-baseline.csv
```

The file is one read-only statement inside a transaction that is rolled
back. Its header says what each section's columns mean. Paste a section's
rows under the matching heading below, with the date the query ran. To
narrow the window, edit `since` and `until` in the file's `params`.

Rules for every figure here:

- A figure appears with its sample count and its date range, or not at all.
- A 95th percentile over fewer than 20 jobs, or a 99th over fewer than 100,
  is reported as "too few samples", which is what the query returns.
- Job-level figures count only instrumented rows. Run-level figures use all
  history and keep the admin console's definition, for continuity.

## Coverage

| Measure | Value | Needed | Window |
|---|---|---|---|
| Instrumented requests | collecting | | |
| Consecutive days covered | collecting | 14 | |
| User-level write jobs | collecting | 500 | |
| Bulk Like jobs | collecting | 30 | |
| Like-related responses with rate-limit headers | collecting | 100 | |

The query prints days with at least one instrumented request, not the longest
unbroken run; check the run by eye from `run_level` or narrow the window.

## The table

| Measure | Definition | Query section | Status |
|---|---|---|---|
| Run-level success rate per tool, per month | `(success + split) / requests`, one request per row | `run_level` | collecting: all history is available as soon as the query is run |
| Job-level success rate per tool | Jobs in which every planned item succeeded or was already in the wanted state | `job_level` | collecting |
| Job completion time, 50th, 95th and 99th percentile, per tool and size bucket | First request start to last request end | `job_duration` | collecting |
| Requests that started and never finished | Start markers with no finishing row and no annotation. Beside it: refusals (4xx), unlogged failures (5xx, counted as failed jobs) and requests whose client left | `unfinished` | collecting |
| 429 responses per 1,000 SoundCloud calls, per endpoint class | | `sc_calls` | collecting |
| Re-sends after a 429 or a gateway error; `Retry-After` values | | `sc_retries`, `sc_retry_after` | collecting |
| The application's rate-limit tier | `X-RateLimit-Limit` per endpoint class, with the lowest remaining seen | `rate_limit_tier` | collecting |
| SoundCloud latency per endpoint class | Cumulative histogram; read the percentile at the first edge that reaches it | `sc_latency` | collecting |
| Job size distribution per tool | Planned totals | `job_size`, `job_size_bucket` | collecting |
| Cost per job | The month's Azure bill for `rg-tracktoolkit` divided by jobs completed in that month | Azure Cost Management export (Cole) and `job_level` | collecting: needs the export |

## Results

### Run-level success rate per tool, per month

collecting

### Job-level success rate per tool

collecting

### Job completion time

collecting

### Requests that never finished

collecting. Read with care: the count includes requests still running at the
moment the query ran.

### SoundCloud calls: 429 rate, retries, Retry-After

collecting. These are a lower bound on what the application sent: calls made
after a row is written, and by routes that log nothing, are in no summary.

### Rate-limit tier

collecting. This is the question phase one exists to answer: which limit
SoundCloud applies to this application, per endpoint class. Until this row is
filled, every allowance in the contracts is SoundCloud's published default
and a configuration value.

### SoundCloud latency

collecting

### Job sizes

collecting. The size buckets in `contracts/telemetry.md` are frozen from this
distribution.

### Cost per job

collecting

## The trace

```bash
TRACE_DATABASE_URL="$AZURE_PROD" node scripts/export-job-trace.mjs --since 2026-12-23T00:00:00Z --until 2027-01-07T00:00:00Z --out job-trace.jsonl
```

It prints the number of jobs it wrote. For the same window that number must
equal the `job_count` row of the query. The file holds keyed hashes, counts
and durations and no id; keep it out of this repository all the same.

| Export | Window | Jobs (exporter) | `job_count` (query) | Equal |
|---|---|---|---|---|
| none yet | | | | |
