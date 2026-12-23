-- CONTRACT C1 — NOT A MIGRATION. Do not apply this file.
--
-- It states the tables the job platform's parts agree on. The file Cole
-- applies will be written later in docs/sql/, generated with
-- `prisma migrate diff` from prisma/schema.prisma and made re-runnable, as
-- every schema change in this repository is.
--
-- ---------------------------------------------------------------------------
-- Which Postgres schema: `public`, not a schema of their own
-- ---------------------------------------------------------------------------
-- The plan drew these tables in a schema named `jobs` and left the choice
-- open. Worked out from this repository:
--
--   * The web app writes `jobs`, `job_items` and `job_outbox` in one
--     transaction and reads `job_events`, so it needs them as Prisma models.
--     Prisma (5.22 here) sees a second schema only with the `multiSchema`
--     preview feature, which requires `schemas = [...]` on the datasource and
--     `@@schema` on every existing model: a change to all 20-odd models for
--     no gain.
--   * tests/account-deletion-cascade.test.js and tests/routes/export.test.js
--     derive "every per-user table cascades and is exported" from
--     prisma/schema.prisma. A table Prisma cannot see would escape both, and
--     the privacy page promises the export is complete.
--   * server/lib/schema-preflight.js checks `table_schema = current_schema()`.
--     Tables elsewhere would not be checked at boot.
--   * The hazard the repository guards against (a `prisma db push` dropping a
--     production table that `main` does not declare) is met by declaring the
--     tables in `main`, exactly as the cross-branch tables are today.
--
-- So: everything below is in `public`, declared in prisma/schema.prisma,
-- listed in schema-preflight.js, cascaded and exported. The one exception is
-- the Postgres queue library's own tables. They are created by that library's
-- migration command, are not declared in Prisma, and so must live where no
-- Prisma command looks: a schema named `river`, which the library supports.
-- A `db push` manages only the schemas on the datasource, so it cannot touch
-- them.
--
-- Names are prefixed (`job_`, `rate_`, `sc_`) because `public` is shared with
-- the web app's tables.
--
-- ---------------------------------------------------------------------------
-- Conventions
-- ---------------------------------------------------------------------------
--   * Ids and counts only. No title, username or URL in any column (P9).
--   * `state_reason` and `error_code` hold fixed codes, never an error's text.
--   * Every table keyed to a user cascades when the user row is deleted.
--   * Times are timestamptz. (The existing tables use timestamp without a
--     zone, holding UTC; the new ones do not repeat that.)
--   * The write rules a worker must follow (intent before effect, outcome
--     conditional on the fence) are stated beside the columns they use.

CREATE TABLE jobs (
  id                  text PRIMARY KEY,                 -- ULID, made by the web app
  user_id             text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  soundcloud_id       bigint NOT NULL,                  -- the account the job acts on
  kind                text NOT NULL
    CHECK (kind IN ('bulk_unfollow', 'bulk_unlike', 'bulk_unrepost', 'bulk_like',
                    'likes_to_playlist', 'playlist_clone', 'playlist_merge')),
  mode                text NOT NULL DEFAULT 'live'
    CHECK (mode IN ('live', 'shadow')),                 -- shadow: planned and budgeted, never written
  engine              text NOT NULL
    CHECK (engine IN ('pgqueue', 'broker')),
  state               text NOT NULL
    CHECK (state IN ('queued', 'running', 'parked', 'succeeded', 'partial', 'failed', 'cancelled')),
  state_reason        text,                             -- see "State reasons" below
  params              jsonb NOT NULL,                   -- ids and options only
  client_run_id       text NOT NULL,                    -- the browser's run id (C10)

  -- Session rule (see README, "A reading that is not Cole's own words").
  -- true for kinds that may not outlive the user's session (today: bulk_like).
  -- A worker sends a write for such a job only while client_seen_at is recent.
  session_bound       boolean NOT NULL,
  client_seen_at      timestamptz,                      -- last time the browser's event stream was open

  items_total         integer NOT NULL DEFAULT 0,
  items_applied       integer NOT NULL DEFAULT 0,
  items_noop          integer NOT NULL DEFAULT 0,
  items_failed        integer NOT NULL DEFAULT 0,
  items_unknown       integer NOT NULL DEFAULT 0,
  items_skipped       integer NOT NULL DEFAULT 0,

  -- Lease. A claim sets lease_owner and lease_expires_at and adds 1 to fence
  -- in one statement. Every later write by that worker, to this row and to
  -- job_items, carries `WHERE fence = <its number>`; zero rows updated means
  -- the lease was lost and the worker stops without writing anything else.
  lease_owner         text,
  lease_expires_at    timestamptz,
  fence               bigint NOT NULL DEFAULT 0,

  parked_until        timestamptz,                      -- set only in state 'parked'
  promised_finish_at  timestamptz,                      -- the first finish time shown to the user; never moved earlier or later
  deadline_at         timestamptz NOT NULL,             -- no write is sent after this (see "Deadline")
  cancel_requested_at timestamptz,
  traceparent         text,                             -- W3C trace context of the submission
  created_at          timestamptz NOT NULL DEFAULT now(),
  started_at          timestamptz,                      -- first claim
  finished_at         timestamptz,                      -- set with a terminal state
  UNIQUE (user_id, client_run_id)                       -- a repeated submit returns the same job
);
CREATE INDEX jobs_state_created_idx ON jobs (state, created_at);
CREATE INDEX jobs_user_created_idx  ON jobs (user_id, created_at);
-- One live write job per user at a time (P4) is enforced by the claim query,
-- not by an index: a user's second job stays 'queued' until the first ends.

-- State reasons (fixed codes):
--   failed:    guard_refused, playlist_changed, playlist_too_large,
--              playlist_read_incomplete, not_found, forbidden, reauth_required,
--              deadline_passed, internal
--   partial:   items_failed, items_unknown, allowance_exhausted, deadline_passed
--   cancelled: user_cancelled, account_disconnected, account_deleted,
--              session_ended, rolled_back
--   parked:    bucket_empty, account_ceiling, paused
--
-- Deadline.
--   Background kinds: deadline_at = created_at + 7 days (Cole, 2026-12-23).
--   It is the longest a job may wait across allowance resets before the user
--   is assumed to have moved on.
--   Session-bound kinds: deadline_at = created_at + 24 hours, and the job is
--   never parked. When the allowance is empty it ends 'partial' with
--   'allowance_exhausted', and when the browser has been gone longer than the
--   session grace (a worker setting, 60 s to start) it ends 'cancelled' with
--   'session_ended'. Both are the session rule and go when it does.

CREATE TABLE job_items (
  job_id       text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  seq          integer NOT NULL,                        -- planning order; items of a job run in seq order
  op           text NOT NULL
    CHECK (op IN ('like', 'unlike', 'unfollow', 'unrepost',
                  'playlist_read', 'playlist_create', 'playlist_put', 'playlist_delete')),
  target_id    bigint,                                  -- track, user or playlist id; null for a create
  target_type  text CHECK (target_type IN ('track', 'user', 'playlist')),
  payload      jsonb,                                   -- playlist ops: intended ids, base hash and length; a create: sharing only
  state        text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'in_flight', 'applied', 'noop', 'failed', 'unknown', 'skipped')),
  attempts     integer NOT NULL DEFAULT 0,
  fence        bigint,                                  -- the fence of the worker that last marked it in_flight
  http_status  integer,
  error_code   text,                                    -- fixed code
  intent_at    timestamptz,                             -- set, with state 'in_flight', in a committed transaction BEFORE the HTTP call
  settled_at   timestamptz,
  PRIMARY KEY (job_id, seq)
);
-- After a crash, the rows in 'in_flight' are exactly the calls whose outcome
-- is not known. Recovery by op: like/unlike/unfollow/unrepost run again;
-- playlist_put re-reads and compares; playlist_create searches before it
-- creates again, and becomes 'unknown' on any doubt.
--
-- A playlist title is not stored here. The create's title stays in
-- jobs.params for as long as the job row lives, and is the one piece of user
-- text the tables hold. Allowed by Cole on 2026-12-23 as the one exception to
-- "ids, never titles" (P9): a create cannot be retried or reconciled without
-- the title.

CREATE TABLE job_events (
  id      bigserial PRIMARY KEY,                        -- the server-sent event id; a reconnect resumes after it
  job_id  text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  at      timestamptz NOT NULL DEFAULT now(),
  type    text NOT NULL
    CHECK (type IN ('state', 'progress', 'parked', 'eta', 'done')),
  data    jsonb NOT NULL                                -- counts, times and fixed codes
);
CREATE INDEX job_events_job_id_idx ON job_events (job_id, id);

CREATE TABLE job_outbox (
  id         bigserial PRIMARY KEY,
  job_id     text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  wake       jsonb NOT NULL,                            -- a C3 wake message
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at    timestamptz                                -- set by the relay after the queue accepted it
);
CREATE INDEX job_outbox_unsent_idx ON job_outbox (id) WHERE sent_at IS NULL;
-- The web app inserts the jobs row, its job_items and one job_outbox row in
-- one transaction. That is the whole of its dealing with the queue.

CREATE TABLE rate_buckets (
  bucket      text PRIMARY KEY
    CHECK (bucket IN ('general', 'likes', 'reposts', 'search', 'playback', 'downloads')),
  window_sec  integer NOT NULL,
  allowance   integer NOT NULL,                         -- configuration, corrected from headers when they are plausible
  reserve     integer NOT NULL DEFAULT 0,               -- never granted to jobs (kept for interactive use)
  remaining   integer NOT NULL,
  resets_at   timestamptz,
  source      text NOT NULL CHECK (source IN ('config', 'headers')),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rate_grants (
  id          bigserial PRIMARY KEY,
  job_id      text REFERENCES jobs(id) ON DELETE CASCADE,
  user_id     text REFERENCES users(id) ON DELETE CASCADE,
  buckets     text[] NOT NULL,                          -- a like needs both 'general' and 'likes'
  granted_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,                     -- a grant never reported is counted as spent at this time
  reported_at timestamptz,
  http_status integer
);
CREATE INDEX rate_grants_open_idx ON rate_grants (expires_at) WHERE reported_at IS NULL;

CREATE TABLE sc_rate_observations (
  id             bigserial PRIMARY KEY,
  at             timestamptz NOT NULL DEFAULT now(),
  source         text NOT NULL CHECK (source IN ('web', 'worker')),
  endpoint_class text NOT NULL
    CHECK (endpoint_class IN ('likes', 'reposts', 'followings', 'playlists', 'tracks', 'auth', 'other')),
  method         text NOT NULL,
  http_status    integer NOT NULL,                      -- 0: no response arrived
  rl_limit       integer,                               -- null when the header was missing or unusable
  rl_remaining   integer,
  rl_reset       timestamptz,
  retry_after_s  integer,
  duration_ms    integer
);
CREATE INDEX sc_rate_observations_at_idx ON sc_rate_observations (at);
-- No user and no id: this table is not per-user, like `metrics`.

-- ---------------------------------------------------------------------------
-- Cascade, export and retention
-- ---------------------------------------------------------------------------
--   Cascade: jobs → users; job_items, job_events, job_outbox, rate_grants →
--     jobs (and rate_grants → users). Deleting a user removes all of it.
--   Export (GET /api/auth/export): jobs with its counts and states, and
--     job_items. job_events, job_outbox and rate_grants are working state
--     derived from those and are export exceptions with that reason (Cole,
--     2026-12-23). The privacy page says "every row keyed to you", so its
--     wording is checked when the tables are built.
--   Retention: job_items and job_events are pruned a set time after
--     jobs.finished_at; sc_rate_observations and settled rate_grants by age.
--     The periods are Cole's and the code is in server/lib/retention.js,
--     which always stops for him.
--   A disconnect or an account deletion sets cancel_requested_at on the
--     user's unfinished jobs in the same transaction that removes the token
--     row (the rule every teardown already follows for the growth job).
