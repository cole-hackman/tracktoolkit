/**
 * The baseline query and the trace exporter, against a real Postgres and the
 * same rows.
 *
 *   - `job_count` from docs/sql/analysis-job-baseline.sql equals the number of
 *     lines the exporter writes, and the two agree per tool and per outcome.
 *     That equality is the gate for phase one of the job platform
 *     (docs/plans/job-platform/). The SQL is read out of the file, so the
 *     text Cole runs is the text that is tested;
 *   - the file's statement runs inside a READ ONLY transaction;
 *   - the export script itself is run, and its file holds no id from the rows.
 *
 * Skipped unless TT_TEST_DATABASE_URL points at a THROWAWAY local database
 * whose schema is in sync. It deletes the users whose id starts with `jt-`
 * and reads every operation_logs row in its window (the year 2001), so the
 * database must hold no other rows dated then.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const url = process.env.TT_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SINCE = '2001-01-01T00:00:00Z';
const UNTIL = '2002-01-01T00:00:00Z';
const T0 = Date.parse('2001-03-01T12:00:00Z');
const at = (seconds) => new Date(T0 + seconds * 1000);

/** The one statement of the SQL file, with its window set to the fixtures'. */
function baselineStatement() {
  const text = readFileSync(join(ROOT, 'docs', 'sql', 'analysis-job-baseline.sql'), 'utf8');
  const start = text.indexOf('WITH params AS (');
  const end = text.lastIndexOf('ROLLBACK;');
  expect(start).toBeGreaterThan(-1);
  expect(text.slice(0, start)).toMatch(/BEGIN TRANSACTION READ ONLY;\s[\s\S]*SET LOCAL TIME ZONE 'UTC';\s*$/);
  let sql = text.slice(start, end).trim().replace(/;$/, '');
  const windowed = sql
    .replace("timestamptz '2000-01-01 00:00Z' AS since", `timestamptz '${SINCE}' AS since`)
    .replace(/now\(\)\s+AS until/, `timestamptz '${UNTIL}' AS until`);
  expect(windowed).not.toBe(sql);
  expect(windowed).toContain(SINCE);
  expect(windowed).toContain(UNTIL);
  sql = windowed;
  return sql;
}

maybe('job baseline query and trace exporter agree', () => {
  let prisma;
  let dir;
  let report;
  let jobs;

  const users = ['jt-a', 'jt-b', 'jt-c'];
  let seq = 0;
  const op = (userId, action, seconds, over = {}) => {
    seq += 1;
    const { run, metadata, ...rest } = over;
    return {
      id: `jt-row-${seq}`,
      userId,
      action,
      status: 'success',
      createdAt: at(seconds),
      durationMs: 5000,
      metadata: run === null ? metadata ?? null : { run: { v: 1, req: `jt-req-${seq}`, ...run }, ...metadata },
      ...rest,
    };
  };
  const sc = (by, retries = { r429: 0, gateway: 0 }) => ({ v: 1, calls: 0, retries, by });
  const lat = (bucket, n) => { const a = new Array(11).fill(0); a[bucket] = n; return a; };

  function fixtures() {
    const bigRun = { id: 'jt-run-big-0000001', total: 250, chunks: 3 };
    const stopped = { id: 'jt-run-stopped-001', total: 300, chunks: 3 };
    const shared = { id: 'jt-run-shared-0001', total: 1, chunks: 1, index: 0 };
    const rows = [
      // One 250-track unlike in three chunks: one job, success.
      op('jt-a', 'bulk-unlike', 20, { run: { ...bigRun, index: 0 }, trackCount: 100, itemCount: 100, metadata: {
        total: 100, succeeded: 100, trackIds: [900000001, 900000002],
        sc: sc({ 'likes:DELETE': { n: 100, st: { 200: 98, 404: 2 }, lat: lat(2, 100), rl: { seen: 100, bad: 0, limit: 500, limitMax: 500, remaining: 310, reset: 983534400 } } }),
      } }),
      op('jt-a', 'bulk-unlike', 45, { run: { ...bigRun, index: 1 }, trackCount: 100, itemCount: 100, metadata: {
        total: 100, succeeded: 100,
        sc: sc({ 'likes:DELETE': { n: 100, st: { 200: 100 }, lat: lat(3, 100), rl: { seen: 100, bad: 1, limit: 500, limitMax: 500, remaining: 210, reset: 983534400 } } }),
      } }),
      op('jt-a', 'bulk-unlike', 60, { run: { ...bigRun, index: 2 }, trackCount: 50, itemCount: 50, metadata: { total: 50, succeeded: 50 } }),
      // A like run that met the rate limit on its second chunk and never sent a third.
      op('jt-b', 'bulk-like', 100, { run: { ...stopped, index: 0 }, itemCount: 100, metadata: { total: 100, succeeded: 100 } }),
      op('jt-b', 'bulk-like', 160, { run: { ...stopped, index: 1 }, status: 'error', errorCode: 'RATE_LIMITED', itemCount: 100, metadata: {
        total: 100, succeeded: 0, failed: 1, skipped: 99, rateLimited: true,
        sc: sc({ 'likes:POST': { n: 4, st: { 429: 4 }, lat: lat(1, 4), ra: { n: 3, bad: 1, min: 1, max: 30 }, rl: { seen: 4, bad: 4 } } }, { r429: 3, gateway: 0 }),
      } }),
      // No client run (the extension, the single unlike in the playlist editor): one job each.
      op('jt-a', 'from-likes', 200, { trackCount: 40, durationMs: null }),
      op('jt-b', 'bulk-unlike', 210, { itemCount: 1, metadata: { total: 1, succeeded: 1 } }),
      op('jt-b', 'bulk-unlike', 215, { itemCount: 1, status: 'error', errorCode: 'ALL_ITEMS_FAILED', metadata: { total: 1, succeeded: 0, failed: 1 } }),
      // The same run id under two users and two actions: three jobs.
      op('jt-a', 'bulk-unfollow', 300, { run: shared, itemCount: 1, metadata: { total: 1, succeeded: 1 } }),
      op('jt-c', 'bulk-unfollow', 301, { run: shared, itemCount: 1, metadata: { total: 1, succeeded: 1 } }),
      op('jt-c', 'bulk-remove-reposts', 302, { run: shared, itemCount: 1, metadata: { total: 1, succeeded: 1 } }),
      // Single-request tools.
      op('jt-c', 'merge', 400, { status: 'split', trackCount: 900, run: { id: 'jt-run-merge-00001', total: 4, chunks: 1, index: 0 }, metadata: { sourceCount: 4, playlistsCreated: 2 } }),
      op('jt-c', 'clone', 410, { status: 'error', errorCode: 'PLAYLIST_NOT_FOUND' }),
      // Not jobs: rows from before the instrumentation, a read, another tool, a row outside the window.
      op('jt-a', 'bulk-unlike', 500, { run: null, itemCount: 100, metadata: { total: 100, succeeded: 100 } }),
      op('jt-a', 'bulk-like', 501, { run: null, status: 'error' }),
      op('jt-a', 'read:likes', 502, { run: null, metadata: {
        scCalls: 3,
        sc: sc({ 'likes:GET': { n: 3, st: { 200: 3 }, lat: lat(5, 3), rl: { seen: 3, bad: 0, limit: 500, limitMax: 15000, remaining: 12, reset: 983534400 } } }),
      } }),
      op('jt-a', 'resolve', 503),
      { ...op('jt-a', 'bulk-unlike', 0, { itemCount: 1, metadata: { total: 1, succeeded: 1 } }), createdAt: new Date('2003-01-01T00:00:00Z') },
    ];
    // Start markers: one for the from-likes row (its only source of a start
    // time), one cut off, one answered with a refusal.
    const fromLikes = rows.find((r) => r.action === 'from-likes');
    const startMarker = (userId, tool, req, seconds, extra = {}) => ({
      ...op(userId, 'read:run-start', seconds, { run: null, durationMs: null }),
      metadata: { run: { v: 1, req }, for: tool, ...extra },
    });
    rows.push(
      startMarker('jt-a', 'from-likes', fromLikes.metadata.run.req, 188),
      startMarker('jt-a', 'merge', 'jt-req-cut-off', 600),
      startMarker('jt-b', 'bulk-unlike', 'jt-req-refused', 610, { answered: 409, ms: 3 }),
      // A clone that failed with a 502: the handler logs nothing, so the
      // marker is the only record, and it is a failed job.
      startMarker('jt-b', 'clone', 'jt-req-failed', 620, {
        answered: 502, ms: 4000,
        sc: sc({ 'playlists:GET': { n: 2, st: { 200: 1, 502: 1 }, lat: lat(4, 2) } }, { r429: 0, gateway: 1 }),
      }),
      // The client left and nothing was logged: neither a job nor a cut-off.
      startMarker('jt-c', 'from-likes', 'jt-req-gone', 630, { clientGone: true }),
      // Answered 500, but a finishing row exists: the row counts, once.
      startMarker('jt-c', 'clone', rows.find((r) => r.action === 'clone').metadata.run.req, 405, { answered: 500, ms: 5000 }),
      // Odd values must not stop the report or split the two counts.
      { ...op('jt-a', 'bulk-unfollow', 700, { itemCount: 1, metadata: { total: 'many', succeeded: 1.5 } }),
        metadata: { run: { v: 1, req: 'jt-req-odd', id: 'jt-run-odd-0000001', total: 1.5, chunks: 'x', index: -1 }, total: 'many', succeeded: 1.5 } },
      { ...op('jt-a', 'bulk-unfollow', 701, { run: null }), metadata: { run: { v: 1, req: 12345 } } },
    );
    return rows;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    const pkg = (await import('@prisma/client')).default;
    prisma = new pkg.PrismaClient({ datasources: { db: { url } } });
    await prisma.user.deleteMany({ where: { id: { startsWith: 'jt-' } } });
    await prisma.user.createMany({
      data: users.map((id, i) => ({ id, soundcloudId: 990000001 + i, username: id })),
    });
    await prisma.operationLog.createMany({ data: fixtures() });

    report = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      await tx.$executeRawUnsafe("SET LOCAL TIME ZONE 'UTC'");
      return tx.$queryRawUnsafe(baselineStatement());
    });

    const { buildJobs, fetchTraceRows } = await import('../server/lib/job-trace.js');
    const rows = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      return fetchTraceRows(tx, new Date(SINCE), new Date(UNTIL));
    });
    jobs = buildJobs(rows);
    dir = mkdtempSync(join(tmpdir(), 'jt-'));
  });

  afterAll(async () => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    await prisma?.user.deleteMany({ where: { id: { startsWith: 'jt-' } } });
    await prisma?.$disconnect();
  });

  const section = (name) => report.filter((r) => r.section === name);
  const num = (v) => (v === null ? null : Number(v));

  test('the job counts are equal, exactly', () => {
    const [{ n }] = section('job_count');
    expect(Number(n)).toBe(12);
    expect(jobs).toHaveLength(Number(n));
  });

  test('per tool, the outcomes, rate-limited and incomplete counts agree', () => {
    const fromSql = Object.fromEntries(section('job_level').map((r) => [r.k1, {
      jobs: num(r.n), success: num(r.v1), partial: num(r.v2), error: num(r.v3), rateLimited: num(r.v5), incomplete: num(r.v6),
    }]));
    const fromExporter = {};
    for (const job of jobs) {
      const t = (fromExporter[job.action] ||= { jobs: 0, success: 0, partial: 0, error: 0, rateLimited: 0, incomplete: 0 });
      t.jobs += 1;
      t[job.outcome] += 1;
      if (job.rateLimited) t.rateLimited += 1;
      if (job.incomplete) t.incomplete += 1;
    }
    expect(fromSql).toEqual(fromExporter);
    expect(fromSql['bulk-like']).toEqual({ jobs: 1, success: 0, partial: 1, error: 0, rateLimited: 1, incomplete: 1 });
    expect(fromSql['bulk-unlike']).toEqual({ jobs: 3, success: 2, partial: 0, error: 1, rateLimited: 0, incomplete: 0 });
  });

  test('sizes and durations agree', () => {
    const sizes = Object.fromEntries(section('job_size').map((r) => [r.k1, [num(r.v1), num(r.v4)]]));
    const expected = {};
    for (const job of jobs) {
      const [lo, hi] = expected[job.action] ?? [Infinity, -Infinity];
      expected[job.action] = [Math.min(lo, job.items), Math.max(hi, job.items)];
    }
    expect(sizes).toEqual(expected);

    const big = jobs.find((j) => j.items === 250);
    expect(big.durationMs).toBe(45_000); // first chunk start (15 s) to last chunk end (60 s)
    const duration = section('job_duration').find((r) => r.k1 === 'bulk-unlike' && r.k2 === '0101-0500');
    expect(num(duration.v1)).toBe(45_000);
    expect(duration.v2).toBeNull();
    expect(duration.note).toBe('too few samples for p95 and p99');

    // from-likes logs no duration; its start comes from the marker.
    expect(jobs.find((j) => j.action === 'from-likes').durationMs).toBe(12_000);
    expect(num(section('job_duration').find((r) => r.k1 === 'from-likes').v1)).toBe(12_000);
  });

  test('run-level rates use every row of the tools, instrumented or not', () => {
    const unlike = section('run_level').find((r) => r.k1 === 'bulk-unlike' && r.k2 === '2001-03');
    expect([num(unlike.n), num(unlike.v1)]).toEqual([6, 5]);
    const like = section('run_level').find((r) => r.k1 === 'bulk-like');
    expect([num(like.n), num(like.v1)]).toEqual([3, 1]);
  });

  test('cut-off requests are counted apart from refusals', () => {
    const rows = Object.fromEntries(
      section('unfinished').map((r) => [r.k1, [num(r.n), num(r.v1), num(r.v2), num(r.v3), num(r.v4)]]),
    );
    expect(rows).toEqual({
      'from-likes': [2, 0, 0, 0, 1],
      merge: [1, 1, 0, 0, 0],
      'bulk-unlike': [1, 0, 1, 0, 0],
      clone: [2, 0, 0, 1, 0],
    });
    const clone = section('job_level').find((r) => r.k1 === 'clone');
    expect([num(clone.n), num(clone.v3)]).toEqual([2, 2]);
  });

  test('the SoundCloud call summary is read from every row that has one', () => {
    const calls = Object.fromEntries(section('sc_calls').map((r) => [r.k1, [num(r.n), num(r.v1), num(r.v2)]]));
    expect(calls).toEqual({
      'likes:DELETE': [200, 0, 0],
      'likes:GET': [3, 0, 0],
      'likes:POST': [4, 4, 1000],
      'playlists:GET': [2, 0, 0],
    });
    expect(section('sc_retries').map((r) => [num(r.n), num(r.v1), num(r.v2)])).toEqual([[5, 3, 1]]);
    expect(section('sc_retry_after').map((r) => [r.k1, num(r.n), num(r.v1), num(r.v2), num(r.v3)]))
      .toEqual([['likes:POST', 3, 1, 30, 1]]);

    const tier = section('rate_limit_tier').map((r) => [r.k1, r.k2, num(r.n), num(r.v1), num(r.v3), num(r.v4)]);
    expect(tier).toEqual([
      ['likes:DELETE', '500', 2, 210, 200, 1],
      ['likes:GET', '500', 1, 12, 3, 0],
      ['likes:POST', 'no usable limit', 1, null, 4, 4],
    ]);
    const coverage = Object.fromEntries(section('coverage').map((r) => [r.k1, num(r.n)]));
    expect(coverage).toEqual({
      bulk_like_jobs: 1, instrumented_days: 1, instrumented_requests: 15, jobs: 12, like_responses_with_headers: 207,
    });

    const del = section('sc_latency').filter((r) => r.k1 === 'likes:DELETE' && num(r.n) > 0);
    expect(del.map((r) => [r.k2, num(r.n), num(r.v2)])).toEqual([['00200', 100, 0.5], ['00400', 100, 1]]);
  });

  test('the export script writes one line per job and no id from the rows', async () => {
    const out = join(dir, 'trace.jsonl');
    const { stdout } = await promisify(execFile)(process.execPath, [
      join(ROOT, 'scripts', 'export-job-trace.mjs'), '--since', SINCE, '--until', UNTIL, '--out', out,
    ], { env: { ...process.env, TRACE_DATABASE_URL: url, TRACE_HASH_KEY: '' .padEnd(32, 'k') } });
    const summary = JSON.parse(stdout);
    const text = readFileSync(out, 'utf8');
    const lines = text.trim().split('\n').map((l) => JSON.parse(l));

    expect(summary.jobs).toBe(Number(section('job_count')[0].n));
    expect(lines).toHaveLength(summary.jobs);
    expect(summary.users).toBe(3);
    expect(text).not.toMatch(/jt-|9900000|900000001|983534400/);
    for (const line of lines) {
      expect(Object.keys(line).sort()).toEqual(['items', 'job', 'kind', 'observed', 'shape', 't_ms', 'user', 'v']);
    }
    expect(lines[0].t_ms).toBe(0);
  });

  test('the script refuses a time without a zone and says nothing of the database', async () => {
    await expect(promisify(execFile)(process.execPath, [
      join(ROOT, 'scripts', 'export-job-trace.mjs'), '--since', '2001-01-01', '--until', UNTIL, '--out', join(dir, 'x'),
    ], { env: { ...process.env, TRACE_DATABASE_URL: url } })).rejects.toMatchObject({
      stderr: expect.stringContaining('ISO-8601 time with a zone'),
    });
  });
});
