/**
 * Turn operation-log rows into a job trace: one line per user-level job, for
 * replaying real load against a simulator (contract C8,
 * docs/plans/job-platform/contracts/trace.schema.json).
 *
 * A trace leaves this database, so it holds no user id, SoundCloud id, track
 * id, playlist id or name. Users and jobs are keyed hashes (HMAC-SHA-256 with
 * a key the exporter makes for one export and does not keep, unless the
 * operator supplies one), and everything else is a count, a duration or a
 * fixed word.
 *
 * The definition of a job is the one in docs/sql/analysis-job-baseline.sql,
 * line for line, because phase one's gate is that the two counts are equal:
 *
 *   - only finishing rows of the seven job tools that carry `metadata.run`,
 *     plus start markers answered with a 5xx and no finishing row;
 *   - grouped by user, action and `run.id`, or `run.req` when the client
 *     sent no run;
 *   - a row starts at its start marker's time when there is one, else at
 *     `createdAt - durationMs`.
 *
 * tests/job-trace.integration.test.js runs both against the same rows.
 */
import { createHmac } from 'node:crypto';

export const TRACE_VERSION = 1;
export const RUN_START_ACTION = 'read:run-start';

/** Operation-log action → job kind (the platform's name for the same tool). */
export const JOB_KINDS = Object.freeze({
  'bulk-unlike': 'bulk_unlike',
  'bulk-like': 'bulk_like',
  'bulk-unfollow': 'bulk_unfollow',
  'bulk-remove-reposts': 'bulk_unrepost',
  'from-likes': 'likes_to_playlist',
  clone: 'playlist_clone',
  merge: 'playlist_merge',
});

const CHUNKED = new Set(['bulk-unlike', 'bulk-like', 'bulk-unfollow', 'bulk-remove-reposts']);

export const JOB_ACTIONS = Object.freeze(Object.keys(JOB_KINDS));

/** A whole number from 0 to 999,999,999, as a number or as digits; else null. */
function int(value) {
  const n = typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : value;
  return Number.isInteger(n) && n >= 0 && n <= 999_999_999 ? n : null;
}

function ms(value) {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function keyedHash(key, label, value) {
  return createHmac('sha256', key).update(`${label}\0${value}`).digest('hex').slice(0, 24);
}

/**
 * @param {Array<object>} rows operation_logs rows in the window: at least
 *   `userId`, `action`, `status`, `createdAt`, `durationMs`, `trackCount`,
 *   `itemCount`, `errorCode`, `metadata`. Other actions are ignored.
 * @returns {Array<object>} jobs, in start order, still carrying `userId` and
 *   `jobKey`. Not for output: `toTraceLines` drops both.
 */
export function buildJobs(rows) {
  const markerStart = new Map();
  const finished = new Set();
  for (const row of rows) {
    const req = row.metadata?.run?.req;
    if (typeof req !== 'string') continue;
    const key = `${row.userId}\0${req}`;
    if (row.action === RUN_START_ACTION) {
      const at = ms(row.createdAt);
      if (!markerStart.has(key) || at < markerStart.get(key)) markerStart.set(key, at);
    } else if (Object.hasOwn(JOB_KINDS, row.action)) {
      finished.add(key);
    }
  }

  // A request that failed without a finishing row (several handlers answer a
  // 5xx without logging) is still a request of a job: its start marker,
  // annotated `answered`, stands in for the row.
  const requests = [];
  for (const row of rows) {
    if (row.action === RUN_START_ACTION) {
      const meta = row.metadata;
      const answered = int(meta?.answered);
      if (typeof meta?.run?.req !== 'string' || !Object.hasOwn(JOB_KINDS, meta.for)) continue;
      if (answered === null || answered < 500) continue;
      if (finished.has(`${row.userId}\0${meta.run.req}`)) continue;
      requests.push({
        userId: row.userId,
        action: meta.for,
        status: 'error',
        createdAt: new Date(ms(row.createdAt) + (int(meta.ms) ?? 0)),
        durationMs: null,
        trackCount: 0,
        itemCount: 0,
        errorCode: null,
        metadata: { run: meta.run },
      });
    } else {
      requests.push(row);
    }
  }

  const groups = new Map();
  for (const row of requests) {
    if (!Object.hasOwn(JOB_KINDS, row.action)) continue;
    const run = row.metadata?.run;
    if (typeof run?.req !== 'string') continue;
    const hasRunId = typeof run.id === 'string';
    const jobKey = hasRunId ? run.id : run.req;
    const groupKey = `${row.userId}\0${row.action}\0${jobKey}`;
    const endedAt = ms(row.createdAt);
    const startedAt = markerStart.get(`${row.userId}\0${run.req}`)
      ?? endedAt - Math.max(0, int(row.durationMs) ?? 0);

    let job = groups.get(groupKey);
    if (!job) {
      job = {
        userId: row.userId,
        action: row.action,
        jobKey,
        chunked: CHUNKED.has(row.action),
        hasRunId: false,
        requests: 0,
        okRequests: 0,
        startedAt,
        endedAt,
        plannedTotal: null,
        plannedChunks: null,
        chunkIndexes: new Set(),
        succeeded: 0,
        attempted: 0,
        trackCount: 0,
        rateLimited: false,
        playlists: 0,
      };
      groups.set(groupKey, job);
    }
    job.hasRunId = job.hasRunId || hasRunId;
    job.requests += 1;
    if (row.status === 'success' || row.status === 'split') job.okRequests += 1;
    job.startedAt = Math.min(job.startedAt, startedAt);
    job.endedAt = Math.max(job.endedAt, endedAt);
    const total = int(run.total);
    const chunks = int(run.chunks);
    const index = int(run.index);
    if (total !== null) job.plannedTotal = Math.max(job.plannedTotal ?? total, total);
    if (chunks !== null) job.plannedChunks = Math.max(job.plannedChunks ?? chunks, chunks);
    if (index !== null) job.chunkIndexes.add(index);
    job.succeeded += int(row.metadata?.succeeded) ?? 0;
    job.attempted += int(row.metadata?.total) ?? int(row.itemCount) ?? 0;
    job.trackCount += int(row.trackCount) ?? 0;
    if (row.metadata?.rateLimited === true || row.errorCode === 'RATE_LIMITED') job.rateLimited = true;
    // Playlists a merge read, or a split wrote: counts only.
    job.playlists += int(row.metadata?.sourceCount)
      ?? int(row.metadata?.numPlaylistsCreated)
      ?? int(row.metadata?.playlistsCreated)
      ?? 0;
  }

  const jobs = [];
  for (const job of groups.values()) {
    const planned = job.hasRunId ? job.plannedTotal : job.attempted;
    // Size: what was asked for. The chunked tools know it up front (the
    // browser's planned total); a single-request tool is sized by the tracks
    // it wrote, because a clone does not know its size when it is submitted.
    let items;
    if (!job.chunked) items = job.trackCount;
    else if (job.hasRunId) items = job.plannedTotal;
    else items = job.attempted;
    let outcome;
    if (job.chunked) {
      if (job.succeeded > 0 && planned !== null && job.succeeded >= planned) outcome = 'success';
      else if (job.succeeded === 0) outcome = 'error';
      else outcome = 'partial';
    } else if (job.okRequests === job.requests) outcome = 'success';
    else if (job.okRequests === 0) outcome = 'error';
    else outcome = 'partial';

    jobs.push({
      userId: job.userId,
      jobKey: job.jobKey,
      action: job.action,
      kind: JOB_KINDS[job.action],
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      items: Math.max(1, items ?? 0),
      playlists: job.playlists,
      requests: job.requests,
      durationMs: Math.max(0, job.endedAt - job.startedAt),
      outcome,
      rateLimited: job.rateLimited,
      incomplete: job.hasRunId && job.plannedChunks !== null && job.chunkIndexes.size < job.plannedChunks,
    });
  }
  jobs.sort((a, b) => a.startedAt - b.startedAt || a.jobKey.localeCompare(b.jobKey));
  return jobs;
}

/**
 * @param {ReturnType<typeof buildJobs>} jobs
 * @param {string|Buffer} key  HMAC key; at least 32 bytes
 * @returns {string[]} one JSON document per job, in start order
 */
export function toTraceLines(jobs, key) {
  if (!key || Buffer.byteLength(key) < 32) {
    throw new Error('A trace needs a hash key of at least 32 bytes.');
  }
  const start = jobs.length > 0 ? Math.min(...jobs.map((j) => j.startedAt)) : 0;
  return jobs.map((job) => JSON.stringify({
    v: TRACE_VERSION,
    job: keyedHash(key, 'job', `${job.userId}\0${job.action}\0${job.jobKey}`),
    user: keyedHash(key, 'user', job.userId),
    kind: job.kind,
    t_ms: job.startedAt - start,
    items: job.items,
    shape: { playlists: job.playlists },
    observed: {
      runs: job.requests,
      duration_ms: job.durationMs,
      outcome: job.outcome,
      rate_limited: job.rateLimited,
      incomplete: job.incomplete,
    },
  }));
}

/** Counts printed beside a trace, so a report can state what it replayed. */
export function summarizeJobs(jobs) {
  const byKind = {};
  for (const job of jobs) byKind[job.kind] = (byKind[job.kind] || 0) + 1;
  return {
    jobs: jobs.length,
    users: new Set(jobs.map((j) => j.userId)).size,
    byKind,
    firstStart: jobs.length ? new Date(jobs[0].startedAt).toISOString() : null,
    lastEnd: jobs.length ? new Date(Math.max(...jobs.map((j) => j.endedAt))).toISOString() : null,
  };
}

/**
 * Read the rows a trace is built from, inside a transaction the caller has
 * made read-only. Only counts and the run fields are selected from
 * `metadata`: the id lists stored there never leave the database.
 *
 * @param {{ $queryRaw: Function, $executeRawUnsafe: Function }} tx
 * @param {Date} since inclusive
 * @param {Date} until exclusive
 */
export async function fetchTraceRows(tx, since, until) {
  // "createdAt" is a timestamp without a zone holding UTC.
  await tx.$executeRawUnsafe("SET LOCAL TIME ZONE 'UTC'");
  return tx.$queryRaw`
    SELECT o."userId", o.action, o.status, o."createdAt", o."durationMs",
           o."trackCount", o."itemCount", o."errorCode",
           jsonb_build_object(
             'run', o.metadata->'run',
             'for', o.metadata->'for',
             'answered', o.metadata->'answered',
             'ms', o.metadata->'ms',
             'succeeded', o.metadata->'succeeded',
             'total', o.metadata->'total',
             'rateLimited', o.metadata->'rateLimited',
             'sourceCount', o.metadata->'sourceCount',
             'numPlaylistsCreated', o.metadata->'numPlaylistsCreated',
             'playlistsCreated', o.metadata->'playlistsCreated'
           ) AS metadata
    FROM operation_logs o
    WHERE o."createdAt" >= ${since}::timestamptz
      AND o."createdAt" <  ${until}::timestamptz
      AND (o.action = ANY (${[...JOB_ACTIONS]}::text[]) OR o.action = ${RUN_START_ACTION})
  `;
}
