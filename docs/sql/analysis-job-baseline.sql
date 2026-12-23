-- ANALYSIS QUERY — NOT A MIGRATION. It changes nothing and must never be
-- applied as one. It runs inside a READ ONLY transaction that is rolled back,
-- so even a mistake in it cannot write.
--
-- Question: how do the bulk tools behave today, before any of them moves to
-- the job platform? It fills docs/plans/job-platform/baseline.md.
--
-- Source: operation_logs (Prisma model OperationLog).
--
-- Vocabulary
--   request  one operation_logs row of a job tool: one HTTP request. For the
--            chunked tools that is one chunk of up to 100 items.
--   job      one thing a user asked for. Since the run instrumentation
--            (server/lib/run-info.js) every finishing row carries
--            metadata.run = { v, req, id?, total?, index?, chunks? }. A job is
--            the rows of one user and one action that share run.id, or, when
--            the client sent no run (the Chrome extension, an old cached
--            page), the single row, keyed by run.req. Rows written before the
--            instrumentation carry no run and are not jobs here: stitching
--            them together would be a guess.
--   marker   an operation_logs row with action 'read:run-start', written when
--            a write request starts. A marker whose run.req has no finishing
--            row, and which carries neither metadata.answered nor
--            metadata.clientGone, is a request that was cut off. Clone and
--            from-likes answer most failures without a finishing row; a
--            marker answered with a 5xx and no finishing row is therefore
--            counted as a failed request of its job.
--   The sc_* sections are a lower bound on what the application sent: calls
--   made after a row is written (background enrichment) and by routes that
--   log nothing are not in any summary.
--   The window selects rows by "createdAt". A job is built from the rows the
--   window holds, so a job that straddles an edge is counted from the rows
--   inside it. server/lib/job-trace.js makes the same choice, which is what
--   keeps `job_count` here equal to the exporter's count.
--
-- One result set; `section` says which part a row belongs to, `k1` and `k2`
-- are its keys, `n` its sample count, and v1..v6 mean, per section:
--
--   coverage         k1 = measure          n  = value; note = first .. last instrumented row
--                    (instrumented_requests, instrumented_days, jobs,
--                     bulk_like_jobs, like_responses_with_headers: the amounts
--                     the baseline gate asks for)
--   job_count        —                     n  = jobs. MUST equal the exporter's count.
--   run_level        k1 = tool, k2 = month n  = requests; v1 = success + split; v2 = v1 / n
--                    (all history, the definition the admin console uses)
--   job_level        k1 = tool             n  = jobs; v1 = success; v2 = partial; v3 = error;
--                                          v4 = v1 / n; v5 = jobs that met SoundCloud's rate limit;
--                                          v6 = jobs with fewer requests seen than planned
--   job_duration     k1 = tool, k2 = size  n  = jobs; v1 = p50 ms; v2 = p95 ms; v3 = p99 ms
--                    (first request start to last request end. v2 is NULL
--                     under 20 jobs and v3 under 100: too few samples.)
--   job_size         k1 = tool             n  = jobs; v1 = min; v2 = p50; v3 = p90; v4 = max items
--   job_size_bucket  k1 = tool, k2 = size  n  = jobs
--   unfinished       k1 = tool             n  = markers; counts of those with NO finishing row:
--                                          v1 = cut off (never answered: a deploy, a crash, a kill);
--                                          v2 = answered 4xx (a refusal, such as the per-user lock);
--                                          v3 = answered 5xx (a failure the handler does not log;
--                                               counted as an error job above);
--                                          v4 = the client left first and no row followed (unknown end)
--   sc_calls         k1 = class:method     n  = calls; v1 = 429 responses; v2 = 429 per 1,000 calls;
--                                          v3 = no response (timeout or network); v4 = 5xx
--   sc_retries       —                     n  = requests with a summary; v1 = re-sends after a 429;
--                                          v2 = re-sends after a 502/503/504 on a GET
--   sc_retry_after   k1 = class:method     n  = Retry-After values seen; v1 = smallest s; v2 = largest s;
--                                          v3 = unusable values
--   rate_limit_tier  k1 = class:method,    n  = requests whose lowest-remaining observation had this
--                    k2 = X-RateLimit-Limit     limit; v1 = lowest remaining seen with it; v2 = latest reset
--                                          (Unix seconds); v3 = responses carrying any rate-limit header;
--                                          v4 = of those, unusable (-1, 0, missing, text)
--   sc_latency       k1 = class:method,    n  = calls in the bucket; v1 = calls at or under the edge
--                    k2 = bucket edge ms        (cumulative); v2 = v1 / all calls of that key
--                    (read p50, p95 and p99 as the first edge whose v2
--                     reaches 0.50, 0.95 and 0.99. Edges: sc-call-summary.js.)
--
-- Run it (Azure PostgreSQL Flexible Server, database `tracktoolkit`):
--
--   psql "$AZURE_PROD" -v ON_ERROR_STOP=1 --csv -f docs/sql/analysis-job-baseline.sql > job-baseline.csv
--
-- Change the window in `params` below. Tested on PostgreSQL 17 against
-- fixture rows (tests/job-trace.integration.test.js); it has not been run
-- against production.

BEGIN TRANSACTION READ ONLY;
-- "createdAt" is a timestamp without a zone holding UTC. Pin the session so
-- the window, the months and the days below are UTC whoever runs this.
SET LOCAL TIME ZONE 'UTC';

WITH params AS (
  SELECT
    timestamptz '2000-01-01 00:00Z' AS since,
    now()                           AS until,
    ARRAY['bulk-unlike', 'bulk-like', 'bulk-unfollow', 'bulk-remove-reposts']::text[] AS chunked_actions,
    ARRAY['merge', 'from-likes', 'clone']::text[]                                      AS single_actions,
    -- Upper edges of the latency buckets, as written by sc-call-summary.js.
    ARRAY[50, 100, 200, 400, 800, 1600, 3200, 6400, 12800, 30000]::int[]               AS latency_edges
),

-- Every row in the window. `tool` is NULL for rows that are not a job tool.
win AS (
  SELECT o.*,
         CASE WHEN o.action = ANY (p.chunked_actions) OR o.action = ANY (p.single_actions)
              THEN o.action END                AS tool,
         o.action = ANY (p.chunked_actions)    AS chunked
  FROM operation_logs o, params p
  WHERE o."createdAt" >= p.since
    AND o."createdAt" <  p.until
),

markers AS (
  SELECT w."userId"                                 AS user_id,
         w.metadata->>'for'                         AS tool,
         w.metadata->'run'->>'req'                  AS req,
         w.metadata->'run'                          AS run,
         w."createdAt"                              AS started_at,
         CASE WHEN w.metadata->>'answered' ~ '^[0-9]{3}$'
              THEN (w.metadata->>'answered')::int END AS answered,
         CASE WHEN w.metadata->>'ms' ~ '^[0-9]{1,9}$'
              THEN (w.metadata->>'ms')::int ELSE 0 END AS ms,
         COALESCE(w.metadata->>'clientGone', '') = 'true' AS client_gone,
         EXISTS (
           SELECT 1 FROM win f
           WHERE f.tool IS NOT NULL
             AND f."userId" = w."userId"
             AND jsonb_typeof(f.metadata->'run'->'req') = 'string'
             AND f.metadata->'run'->>'req' = w.metadata->'run'->>'req'
         )                                          AS has_finish
  FROM win w
  WHERE w.action = 'read:run-start'
    AND jsonb_typeof(w.metadata->'run'->'req') = 'string'
),

-- One row per request of a job tool: its finishing row, or, for a request
-- that failed without one (several handlers answer a 5xx without logging),
-- its start marker.
raw_requests AS (
  SELECT w."userId" AS user_id, w.tool, w.chunked, w.status,
         w."createdAt" AS ended_at, w."durationMs" AS duration_ms,
         w.metadata->'run' AS run, w.metadata AS metadata,
         w."trackCount" AS track_count, w."itemCount" AS item_count, w."errorCode" AS error_code,
         false AS from_marker
  FROM win w
  WHERE w.tool IS NOT NULL
    AND jsonb_typeof(w.metadata->'run'->'req') = 'string'
  UNION ALL
  SELECT mk.user_id, mk.tool, mk.tool = ANY (p.chunked_actions), 'error',
         mk.started_at + make_interval(secs => mk.ms / 1000.0), NULL,
         mk.run, NULL::jsonb, 0, 0, NULL,
         true
  FROM markers mk, params p
  WHERE mk.answered >= 500
    AND NOT mk.has_finish
    AND (mk.tool = ANY (p.chunked_actions) OR mk.tool = ANY (p.single_actions))
),

-- The same rows with their numbers read out. A value that is not a whole
-- number is treated as absent, so one odd row cannot stop the report.
requests AS (
  SELECT r.user_id, r.tool, r.chunked, r.status, r.ended_at,
         COALESCE(
           m.started_at,
           r.ended_at - make_interval(secs => GREATEST(COALESCE(r.duration_ms, 0), 0) / 1000.0)
         )                                                AS started_at,
         r.run->>'req'                                    AS req,
         CASE WHEN jsonb_typeof(r.run->'id') = 'string'
              THEN r.run->>'id' ELSE r.run->>'req' END    AS job_key,
         jsonb_typeof(r.run->'id') = 'string'             AS has_run_id,
         CASE WHEN r.run->>'total'  ~ '^[0-9]{1,9}$' THEN (r.run->>'total')::int  END AS planned_total,
         CASE WHEN r.run->>'chunks' ~ '^[0-9]{1,9}$' THEN (r.run->>'chunks')::int END AS planned_chunks,
         CASE WHEN r.run->>'index'  ~ '^[0-9]{1,9}$' THEN (r.run->>'index')::int  END AS chunk_index,
         CASE WHEN r.metadata->>'succeeded' ~ '^[0-9]{1,9}$'
              THEN (r.metadata->>'succeeded')::int ELSE 0 END AS succeeded,
         CASE WHEN r.metadata->>'total' ~ '^[0-9]{1,9}$'
              THEN (r.metadata->>'total')::int
              ELSE GREATEST(COALESCE(r.item_count, 0), 0) END AS attempted,
         GREATEST(COALESCE(r.track_count, 0), 0)          AS track_count,
         COALESCE(r.metadata->>'rateLimited', '') = 'true'
           OR COALESCE(r.error_code, '') = 'RATE_LIMITED' AS rate_limited
  FROM raw_requests r
  LEFT JOIN LATERAL (
    SELECT min(mk.started_at) AS started_at
    FROM markers mk
    WHERE mk.req = r.run->>'req' AND mk.user_id = r.user_id
  ) m ON true
),

job_rows AS (
  SELECT r.user_id, r.tool, r.job_key,
         bool_or(r.chunked)                       AS chunked,
         bool_or(r.has_run_id)                    AS has_run_id,
         count(*)::int                            AS requests,
         min(r.started_at)                        AS started_at,
         max(r.ended_at)                          AS ended_at,
         max(r.planned_total)                     AS planned_total,
         max(r.planned_chunks)                    AS planned_chunks,
         count(DISTINCT r.chunk_index)::int       AS chunks_seen,
         sum(r.succeeded)::int                    AS succeeded,
         sum(r.attempted)::int                    AS attempted,
         sum(r.track_count)::int                  AS track_count,
         bool_or(r.rate_limited)                  AS rate_limited,
         count(*) FILTER (WHERE r.status IN ('success', 'split'))::int AS ok_requests
  FROM requests r
  GROUP BY r.user_id, r.tool, r.job_key
),

jobs AS (
  SELECT j.*,
         -- Size. Chunked tools: the browser's planned total, else what the
         -- request attempted. Single-request tools: the tracks written (a
         -- clone does not know its size when it is submitted).
         GREATEST(1, CASE
           WHEN NOT j.chunked THEN j.track_count
           WHEN j.has_run_id  THEN j.planned_total
           ELSE j.attempted
         END)                                                       AS items,
         GREATEST(0, round(extract(epoch FROM (j.ended_at - j.started_at)) * 1000))::bigint AS duration_ms,
         COALESCE(j.has_run_id AND j.chunks_seen < j.planned_chunks, false) AS incomplete,
         CASE
           WHEN j.chunked THEN CASE
             WHEN j.succeeded > 0
              AND j.succeeded >= CASE WHEN j.has_run_id THEN j.planned_total ELSE j.attempted END THEN 'success'
             WHEN j.succeeded = 0 THEN 'error'
             ELSE 'partial'
           END
           ELSE CASE
             WHEN j.ok_requests = j.requests THEN 'success'
             WHEN j.ok_requests = 0          THEN 'error'
             ELSE 'partial'
           END
         END                                                        AS outcome
  FROM job_rows j
),

sized AS (
  SELECT j.*,
         CASE
           WHEN j.items <= 50   THEN '0001-0050'
           WHEN j.items <= 100  THEN '0051-0100'
           WHEN j.items <= 500  THEN '0101-0500'
           WHEN j.items <= 2000 THEN '0501-2000'
           ELSE '2001+'
         END AS size_bucket
  FROM jobs j
),

-- One row per (request, class:method) from every row that carries a summary,
-- whatever its action: reads spend the same allowance as writes.
sc AS (
  SELECT w.id, e.key AS class_method, e.value AS entry
  FROM win w
  CROSS JOIN LATERAL jsonb_each(w.metadata->'sc'->'by') AS e(key, value)
  WHERE jsonb_typeof(w.metadata->'sc'->'by') = 'object'
),

sc_status AS (
  SELECT s.class_method, st.key::int AS status, sum(st.value::int)::bigint AS calls
  FROM sc s
  CROSS JOIN LATERAL jsonb_each_text(s.entry->'st') AS st(key, value)
  WHERE jsonb_typeof(s.entry->'st') = 'object'
  GROUP BY s.class_method, st.key::int
),

sc_lat AS (
  SELECT s.class_method, b.ord::int AS bucket, sum(b.value::int)::bigint AS calls
  FROM sc s
  CROSS JOIN LATERAL jsonb_array_elements_text(s.entry->'lat') WITH ORDINALITY AS b(value, ord)
  WHERE jsonb_typeof(s.entry->'lat') = 'array'
  GROUP BY s.class_method, b.ord
),

sc_lat_cum AS (
  SELECT l.class_method, l.bucket, l.calls,
         sum(l.calls) OVER (PARTITION BY l.class_method ORDER BY l.bucket) AS cum,
         sum(l.calls) OVER (PARTITION BY l.class_method)                   AS total
  FROM sc_lat l
),

instrumented AS (
  SELECT min(r.started_at) AS first_at, max(r.ended_at) AS last_at FROM requests r
),

report (section, k1, k2, n, v1, v2, v3, v4, v5, v6, note) AS (
  SELECT 'coverage', m.k1, NULL::text, m.n, NULL::numeric, NULL::numeric, NULL::numeric,
         NULL::numeric, NULL::numeric, NULL::numeric,
         (SELECT to_char(first_at, 'YYYY-MM-DD') || ' .. ' ||
                 to_char(last_at, 'YYYY-MM-DD') FROM instrumented)
  FROM (
    SELECT 'instrumented_requests' AS k1, (SELECT count(*) FROM requests)::bigint AS n
    UNION ALL
    SELECT 'instrumented_days', (SELECT count(DISTINCT (r.ended_at)::date) FROM requests r)
    UNION ALL
    SELECT 'jobs', (SELECT count(*) FROM jobs)
    UNION ALL
    SELECT 'bulk_like_jobs', (SELECT count(*) FROM jobs WHERE tool = 'bulk-like')
    UNION ALL
    SELECT 'like_responses_with_headers',
           (SELECT COALESCE(sum((s.entry->'rl'->>'seen')::int), 0)
            FROM sc s WHERE s.class_method LIKE 'likes:%')
  ) m

  UNION ALL
  SELECT 'job_count', NULL, NULL, (SELECT count(*) FROM jobs), NULL, NULL, NULL, NULL, NULL, NULL, NULL

  UNION ALL
  SELECT 'run_level', w.tool, to_char(date_trunc('month', w."createdAt"), 'YYYY-MM'),
         count(*),
         count(*) FILTER (WHERE w.status IN ('success', 'split')),
         round(count(*) FILTER (WHERE w.status IN ('success', 'split'))::numeric / count(*), 4),
         NULL, NULL, NULL, NULL, NULL
  FROM win w
  WHERE w.tool IS NOT NULL
  GROUP BY 2, 3

  UNION ALL
  SELECT 'job_level', j.tool, NULL, count(*),
         count(*) FILTER (WHERE j.outcome = 'success'),
         count(*) FILTER (WHERE j.outcome = 'partial'),
         count(*) FILTER (WHERE j.outcome = 'error'),
         round(count(*) FILTER (WHERE j.outcome = 'success')::numeric / count(*), 4),
         count(*) FILTER (WHERE j.rate_limited),
         count(*) FILTER (WHERE j.incomplete),
         NULL
  FROM jobs j
  GROUP BY j.tool

  UNION ALL
  SELECT 'job_duration', s.tool, s.size_bucket, count(*),
         round(percentile_cont(0.50) WITHIN GROUP (ORDER BY s.duration_ms)::numeric),
         CASE WHEN count(*) >= 20
              THEN round(percentile_cont(0.95) WITHIN GROUP (ORDER BY s.duration_ms)::numeric) END,
         CASE WHEN count(*) >= 100
              THEN round(percentile_cont(0.99) WITHIN GROUP (ORDER BY s.duration_ms)::numeric) END,
         NULL, NULL, NULL,
         CASE WHEN count(*) < 20 THEN 'too few samples for p95 and p99'
              WHEN count(*) < 100 THEN 'too few samples for p99' END
  FROM sized s
  GROUP BY s.tool, s.size_bucket

  UNION ALL
  SELECT 'job_size', j.tool, NULL, count(*),
         min(j.items),
         round(percentile_cont(0.50) WITHIN GROUP (ORDER BY j.items)::numeric),
         round(percentile_cont(0.90) WITHIN GROUP (ORDER BY j.items)::numeric),
         max(j.items), NULL, NULL, NULL
  FROM jobs j
  GROUP BY j.tool

  UNION ALL
  SELECT 'job_size_bucket', s.tool, s.size_bucket, count(*), NULL, NULL, NULL, NULL, NULL, NULL, NULL
  FROM sized s
  GROUP BY s.tool, s.size_bucket

  UNION ALL
  SELECT 'unfinished', mk.tool, NULL, count(*),
         count(*) FILTER (WHERE NOT mk.has_finish AND mk.answered IS NULL AND NOT mk.client_gone),
         count(*) FILTER (WHERE NOT mk.has_finish AND mk.answered < 500),
         count(*) FILTER (WHERE NOT mk.has_finish AND mk.answered >= 500),
         count(*) FILTER (WHERE NOT mk.has_finish AND mk.answered IS NULL AND mk.client_gone),
         NULL, NULL,
         'cut off includes requests still running when the query ran'
  FROM markers mk
  GROUP BY mk.tool

  UNION ALL
  SELECT 'sc_calls', t.class_method, NULL, sum(t.calls),
         COALESCE(sum(t.calls) FILTER (WHERE t.status = 429), 0),
         round(COALESCE(sum(t.calls) FILTER (WHERE t.status = 429), 0) * 1000.0 / sum(t.calls), 2),
         COALESCE(sum(t.calls) FILTER (WHERE t.status = 0), 0),
         COALESCE(sum(t.calls) FILTER (WHERE t.status BETWEEN 500 AND 599), 0),
         NULL, NULL, NULL
  FROM sc_status t
  GROUP BY t.class_method

  UNION ALL
  SELECT 'sc_retries', NULL, NULL, count(*),
         COALESCE(sum((w.metadata->'sc'->'retries'->>'r429')::int), 0),
         COALESCE(sum((w.metadata->'sc'->'retries'->>'gateway')::int), 0),
         NULL, NULL, NULL, NULL, NULL
  FROM win w
  WHERE jsonb_typeof(w.metadata->'sc') = 'object'

  UNION ALL
  SELECT 'sc_retry_after', s.class_method, NULL,
         sum((s.entry->'ra'->>'n')::int),
         min((s.entry->'ra'->>'min')::int),
         max((s.entry->'ra'->>'max')::int),
         sum((s.entry->'ra'->>'bad')::int),
         NULL, NULL, NULL, NULL
  FROM sc s
  WHERE jsonb_typeof(s.entry->'ra') = 'object'
  GROUP BY s.class_method

  UNION ALL
  SELECT 'rate_limit_tier', s.class_method, COALESCE(s.entry->'rl'->>'limit', 'no usable limit'),
         count(*),
         min((s.entry->'rl'->>'remaining')::int),
         max((s.entry->'rl'->>'reset')::bigint),
         sum((s.entry->'rl'->>'seen')::int),
         sum((s.entry->'rl'->>'bad')::int),
         NULL, NULL, NULL
  FROM sc s
  WHERE jsonb_typeof(s.entry->'rl') = 'object'
  GROUP BY s.class_method, COALESCE(s.entry->'rl'->>'limit', 'no usable limit')

  UNION ALL
  SELECT 'sc_latency', c.class_method,
         CASE WHEN c.bucket <= cardinality(p.latency_edges)
              THEN lpad(p.latency_edges[c.bucket]::text, 5, '0')
              ELSE 'slower' END,
         c.calls, c.cum, round(c.cum / NULLIF(c.total, 0), 4),
         NULL, NULL, NULL, NULL, NULL
  FROM sc_lat_cum c, params p
)

SELECT section, k1, k2, n, v1, v2, v3, v4, v5, v6, note
FROM report
ORDER BY
  CASE section
    WHEN 'coverage' THEN 0 WHEN 'job_count' THEN 1 WHEN 'run_level' THEN 2
    WHEN 'job_level' THEN 3 WHEN 'job_duration' THEN 4 WHEN 'job_size' THEN 5
    WHEN 'job_size_bucket' THEN 6 WHEN 'unfinished' THEN 7 WHEN 'sc_calls' THEN 8
    WHEN 'sc_retries' THEN 9 WHEN 'sc_retry_after' THEN 10 WHEN 'rate_limit_tier' THEN 11
    ELSE 12
  END,
  k1 NULLS FIRST, k2 NULLS FIRST;

ROLLBACK;
