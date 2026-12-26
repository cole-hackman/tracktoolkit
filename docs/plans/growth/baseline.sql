-- ANALYSIS QUERIES, NOT A MIGRATION. They change nothing: everything runs in
-- one READ ONLY transaction that is rolled back.
--
-- They fill docs/plans/growth/baseline.md. Definitions: metrics.md. Every
-- result is a count or a rate; no row describes one account.
--
-- Run (PostgreSQL 16 or later; production is 17):
--
--   PGOPTIONS="-c default_transaction_read_only=on" psql "$AZURE_PROD" \
--     -v ON_ERROR_STOP=1 --csv -v admin_ids="$ADMIN_IDS" \
--     -f docs/plans/growth/baseline.sql > growth-baseline.csv
--
--   admin_ids  required. The App Service ADMIN_IDS value (comma-separated
--              SoundCloud ids), plus any test accounts. Pass '' for none.
--   as_of      optional, for a re-run at a stated moment:
--              -v as_of=2026-12-24T00:00:00Z
--
-- All days and weeks are UTC. A week starts on Monday.
--
-- What no query here can see:
--   * Deleted accounts. Account deletion, the 6-day disconnect sweep and the
--     24-month dormancy sweep remove the users row and cascade to its
--     operations. Past counts fall over time, older ones more. Accounts that
--     never ran anything are likely over-represented among those lost, so
--     rates here probably read high and arrival counts read low.
--   * The lifetime counter (/api/stats/public) does include deleted accounts,
--     except one deleted before the daily job first counted it. It will not
--     match a count of rows. `account-totals` shows both.
--   * Writes that log nothing: a Playlist Modifier or Health Check save
--     (PUT /api/playlists/:id).
--   * Visitors who never signed in (traffic.kql).
--
-- Rules every query follows:
--   * A "write" is an action in the list below (WRITE_ACTIONS in
--     server/lib/experiments.js) with status success, split or partial.
--     tests/growth-baseline-sql.test.js fails if the list differs.
--   * `view:*` rows (page opens), `read:*` rows (probes and run markers) and
--     `auth-*` rows are not activity.
--   * Bulk jobs write one row per chunk, so rows are never counted as jobs
--     or as people.

\set ON_ERROR_STOP on
\pset footer off

\if :{?admin_ids}
\else
  \warn 'baseline.sql: pass -v admin_ids="..." (comma-separated SoundCloud ids, or empty).'
  SELECT admin_ids_was_not_passed;
\endif
\if :{?as_of}
\else
  \set as_of now
\endif

-- action:tool, the one list of write actions. The tool name is what makes two
-- actions "the same tool" (bulk chunks, apply/undo pairs).
\set write_tools merge:combine,from-likes:likes-to-playlist,clone:playlist-cloner,clone-user-likes:playlist-cloner,followed-likes-to-playlist:following-library,followed-playlist-clone:following-library,setlist-to-playlist:set-to-playlist,playlist-transfer:playlist-modifier,playlist-bulk-add-tracks:keyword-search,playlist-bulk-remove-tracks:keyword-search,delete-playlist:delete-playlist,bulk-like:playlist-to-likes,bulk-unlike:like-manager,bulk-unfollow:following-manager,bulk-remove-reposts:repost-manager,growth-engage-start:growth,growth-reverse:growth,sort-likes-apply:sort-likes,sort-likes-unlike:sort-likes
\set ok_statuses success,split,partial

BEGIN TRANSACTION READ ONLY;
-- "createdAt" is a timestamp without a zone holding UTC.
SET LOCAL TIME ZONE 'UTC';

-- name: account-totals
-- Scale and coverage. Includes admins, as the lifetime counter does.
-- `lifetime_registered_users - users_rows_counted` is roughly how many
-- accounts have been deleted since counting began.
-- Cannot see: when any deleted account signed up, or a daily history of the
-- counter (only today's value is stored).
\echo '## account-totals'
WITH p AS (SELECT (:'as_of'::timestamptz AT TIME ZONE 'UTC') AS as_of),
cursor_at AS (
  SELECT to_timestamp(value / 1000.0) AT TIME ZONE 'UTC' AS through
  FROM metrics WHERE key = 'lifetime_registered_users_through'
)
SELECT measure, value FROM (
  SELECT 1 AS n, 'as_of_utc' AS measure, (SELECT as_of::text FROM p) AS value
  UNION ALL SELECT 2, 'users_rows', (SELECT COUNT(*)::text FROM users)
  UNION ALL SELECT 3, 'lifetime_registered_users',
    (SELECT value::text FROM metrics WHERE key = 'lifetime_registered_users')
  UNION ALL SELECT 4, 'lifetime_counted_through', (SELECT through::text FROM cursor_at)
  UNION ALL SELECT 5, 'users_rows_counted',
    (SELECT COUNT(*)::text FROM users, cursor_at WHERE users."createdAt" <= cursor_at.through)
  UNION ALL SELECT 6, 'disconnected_awaiting_deletion',
    (SELECT COUNT(*)::text FROM users WHERE "disconnectedAt" IS NOT NULL)
  UNION ALL SELECT 7, 'oldest_account_at', (SELECT MIN("createdAt")::text FROM users)
  UNION ALL SELECT 8, 'oldest_operation_at', (SELECT MIN("createdAt")::text FROM operation_logs)
) t ORDER BY n;

-- name: new-accounts-daily
-- New accounts per day, last 26 complete weeks plus the current one, admins
-- excluded. Days with none show 0. The last day is partial.
-- Cannot see: accounts deleted since (see the header).
\echo '## new-accounts-daily'
WITH p AS (
  SELECT (:'as_of'::timestamptz AT TIME ZONE 'UTC') AS as_of,
         string_to_array(replace(:'admin_ids', ' ', ''), ',')::int[] AS admins
),
days AS (
  SELECT d::date AS day
  FROM p, generate_series(date_trunc('week', p.as_of) - interval '26 weeks',
                          p.as_of - interval '1 microsecond', interval '1 day') AS d
),
counts AS (
  SELECT u."createdAt"::date AS day, COUNT(*) AS n
  FROM users u, p
  WHERE NOT (u."soundcloudId" = ANY (p.admins)) AND u."createdAt" < p.as_of
  GROUP BY 1
)
SELECT days.day,
       COALESCE(counts.n, 0) AS new_accounts,
       days.day + 1 <= p.as_of AS complete
FROM days CROSS JOIN p LEFT JOIN counts USING (day)
ORDER BY days.day;

-- name: new-accounts-weekly
-- The same by week. `per_day` divides by the days of the week that have
-- passed, so the current week's figure is comparable but noisy.
-- Cannot see: accounts deleted since.
\echo '## new-accounts-weekly'
WITH p AS (
  SELECT (:'as_of'::timestamptz AT TIME ZONE 'UTC') AS as_of,
         string_to_array(replace(:'admin_ids', ' ', ''), ',')::int[] AS admins
),
weeks AS (
  SELECT w AS week_start
  FROM p, generate_series(date_trunc('week', p.as_of) - interval '26 weeks',
                          p.as_of - interval '1 microsecond', interval '7 days') AS w
)
SELECT w.week_start::date AS week_start,
       COUNT(u.id) AS new_accounts,
       ROUND(COUNT(u.id) / (EXTRACT(epoch FROM LEAST(w.week_start + interval '7 days', p.as_of) - w.week_start) / 86400)::numeric, 2) AS per_day,
       w.week_start + interval '7 days' <= p.as_of AS complete
FROM weeks w
CROSS JOIN p
LEFT JOIN users u
  ON u."createdAt" >= w.week_start AND u."createdAt" < w.week_start + interval '7 days'
 AND u."createdAt" < p.as_of AND NOT (u."soundcloudId" = ANY (p.admins))
GROUP BY w.week_start, p.as_of
ORDER BY w.week_start;

-- name: arrival-windows
-- Daily arrival rate over named windows of whole days, to say whether the
-- rise after 2026-12-09 held. `to_day` is the last day included.
-- Cannot see: accounts deleted since. That loses more from older windows, so
-- a small rise between two windows may be only that.
\echo '## arrival-windows'
WITH p AS (
  SELECT (:'as_of'::timestamptz AT TIME ZONE 'UTC') AS as_of,
         date_trunc('day', :'as_of'::timestamptz AT TIME ZONE 'UTC')::date AS today,
         string_to_array(replace(:'admin_ids', ' ', ''), ',')::int[] AS admins
),
windows AS (
  SELECT v.n, v.label, v.since, LEAST(v.until, p.today) AS until
  FROM p, LATERAL (VALUES
    (1, '2026-11',            date '2026-11-01', date '2026-12-01'),
    (2, '2026-12-01 to 12-08', date '2026-12-01', date '2026-12-09'),
    (3, '2026-12-09 to 12-22', date '2026-12-09', date '2026-12-23'),
    (4, 'since 2026-12-09',   date '2026-12-09', p.today),
    (5, 'last 14 days',       p.today - 14, p.today),
    (6, 'last 28 days',       p.today - 28, p.today),
    (7, 'last 56 days',       p.today - 56, p.today)
  ) AS v(n, label, since, until)
)
SELECT w.label AS window_name,
       w.since AS from_day,
       w.until - 1 AS to_day,
       w.until - w.since AS days,
       COUNT(u.id) AS new_accounts,
       ROUND(COUNT(u.id)::numeric / (w.until - w.since), 2) AS per_day
FROM windows w
CROSS JOIN p
LEFT JOIN users u
  ON u."createdAt" >= w.since AND u."createdAt" < w.until
 AND NOT (u."soundcloudId" = ANY (p.admins))
WHERE w.until > w.since
GROUP BY w.n, w.label, w.since, w.until
ORDER BY w.n;

-- name: activation-by-week
-- 7-day activation by signup week: the share of new accounts with at least one
-- write in [createdAt, createdAt + 7 days). The pre-registration's definition.
-- Only weeks whose last account's window has closed. ALL covers all of them.
-- Cannot see: deleted accounts (the rate probably reads high), unlogged saves.
\echo '## activation-by-week'
WITH p AS (
  SELECT (:'as_of'::timestamptz AT TIME ZONE 'UTC') AS as_of,
         string_to_array(replace(:'admin_ids', ' ', ''), ',')::int[] AS admins
),
tools AS (
  SELECT split_part(x, ':', 1) AS action FROM unnest(string_to_array(:'write_tools', ',')) AS x
),
cohort AS (
  SELECT date_trunc('week', u."createdAt")::date AS week_start,
         EXISTS (
           SELECT 1 FROM operation_logs ol
           WHERE ol."userId" = u.id
             AND ol.action IN (SELECT action FROM tools)
             AND ol.status = ANY (string_to_array(:'ok_statuses', ','))
             AND ol."createdAt" >= u."createdAt"
             AND ol."createdAt" < u."createdAt" + interval '7 days'
         ) AS activated
  FROM users u, p
  WHERE NOT (u."soundcloudId" = ANY (p.admins))
    AND u."createdAt" >= date_trunc('week', p.as_of) - interval '26 weeks'
    AND date_trunc('week', u."createdAt") + interval '14 days' <= p.as_of
)
SELECT COALESCE(week_start::text, 'ALL') AS week_start,
       COUNT(*) AS new_accounts,
       COUNT(*) FILTER (WHERE activated) AS activated,
       ROUND(COUNT(*) FILTER (WHERE activated)::numeric / NULLIF(COUNT(*), 0), 4) AS activation_rate
FROM cohort
GROUP BY ROLLUP (week_start)
ORDER BY GROUPING(week_start), week_start;

-- name: activation-baseline-56d
-- Experiment 1's baseline and arrival rate: accounts first seen in the 56 days
-- that ended 7 days before as_of. It is the `baseline` query of
-- docs/experiments/2026-11-activation-guided-first-run.md with admins left out.
-- Cannot see: deleted accounts; which accounts would have reached the
-- dashboard with no write yet (the experiment enrols only those).
\echo '## activation-baseline-56d'
WITH p AS (
  SELECT (:'as_of'::timestamptz AT TIME ZONE 'UTC') - interval '7 days' AS until,
         string_to_array(replace(:'admin_ids', ' ', ''), ',')::int[] AS admins
),
tools AS (
  SELECT split_part(x, ':', 1) AS action FROM unnest(string_to_array(:'write_tools', ',')) AS x
),
cohort AS (
  SELECT floor(extract(epoch FROM (p.until - u."createdAt")) / (7 * 86400))::int AS weeks_back,
         EXISTS (
           SELECT 1 FROM operation_logs ol
           WHERE ol."userId" = u.id
             AND ol.action IN (SELECT action FROM tools)
             AND ol.status = ANY (string_to_array(:'ok_statuses', ','))
             AND ol."createdAt" >= u."createdAt"
             AND ol."createdAt" < u."createdAt" + interval '7 days'
         ) AS activated
  FROM users u, p
  WHERE NOT (u."soundcloudId" = ANY (p.admins))
    AND u."createdAt" >= p.until - interval '56 days'
    AND u."createdAt" < p.until
)
SELECT CASE WHEN GROUPING(weeks_back) = 1 THEN 'ALL' ELSE weeks_back::text END AS weeks_back,
       COUNT(*) AS new_accounts,
       COUNT(*) FILTER (WHERE activated) AS activated,
       ROUND(COUNT(*) FILTER (WHERE activated)::numeric / NULLIF(COUNT(*), 0), 4) AS activation_rate,
       ROUND(COUNT(*)::numeric / CASE WHEN GROUPING(weeks_back) = 1 THEN 56 ELSE 7 END, 2) AS per_day
FROM cohort
GROUP BY ROLLUP (weeks_back)
ORDER BY GROUPING(weeks_back), weeks_back;

-- name: first-write-tool-by-week
-- The tool of each account's first write within 7 days, by signup week;
-- 'none' for accounts with no write in that time. Same weeks as
-- activation-by-week. ALL covers all of them.
-- Cannot see: deleted accounts; tools that write without logging; what the
-- account opened or read before its first write.
\echo '## first-write-tool-by-week'
WITH p AS (
  SELECT (:'as_of'::timestamptz AT TIME ZONE 'UTC') AS as_of,
         string_to_array(replace(:'admin_ids', ' ', ''), ',')::int[] AS admins
),
tools AS (
  SELECT split_part(x, ':', 1) AS action, split_part(x, ':', 2) AS tool
  FROM unnest(string_to_array(:'write_tools', ',')) AS x
),
cohort AS (
  SELECT date_trunc('week', u."createdAt")::date AS week_start,
         COALESCE((
           SELECT t.tool FROM operation_logs ol JOIN tools t ON t.action = ol.action
           WHERE ol."userId" = u.id
             AND ol.status = ANY (string_to_array(:'ok_statuses', ','))
             AND ol."createdAt" >= u."createdAt"
             AND ol."createdAt" < u."createdAt" + interval '7 days'
           ORDER BY ol."createdAt", ol.id
           LIMIT 1
         ), 'none') AS tool
  FROM users u, p
  WHERE NOT (u."soundcloudId" = ANY (p.admins))
    AND u."createdAt" >= date_trunc('week', p.as_of) - interval '26 weeks'
    AND date_trunc('week', u."createdAt") + interval '14 days' <= p.as_of
),
counts AS (
  SELECT week_start, tool, COUNT(*) AS accounts
  FROM cohort
  GROUP BY GROUPING SETS ((week_start, tool), (tool))
)
SELECT COALESCE(week_start::text, 'ALL') AS week_start,
       tool,
       accounts,
       ROUND(accounts / SUM(accounts) OVER (PARTITION BY week_start), 4) AS share
FROM counts
ORDER BY counts.week_start NULLS LAST, accounts DESC, tool;

-- name: second-tool-14d
-- Depth, and experiment 2's baseline: of accounts whose first write ever has a
-- closed 14-day window, the share that wrote with a second, different tool
-- within 14 days of that first write. Accounts signed up in the last 26 weeks.
-- `or_health_check` also counts opening a Health Check report
-- (`library-audit`, a read), which experiment 2 may or may not include.
-- `first_writers_last_56d` / `per_30_days`: how many accounts a month reach
-- the point where experiment 2 would enrol them (windows need not be closed).
-- Cannot see: deleted accounts; a Health Check save; the same tool used twice.
\echo '## second-tool-14d'
WITH p AS (
  SELECT (:'as_of'::timestamptz AT TIME ZONE 'UTC') AS as_of,
         string_to_array(replace(:'admin_ids', ' ', ''), ',')::int[] AS admins
),
tools AS (
  SELECT split_part(x, ':', 1) AS action, split_part(x, ':', 2) AS tool
  FROM unnest(string_to_array(:'write_tools', ',')) AS x
),
writes AS (
  SELECT ol."userId" AS user_id, t.tool, ol."createdAt" AS at, ol.id
  FROM operation_logs ol
  JOIN tools t ON t.action = ol.action
  JOIN users u ON u.id = ol."userId"
  CROSS JOIN p
  WHERE ol.status = ANY (string_to_array(:'ok_statuses', ','))
    AND ol."createdAt" < p.as_of
    AND NOT (u."soundcloudId" = ANY (p.admins))
    AND u."createdAt" >= date_trunc('week', p.as_of) - interval '26 weeks'
),
firsts AS (
  SELECT DISTINCT ON (user_id) user_id, tool, at FROM writes ORDER BY user_id, at, id
),
scored AS (
  SELECT CASE WHEN f.tool IN ('combine', 'likes-to-playlist')
              THEN 'first: combine or likes-to-playlist' ELSE 'first: another tool' END AS segment,
         f.at + interval '14 days' <= p.as_of AS closed,
         f.at >= p.as_of - interval '56 days' AS recent,
         EXISTS (
           SELECT 1 FROM writes w
           WHERE w.user_id = f.user_id AND w.tool <> f.tool
             AND w.at >= f.at AND w.at < f.at + interval '14 days'
         ) AS second_tool,
         EXISTS (
           SELECT 1 FROM operation_logs ol
           WHERE ol."userId" = f.user_id AND ol.action = 'library-audit'
             AND ol.status = ANY (string_to_array(:'ok_statuses', ','))
             AND ol."createdAt" >= f.at AND ol."createdAt" < f.at + interval '14 days'
             AND ol."createdAt" < p.as_of
         ) AS health_check
  FROM firsts f, p
)
SELECT CASE WHEN GROUPING(segment) = 1 THEN 'ALL' ELSE segment END AS segment,
       COUNT(*) FILTER (WHERE closed) AS first_writers,
       COUNT(*) FILTER (WHERE closed AND second_tool) AS second_tool,
       ROUND(COUNT(*) FILTER (WHERE closed AND second_tool)::numeric
             / NULLIF(COUNT(*) FILTER (WHERE closed), 0), 4) AS second_tool_rate,
       COUNT(*) FILTER (WHERE closed AND (second_tool OR health_check)) AS or_health_check,
       ROUND(COUNT(*) FILTER (WHERE closed AND (second_tool OR health_check))::numeric
             / NULLIF(COUNT(*) FILTER (WHERE closed), 0), 4) AS or_health_check_rate,
       COUNT(*) FILTER (WHERE recent) AS first_writers_last_56d,
       ROUND(COUNT(*) FILTER (WHERE recent) * 30 / 56.0, 1) AS per_30_days
FROM scored
GROUP BY ROLLUP (segment)
ORDER BY GROUPING(segment), segment;

-- name: return-30d
-- Return: writes on 2 or more different UTC days within 30 days of signup,
-- by signup week, only weeks whose last window has closed. `four_plus_days`
-- sizes a retention experiment.
-- Cannot see: deleted accounts; visits and reads on other days.
\echo '## return-30d'
WITH p AS (
  SELECT (:'as_of'::timestamptz AT TIME ZONE 'UTC') AS as_of,
         string_to_array(replace(:'admin_ids', ' ', ''), ',')::int[] AS admins
),
tools AS (
  SELECT split_part(x, ':', 1) AS action FROM unnest(string_to_array(:'write_tools', ',')) AS x
),
cohort AS (
  SELECT date_trunc('week', u."createdAt")::date AS week_start,
         (SELECT COUNT(DISTINCT ol."createdAt"::date) FROM operation_logs ol
          WHERE ol."userId" = u.id
            AND ol.action IN (SELECT action FROM tools)
            AND ol.status = ANY (string_to_array(:'ok_statuses', ','))
            AND ol."createdAt" >= u."createdAt"
            AND ol."createdAt" < u."createdAt" + interval '30 days') AS write_days
  FROM users u, p
  WHERE NOT (u."soundcloudId" = ANY (p.admins))
    AND u."createdAt" >= date_trunc('week', p.as_of) - interval '26 weeks'
    AND date_trunc('week', u."createdAt") + interval '37 days' <= p.as_of
)
SELECT COALESCE(week_start::text, 'ALL') AS week_start,
       COUNT(*) AS new_accounts,
       COUNT(*) FILTER (WHERE write_days >= 1) AS wrote,
       COUNT(*) FILTER (WHERE write_days >= 2) AS two_plus_days,
       COUNT(*) FILTER (WHERE write_days >= 4) AS four_plus_days,
       ROUND(COUNT(*) FILTER (WHERE write_days >= 2)::numeric / NULLIF(COUNT(*), 0), 4) AS two_plus_of_new,
       ROUND(COUNT(*) FILTER (WHERE write_days >= 2)::numeric
             / NULLIF(COUNT(*) FILTER (WHERE write_days >= 1), 0), 4) AS two_plus_of_wrote
FROM cohort
GROUP BY ROLLUP (week_start)
ORDER BY GROUPING(week_start), week_start;

-- name: weekly-writers
-- The one number: distinct accounts with a successful write in the week,
-- admins excluded, last 26 complete weeks.
-- Cannot see: accounts deleted since, so older weeks read low; unlogged saves.
\echo '## weekly-writers'
WITH p AS (
  SELECT (:'as_of'::timestamptz AT TIME ZONE 'UTC') AS as_of,
         string_to_array(replace(:'admin_ids', ' ', ''), ',')::int[] AS admins
),
tools AS (
  SELECT split_part(x, ':', 1) AS action FROM unnest(string_to_array(:'write_tools', ',')) AS x
),
weeks AS (
  SELECT w AS week_start
  FROM p, generate_series(date_trunc('week', p.as_of) - interval '26 weeks',
                          date_trunc('week', p.as_of) - interval '7 days', interval '7 days') AS w
),
writes AS (
  SELECT DISTINCT date_trunc('week', ol."createdAt") AS week_start,
         u.id,
         date_trunc('week', u."createdAt") AS signup_week
  FROM operation_logs ol
  JOIN users u ON u.id = ol."userId"
  CROSS JOIN p
  WHERE ol.action IN (SELECT action FROM tools)
    AND ol.status = ANY (string_to_array(:'ok_statuses', ','))
    AND ol."createdAt" >= date_trunc('week', p.as_of) - interval '26 weeks'
    AND NOT (u."soundcloudId" = ANY (p.admins))
)
SELECT w.week_start::date AS week_start,
       COUNT(x.id) AS accounts,
       COUNT(x.id) FILTER (WHERE x.signup_week = w.week_start) AS of_which_signed_up_that_week
FROM weeks w
LEFT JOIN writes x USING (week_start)
GROUP BY w.week_start
ORDER BY w.week_start;

-- name: weekly-guardrails
-- Guardrails, last 26 complete weeks, admins excluded.
--   operations / errors  every row except view:*, read:* and auth-*, the
--                        console's definition; bulk jobs count once per chunk
--   runs                 one per thing a user asked for where the row carries
--                        a run id; otherwise one per row
--   runs_rate_limited    runs marked rate limited, or in which a request was
--                        re-sent after a 429
--   runs_instrumented    runs carrying run metadata; before instrumentation
--                        the rate-limit share is a lower bound
--   bug_reports          in-app feedback of type bug, spam excluded
-- Cannot see: deleted accounts, failures that wrote no row, a request cut off
-- by a restart (see docs/sql/analysis-job-baseline.sql for those).
\echo '## weekly-guardrails'
WITH p AS (
  SELECT (:'as_of'::timestamptz AT TIME ZONE 'UTC') AS as_of,
         string_to_array(replace(:'admin_ids', ' ', ''), ',')::int[] AS admins
),
weeks AS (
  SELECT w AS week_start
  FROM p, generate_series(date_trunc('week', p.as_of) - interval '26 weeks',
                          date_trunc('week', p.as_of) - interval '7 days', interval '7 days') AS w
),
ops AS (
  SELECT date_trunc('week', ol."createdAt") AS week_start,
         ol."userId" AS user_id,
         ol.action,
         COALESCE(ol.metadata->'run'->>'id', ol.metadata->'run'->>'req', ol.id) AS run_key,
         ol.status = 'error' AS failed,
         COALESCE(ol.metadata->>'rateLimited', 'false') NOT IN ('false', '0')
           OR COALESCE(ol."errorCode", '') = 'RATE_LIMITED'
           OR COALESCE(ol.metadata->'sc'->'retries'->>'r429', '0') <> '0' AS limited,
         ol.metadata->'run' IS NOT NULL AS instrumented
  FROM operation_logs ol
  JOIN users u ON u.id = ol."userId"
  CROSS JOIN p
  WHERE ol.action NOT LIKE 'view:%'
    AND ol.action NOT LIKE 'read:%'
    AND ol.action NOT LIKE 'auth-%'
    AND ol."createdAt" >= date_trunc('week', p.as_of) - interval '26 weeks'
    AND NOT (u."soundcloudId" = ANY (p.admins))
),
runs AS (
  SELECT week_start,
         COUNT(*) AS operations,
         COUNT(*) FILTER (WHERE failed) AS errors,
         bool_or(limited) AS limited,
         bool_or(instrumented) AS instrumented
  FROM ops
  GROUP BY week_start, user_id, action, run_key
),
by_week AS (
  SELECT week_start,
         SUM(operations) AS operations,
         SUM(errors) AS errors,
         COUNT(*) AS runs,
         COUNT(*) FILTER (WHERE limited) AS runs_rate_limited,
         COUNT(*) FILTER (WHERE instrumented) AS runs_instrumented
  FROM runs GROUP BY week_start
),
bugs AS (
  SELECT date_trunc('week', f."createdAt") AS week_start,
         COUNT(*) AS bug_reports,
         COUNT(DISTINCT f."userId") AS bug_accounts
  FROM feedback f
  JOIN users u ON u.id = f."userId"
  CROSS JOIN p
  WHERE f.type = 'bug' AND f.status <> 'spam'
    AND NOT (u."soundcloudId" = ANY (p.admins))
  GROUP BY 1
)
SELECT w.week_start::date AS week_start,
       COALESCE(r.operations, 0) AS operations,
       COALESCE(r.errors, 0) AS errors,
       ROUND(r.errors / NULLIF(r.operations, 0), 4) AS error_rate,
       COALESCE(r.runs, 0) AS runs,
       COALESCE(r.runs_rate_limited, 0) AS runs_rate_limited,
       ROUND(r.runs_rate_limited::numeric / NULLIF(r.runs, 0), 4) AS rate_limited_share,
       COALESCE(r.runs_instrumented, 0) AS runs_instrumented,
       COALESCE(b.bug_reports, 0) AS bug_reports,
       COALESCE(b.bug_accounts, 0) AS bug_accounts
FROM weeks w
LEFT JOIN by_week r USING (week_start)
LEFT JOIN bugs b USING (week_start)
ORDER BY w.week_start;

ROLLBACK;
