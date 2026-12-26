/**
 * docs/plans/growth/baseline.sql against a real Postgres, through psql, so the
 * file Cole runs is the file that is tested. The rows seeded below are chosen
 * so that every figure asserted can be counted by hand.
 *
 * Skipped unless TT_TEST_DATABASE_URL points at a THROWAWAY database whose
 * schema is in sync, and needs `psql` on PATH. It deletes every row in users
 * (and so everything keyed to a user), feedback and metrics. The other
 * integration suites clear the same tables: run Jest with --runInBand.
 */
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const url = process.env.TT_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sqlFile = join(root, 'docs/plans/growth/baseline.sql');

/** A Monday, so the last complete week is 2026-12-14 to 12-20. */
const AS_OF = '2026-12-21T00:00:00Z';

/** psql understands the connection URL, but not Prisma's `?schema=`. */
const psqlUrl = () => {
  const u = new URL(url);
  u.search = '';
  return u.toString();
};

function runFile() {
  const out = execFileSync('psql', [
    psqlUrl(), '-X', '-q', '--csv', '-v', 'ON_ERROR_STOP=1',
    '-v', 'admin_ids=1, 999', '-v', `as_of=${AS_OF}`, '-f', sqlFile,
  ], { encoding: 'utf8' });
  const sections = {};
  for (const part of out.split(/^## /m).slice(1)) {
    const [name, header, ...lines] = part.trim().split('\n');
    const keys = header.split(',');
    sections[name] = lines.map((line) => {
      const cells = line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((c) => c.replace(/^"|"$/g, ''));
      return Object.fromEntries(keys.map((k, i) => [k, cells[i]]));
    });
  }
  return sections;
}

maybe('growth baseline queries against a seeded database', () => {
  let prisma;
  let result;
  const at = (day, hour = 10) => new Date(`${day}T${String(hour).padStart(2, '0')}:00:00Z`);

  const clear = async () => {
    await prisma.user.deleteMany();
    await prisma.feedback.deleteMany();
    await prisma.metric.deleteMany();
  };

  beforeAll(async () => {
    const { PrismaClient } = await import('@prisma/client');
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await clear();

    const user = (id, soundcloudId, created) => ({ id, soundcloudId, username: id, createdAt: created });
    await prisma.user.createMany({
      data: [
        user('admin', 1, at('2026-11-02', 9)),
        user('A', 101, at('2026-11-02')),
        user('B', 102, at('2026-11-03')),
        user('C', 103, at('2026-11-03', 11)),
        user('D', 104, at('2026-11-04')),
        user('E', 105, at('2026-11-05')),
        user('F', 106, at('2026-11-06')),
        user('H', 108, at('2026-12-10')), // window closed by one day
        user('G', 107, at('2026-12-16')), // window still open
      ],
    });

    let n = 0;
    const op = (userId, action, created, extra = {}) => ({
      id: `op-${String(++n).padStart(3, '0')}`, userId, action, status: 'success', createdAt: created, ...extra,
    });
    const chunk = (index, extra = {}) => ({ run: { id: 'run-a', req: `r${index}`, index, chunks: 3 }, ...extra });
    await prisma.operationLog.createMany({
      data: [
        op('admin', 'merge', at('2026-11-02', 10), { status: 'error' }),
        op('admin', 'merge', at('2026-11-02', 11)),
        // A: first tool combine, then three chunks of one unlike job next day.
        op('A', 'merge', at('2026-11-02', 11)),
        op('A', 'bulk-unlike', at('2026-11-03', 11), { metadata: chunk(0) }),
        op('A', 'bulk-unlike', at('2026-11-03', 12), { metadata: chunk(1, { sc: { retries: { r429: 1 } } }) }),
        op('A', 'bulk-unlike', at('2026-11-03', 13), { metadata: chunk(2) }),
        op('A', 'library-audit', at('2026-11-04')),
        // B: the same tool twice, the second on another day outside 7 days.
        op('B', 'from-likes', at('2026-11-03', 12)),
        op('B', 'from-likes', at('2026-11-13')),
        // C: nothing that counts as a write.
        op('C', 'view:combine', at('2026-11-03', 12)),
        op('C', 'read:likes', at('2026-11-03', 12)),
        op('C', 'auth-login', at('2026-11-03', 12)),
        op('C', 'merge', at('2026-11-03', 13), { status: 'error', errorCode: 'RATE_LIMITED' }),
        // D: first write on day 8, then a Health Check report.
        op('D', 'merge', at('2026-11-12')),
        op('D', 'library-audit', at('2026-11-13')),
        // E: two actions of one tool, and a read-only action.
        op('E', 'clone', at('2026-11-05', 11), { status: 'partial' }),
        op('E', 'clone-user-likes', at('2026-11-06', 11)),
        op('E', 'growth-discover', at('2026-11-06', 12)),
        // G: a write in the last complete week.
        op('G', 'merge', at('2026-12-16', 11), { status: 'split' }),
      ],
    });

    const report = (userId, extra) => ({
      userId, soundcloudId: 0, type: 'bug', message: 'x', messageHash: 'x', createdAt: at('2026-11-04'), ...extra,
    });
    await prisma.feedback.createMany({
      data: [report('C'), report('C', { status: 'spam' }), report('admin'), report('A', { type: 'feature' })],
    });
    await prisma.metric.createMany({
      data: [
        { key: 'lifetime_registered_users', value: 12n },
        { key: 'lifetime_registered_users_through', value: BigInt(at('2026-12-11').getTime()) },
      ],
    });

    result = runFile();
  }, 60000);

  afterAll(async () => {
    await clear();
    await prisma.$disconnect();
  });

  const row = (section, match) => result[section].find((r) => Object.entries(match).every(([k, v]) => r[k] === v));

  test('returns every named query', () => {
    expect(Object.keys(result)).toEqual([
      'account-totals', 'new-accounts-daily', 'new-accounts-weekly', 'arrival-windows',
      'activation-by-week', 'activation-baseline-56d', 'first-write-tool-by-week',
      'second-tool-14d', 'return-30d', 'weekly-writers', 'weekly-guardrails',
    ]);
  });

  test('account totals keep the lifetime counter apart from the rows', () => {
    const value = (measure) => row('account-totals', { measure }).value;
    expect(value('users_rows')).toBe('9');
    expect(value('lifetime_registered_users')).toBe('12');
    expect(value('users_rows_counted')).toBe('8'); // G signed up after the cursor
  });

  test('new accounts per day and week leave admins out and keep empty days', () => {
    expect(row('new-accounts-daily', { day: '2026-11-02' }).new_accounts).toBe('1');
    expect(row('new-accounts-daily', { day: '2026-11-03' }).new_accounts).toBe('2');
    expect(row('new-accounts-daily', { day: '2026-11-07' }).new_accounts).toBe('0');
    expect(result['new-accounts-daily']).toHaveLength(26 * 7);
    expect(row('new-accounts-weekly', { week_start: '2026-11-02' }).new_accounts).toBe('6');
    expect(result['new-accounts-weekly']).toHaveLength(26);
  });

  test('arrival windows count whole days up to as_of', () => {
    expect(row('arrival-windows', { window_name: '2026-11' })).toMatchObject({ days: '30', new_accounts: '6', per_day: '0.20' });
    expect(row('arrival-windows', { window_name: 'since 2026-12-09' })).toMatchObject({ days: '12', new_accounts: '2' });
    expect(row('arrival-windows', { window_name: 'last 14 days' })).toMatchObject({ days: '14', new_accounts: '2' });
  });

  test('7-day activation by signup week, closed windows only', () => {
    expect(row('activation-by-week', { week_start: '2026-11-02' }))
      .toMatchObject({ new_accounts: '6', activated: '3', activation_rate: '0.5000' });
    expect(row('activation-by-week', { week_start: '2026-12-07' })).toMatchObject({ new_accounts: '1', activated: '0' });
    expect(row('activation-by-week', { week_start: '2026-12-14' })).toBeUndefined();
    expect(row('activation-by-week', { week_start: 'ALL' })).toMatchObject({ new_accounts: '7', activated: '3' });
  });

  test('the 56-day baseline matches the pre-registration’s own query', async () => {
    const mine = row('activation-baseline-56d', { weeks_back: 'ALL' });
    expect(mine).toMatchObject({ new_accounts: '7', activated: '3', activation_rate: '0.4286' });

    // The document's query, with its clock pinned. The admin signed up inside
    // the window, so it is removed first: the document does not exclude admins.
    const doc = readFileSync(join(root, 'docs/experiments/2026-11-activation-guided-first-run.md'), 'utf8');
    const query = doc.match(/```sql\n-- name: baseline\n([\s\S]*?)```/)[1]
      .replace(/now\(\)/g, `timestamptz '${AS_OF}'`)
      .trim().replace(/;$/, '');
    const [, , rows] = await prisma.$transaction([
      prisma.$executeRawUnsafe('SET TRANSACTION READ ONLY'),
      prisma.$executeRawUnsafe("SET LOCAL TIME ZONE 'UTC'"),
      prisma.$queryRawUnsafe(query),
    ]);
    const theirs = rows.find((r) => r.weeks_back === 'ALL');
    // +1 account and +1 activated: the admin.
    expect([theirs.new_accounts, theirs.activated]).toEqual([8, 4]);
  });

  test('first write tool by signup week', () => {
    const tools = result['first-write-tool-by-week']
      .filter((r) => r.week_start === '2026-11-02')
      .map((r) => [r.tool, r.accounts]);
    expect(tools).toEqual([
      ['none', '3'], ['combine', '1'], ['likes-to-playlist', '1'], ['playlist-cloner', '1'],
    ]);
  });

  test('second distinct write tool within 14 days, overall and by first tool', () => {
    // First writers with a closed window: A, B, D, E. Only A has a second tool;
    // D has a Health Check report. G's window is open.
    expect(row('second-tool-14d', { segment: 'ALL' })).toMatchObject({
      first_writers: '4', second_tool: '1', second_tool_rate: '0.2500', or_health_check: '2', first_writers_last_56d: '5',
    });
    expect(row('second-tool-14d', { segment: 'first: combine or likes-to-playlist' }))
      .toMatchObject({ first_writers: '3', second_tool: '1' });
    expect(row('second-tool-14d', { segment: 'first: another tool' }))
      .toMatchObject({ first_writers: '1', second_tool: '0' });
  });

  test('writes on two or more days within 30', () => {
    expect(row('return-30d', { week_start: '2026-11-02' })).toMatchObject({
      new_accounts: '6', wrote: '4', two_plus_days: '3', four_plus_days: '0', two_plus_of_wrote: '0.7500',
    });
    expect(row('return-30d', { week_start: '2026-12-07' })).toBeUndefined();
  });

  test('weekly accounts with a successful write', () => {
    expect(row('weekly-writers', { week_start: '2026-11-02' }))
      .toMatchObject({ accounts: '3', of_which_signed_up_that_week: '3' });
    expect(row('weekly-writers', { week_start: '2026-11-09' }))
      .toMatchObject({ accounts: '2', of_which_signed_up_that_week: '0' });
    expect(row('weekly-writers', { week_start: '2026-12-14' })).toMatchObject({ accounts: '1' });
    expect(row('weekly-writers', { week_start: '2026-11-16' })).toMatchObject({ accounts: '0' });
  });

  test('guardrails count a chunked job once and leave non-activity out', () => {
    expect(row('weekly-guardrails', { week_start: '2026-11-02' })).toMatchObject({
      operations: '10', errors: '1', runs: '8', runs_rate_limited: '2',
      runs_instrumented: '1', bug_reports: '1', bug_accounts: '1',
    });
  });
});
