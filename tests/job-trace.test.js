import { buildJobs, toTraceLines, summarizeJobs, JOB_KINDS } from '../server/lib/job-trace.js';

const KEY = 'k'.repeat(32);
const T0 = Date.parse('2026-12-23T10:00:00Z');
const at = (seconds) => new Date(T0 + seconds * 1000);

let reqCounter = 0;
function row(over = {}) {
  reqCounter += 1;
  const { run, metadata, ...rest } = over;
  return {
    userId: 'user-a',
    action: 'bulk-unlike',
    status: 'success',
    createdAt: at(10),
    durationMs: 10_000,
    trackCount: 0,
    itemCount: 0,
    errorCode: null,
    metadata: { run: { v: 1, req: `req-${reqCounter}`, ...run }, ...metadata },
    ...rest,
  };
}
const marker = (req, seconds, userId = 'user-a') => ({
  userId, action: 'read:run-start', status: 'success', createdAt: at(seconds), metadata: { run: { v: 1, req }, for: 'x' },
});

describe('buildJobs', () => {
  test('the chunks of one run are one job', () => {
    const run = { id: 'run-1', total: 250, chunks: 3 };
    const jobs = buildJobs([
      row({ run: { ...run, index: 0 }, createdAt: at(20), durationMs: 20_000, metadata: { total: 100, succeeded: 100 } }),
      row({ run: { ...run, index: 1 }, createdAt: at(41), durationMs: 20_000, metadata: { total: 100, succeeded: 100 } }),
      row({ run: { ...run, index: 2 }, createdAt: at(52), durationMs: 10_000, metadata: { total: 50, succeeded: 50 } }),
    ]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      kind: 'bulk_unlike', items: 250, requests: 3, durationMs: 52_000, outcome: 'success', rateLimited: false, incomplete: false,
    });
  });

  test('a run that stopped early is partial and incomplete, against the planned total', () => {
    const run = { id: 'run-2', total: 300, chunks: 3 };
    const [job] = buildJobs([
      row({ run: { ...run, index: 0 }, metadata: { total: 100, succeeded: 100 } }),
      row({ run: { ...run, index: 1 }, status: 'error', errorCode: 'RATE_LIMITED', metadata: { total: 100, succeeded: 0, rateLimited: true } }),
    ]);
    expect(job).toMatchObject({ items: 300, outcome: 'partial', rateLimited: true, incomplete: true });
  });

  test('nothing succeeded is an error', () => {
    const [job] = buildJobs([
      row({ action: 'bulk-like', run: { id: 'run-3', total: 100, chunks: 1, index: 0 }, status: 'error', metadata: { total: 100, succeeded: 0 } }),
    ]);
    expect(job).toMatchObject({ kind: 'bulk_like', outcome: 'error' });
  });

  test('a request with no client run is a job of its own, sized by what it attempted', () => {
    const jobs = buildJobs([
      row({ metadata: { total: 1, succeeded: 1 } }),
      row({ metadata: { total: 1, succeeded: 1 } }),
    ]);
    expect(jobs).toHaveLength(2);
    expect(jobs.map((j) => j.items)).toEqual([1, 1]);
    expect(jobs.every((j) => j.outcome === 'success' && !j.incomplete)).toBe(true);
  });

  test('the same run id under another user or another action is another job', () => {
    const run = { id: 'shared-run-id', total: 1, chunks: 1, index: 0 };
    const jobs = buildJobs([
      row({ run, metadata: { total: 1, succeeded: 1 } }),
      row({ run, userId: 'user-b', metadata: { total: 1, succeeded: 1 } }),
      row({ run, action: 'bulk-unfollow', metadata: { total: 1, succeeded: 1 } }),
    ]);
    expect(jobs).toHaveLength(3);
  });

  test('rows written before the instrumentation, and other actions, are not jobs', () => {
    expect(buildJobs([
      { userId: 'user-a', action: 'bulk-unlike', status: 'success', createdAt: at(1), metadata: { total: 5, succeeded: 5 } },
      { userId: 'user-a', action: 'bulk-unlike', status: 'success', createdAt: at(1), metadata: null },
      row({ action: 'resolve' }),
      row({ action: 'read:likes' }),
      marker('req-x', 0),
    ])).toEqual([]);
  });

  test('single-request tools go by status, size by tracks, and count playlists', () => {
    const jobs = buildJobs([
      row({ action: 'merge', status: 'split', trackCount: 900, run: { id: 'm1', total: 4, chunks: 1, index: 0 }, metadata: { sourceCount: 4 } }),
      row({ action: 'from-likes', status: 'success', trackCount: 120, durationMs: null }),
      row({ action: 'clone', status: 'error', trackCount: 0 }),
    ]);
    const byKind = Object.fromEntries(jobs.map((j) => [j.kind, j]));
    expect(byKind.playlist_merge).toMatchObject({ outcome: 'success', items: 900, playlists: 4 });
    expect(byKind.likes_to_playlist).toMatchObject({ outcome: 'success', items: 120, durationMs: 0 });
    expect(byKind.playlist_clone).toMatchObject({ outcome: 'error', items: 1 });
  });

  test('a start marker gives the start when the row has no duration', () => {
    const r = row({ action: 'from-likes', trackCount: 10, durationMs: null, createdAt: at(30) });
    const [job] = buildJobs([r, marker(r.metadata.run.req, 5), marker(r.metadata.run.req, 2, 'user-b')]);
    expect(job.durationMs).toBe(25_000);
  });

  test('every job tool has a kind', () => {
    expect(Object.keys(JOB_KINDS).sort()).toEqual(
      ['bulk-like', 'bulk-remove-reposts', 'bulk-unfollow', 'bulk-unlike', 'clone', 'from-likes', 'merge'],
    );
  });
});

describe('toTraceLines', () => {
  const rows = [
    row({ userId: 'cku-user-SECRET-1', createdAt: at(100), run: { id: 'run-PRIVATE-1', total: 2, chunks: 1, index: 0 }, metadata: { total: 2, succeeded: 2, trackIds: [111222333, 444555666] } }),
    row({ userId: 'cku-user-SECRET-1', action: 'merge', createdAt: at(300), trackCount: 40, metadata: { sourceCount: 2, playlistIds: [777888999] } }),
    row({ userId: 'cku-user-SECRET-2', createdAt: at(200), metadata: { total: 3, succeeded: 3 } }),
  ];

  test('one line per job, in start order, with offsets from the first start', () => {
    const lines = toTraceLines(buildJobs(rows), KEY).map((l) => JSON.parse(l));
    expect(lines).toHaveLength(3);
    expect(lines.map((l) => l.t_ms)).toEqual([0, 100_000, 200_000]);
    expect(lines[0]).toEqual({
      v: 1,
      job: expect.stringMatching(/^[0-9a-f]{24}$/),
      user: expect.stringMatching(/^[0-9a-f]{24}$/),
      kind: 'bulk_unlike',
      t_ms: 0,
      items: 2,
      shape: { playlists: 0 },
      observed: { runs: 1, duration_ms: 10_000, outcome: 'success', rate_limited: false, incomplete: false },
    });
  });

  test('no user id, run id, track id or playlist id reaches the file', () => {
    const text = toTraceLines(buildJobs(rows), KEY).join('\n');
    expect(text).not.toMatch(/SECRET|PRIVATE|111222333|444555666|777888999|req-/);
  });

  test('one user hashes the same within a trace and differently under another key', () => {
    const a = toTraceLines(buildJobs(rows), KEY).map((l) => JSON.parse(l));
    const b = toTraceLines(buildJobs(rows), 'z'.repeat(32)).map((l) => JSON.parse(l));
    expect(a[0].user).toBe(a[2].user);
    expect(a[0].user).not.toBe(a[1].user);
    expect(a[0].user).not.toBe(b[0].user);
    expect(new Set(a.map((l) => l.job)).size).toBe(3);
  });

  test('refuses a missing or short key', () => {
    expect(() => toTraceLines([], '')).toThrow();
    expect(() => toTraceLines([], 'short')).toThrow();
    expect(toTraceLines([], KEY)).toEqual([]);
  });

  test('summarizeJobs counts jobs, users and kinds', () => {
    expect(summarizeJobs(buildJobs(rows))).toMatchObject({
      jobs: 3, users: 2, byKind: { bulk_unlike: 2, playlist_merge: 1 },
    });
    expect(summarizeJobs([])).toEqual({ jobs: 0, users: 0, byKind: {}, firstStart: null, lastEnd: null });
  });
});
