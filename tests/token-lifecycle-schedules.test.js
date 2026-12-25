import { jest } from '@jest/globals';
import { Response } from 'node-fetch';
import { createFakeTokenDb } from './helpers/fake-token-db.js';

/**
 * Randomised schedules over the token lifecycle, with a fixed seed per
 * schedule so a failure names the one that produced it.
 *
 * The deterministic suites (routes/token-refresh.test.js and its siblings,
 * token-save-cas.test.js, routes/login-teardown-races.test.js) each pin one
 * interleaving somebody thought of. This explores the ones nobody did. Every
 * database statement, every transaction and every SoundCloud call parks at a
 * gate, and a seeded scheduler decides what happens next: release one (it
 * succeeds, fails, lands and then reports failure, or lands and has its
 * acknowledgement parked for later), start a request, a login, a disconnect
 * or a job presenting an older captured pair, revoke the grant at SoundCloud,
 * begin or end a database outage, or move the clock across the expiry skew
 * and the memo TTL. An API call is now and then answered 401 for no reason,
 * so refreshes also start while the access token is good.
 *
 * SoundCloud is modelled the way the client is written against it: every
 * exchange rotates the refresh token, and a spent one is refused with
 * invalid_grant exactly like a revoked one. A grant can be revoked at any
 * time, and in half the schedules a new login also ends every older grant
 * (whether SoundCloud does that is not known). The database is
 * helpers/fake-token-db.js: the user's `disconnectedAt` and their token row,
 * with transactions that take effect whole or not at all and are run again
 * after a lost connection, including one lost after the commit landed.
 *
 * In every schedule:
 *
 *   1. no revocation is judged on a row whose grant is alive, unless the
 *      person had asked to disconnect it;
 *   2. "token row present" and "stamped disconnected" are never both true,
 *      after any step, and at the end exactly one of them is;
 *   3. once the database is healthy again, everything that was started
 *      settles (nothing waits for ever);
 *   4. after that, if the stored row's grant is alive, a request starting
 *      from the row works.
 *
 * Each database state runs two ways:
 *   - `on`: as the server is. Refreshes queue per user; a login, a
 *     disconnect and a revocation teardown run whenever they arrive;
 *   - `off`: a resume also runs beside whatever else is running, with only
 *     exchanges sharing a promise, as before the lane existed. It measures
 *     what is left if the lane is ever bypassed.
 *
 * Not modelled: a second worker process, a process restart, and a statement
 * that lands long after its caller gave up on it.
 *
 * TOKEN_SCHEDULE_SEEDS=2000 runs more schedules than the default;
 * TOKEN_SCHEDULE_STATS=1 prints what ran.
 */

const ORIGINAL_ENCRYPTION_KEY = process.env.ENCRYPTION_KEY;
process.env.ENCRYPTION_KEY = 'x'.repeat(32);

// ── seeded PRNG (mulberry32) ────────────────────────────────────────────────
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── the world: one user's rows, a clock, parked operations ──────────────────
let now;                 // model clock (ms)
let parked;              // operations waiting for the scheduler
let healthy;             // true: nothing parks, everything succeeds
let trace;               // human-readable schedule, for a failure message
let wrongful;            // revocation teardowns that deleted a live grant's row

const poolTimeout = () => Object.assign(
  new Error('Timed out fetching a new connection from the connection pool'), { code: 'P2024' },
);
const connectionReset = () => Object.assign(new Error('Server has closed the connection'), { code: 'P1017' });

/** Park an operation; `exec` runs against the world at the moment of release. */
function op(kind, exec, { write = false } = {}) {
  if (healthy) {
    try { return Promise.resolve(exec()); } catch (error) { return Promise.reject(error); }
  }
  return new Promise((resolve, reject) => { parked.push({ kind, exec, write, resolve, reject }); });
}

/** `exec` may be synchronous or (a callback transaction) return a promise. */
const attempt = (exec) => { try { return Promise.resolve(exec()); } catch (error) { return Promise.reject(error); } };

function release(entry, decision) {
  trace.push(`${decision} ${entry.kind}`);
  if (decision === 'fail') return entry.reject(poolTimeout());
  if (decision === 'land-late-ack') {
    // The statement takes effect now; its caller hears about it later.
    const landed = attempt(entry.exec);
    landed.catch(() => {});
    parked.push({ kind: `ack.${entry.kind}`, write: false, resolve: entry.resolve, reject: entry.reject, exec: () => landed });
    return undefined;
  }
  if (decision === 'landed-but-failed') {
    // A missing row is still a failure to the caller.
    return attempt(entry.exec).catch(() => {}).then(() => entry.reject(connectionReset()));
  }
  return entry.resolve(attempt(entry.exec));
}

const db = createFakeTokenDb({ run: (kind, exec, info) => op(kind, exec, info) });
const { state } = db;

jest.unstable_mockModule('../server/lib/prisma.js', () => ({ default: db.prisma }));
jest.unstable_mockModule('../server/lib/snapshot-cache.js', () => ({
  dropSnapshots: jest.fn().mockResolvedValue(undefined),
  readSnapshot: jest.fn(),
  writeSnapshot: jest.fn(),
  invalidateSnapshot: jest.fn().mockResolvedValue({ count: 0 }),
  SNAPSHOT_RESOURCES: ['likes', 'playlists', 'followings', 'followers', 'reposts'],
}));
jest.unstable_mockModule('../server/lib/pacing.js', () => ({
  SC_WRITE_PACING_MS: 0,
  SC_PLAYLIST_PACING_MS: 0,
  SC_BULK_PACING_MS: 0,
  SC_READ_CONCURRENCY: 5,
  sleep: async () => {},
  mapWithConcurrency: async (items, _l, fn) => Promise.all(items.map(fn)),
}));

const { encrypt, decrypt } = await import('../server/lib/crypto.js');
const { runWithTokenContext } = await import('../server/lib/token-context.js');
const { clearAuthCache } = await import('../server/lib/auth-cache.js');
const { disconnectUser, completeLogin } = await import('../server/lib/account-lifecycle.js');
const { soundcloudClient, clearRecentRotations } = await import('../server/lib/soundcloud-client.js');

const KEY = process.env.ENCRYPTION_KEY;
const USER = 'user-1';
const ACCESS_TTL_S = 120;          // short, so the clock crosses expiries often
const originalFetch = global.fetch;

// ── SoundCloud: grants ("lineages"), each with one live refresh token ───────
let lineages;            // [{ id, n, live, dead }]
let accessExpiry;        // access token → { at, lineage }

function issue(lineage) {
  lineage.n += 1;
  lineage.live = `g${lineage.id}-refresh-${lineage.n}`;
  const access = `g${lineage.id}-access-${lineage.n}`;
  accessExpiry.set(access, { at: now + ACCESS_TTL_S * 1000, lineage });
  return { access_token: access, refresh_token: lineage.live, expires_in: ACCESS_TTL_S };
}

/** A new login. `endOlder`: SoundCloud drops every grant the user had before. */
function newGrant(endOlder) {
  if (endOlder) for (const older of lineages) older.dead = true;
  const lineage = { id: lineages.length + 1, n: 0, live: null, dead: false };
  lineages.push(lineage);
  return issue(lineage);
}

/** The grant a stored refresh token belongs to, spent or live. */
const lineageOf = (storedRow) => {
  const id = Number(/^g(\d+)-refresh-/.exec(decrypt(storedRow.refresh, KEY))[1]);
  return lineages.find((l) => l.id === id);
};

function soundCloudFetch(url, options = {}) {
  const target = String(url);
  if (target.includes('/oauth/token')) {
    const presented = new URLSearchParams(String(options.body)).get('refresh_token');
    return op('sc.exchange', () => {
      const lineage = lineages.find((l) => !l.dead && l.live === presented);
      if (!lineage) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      return new Response(JSON.stringify(issue(lineage)), { status: 200 });
    });
  }
  const access = String(options.headers?.Authorization || '').replace('OAuth ', '');
  return op('sc.api', () => {
    const known = accessExpiry.get(access);
    if (!known || known.at <= now || known.lineage.dead) return new Response('', { status: 401 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
}

// ── actors ──────────────────────────────────────────────────────────────────
const callAs = (pair) => runWithTokenContext(
  { userId: USER }, () => soundcloudClient.scRequest('/me', pair.access, pair.refresh),
);

/** What authenticateUser hands a route: the stored pair, decrypted. */
function capture() {
  const { row } = state;
  if (!row) return null;
  return { access: decrypt(row.encrypted, KEY), refresh: decrypt(row.refresh, KEY) };
}

/**
 * What the OAuth callback does: SoundCloud issues the new grant's pair, then
 * `completeLogin` upserts the user and replaces the token row in one
 * transaction.
 */
function login(config) {
  const pair = newGrant(config.loginEndsOlderGrants);
  return completeLogin({ id: 1, username: 'u' }, {
    encrypted: encrypt(pair.access_token, KEY),
    refresh: encrypt(pair.refresh_token, KEY),
    expiresAt: new Date(now + pair.expires_in * 1000),
  });
}

/**
 * What POST /api/auth/disconnect does: `authenticateUser` reads the user with
 * their token row, and the disconnect is for that row.
 */
async function disconnect() {
  const user = await db.prisma.user.findUnique({ where: { id: USER }, include: { tokens: true } });
  const row = user?.tokens[0];
  if (!row) return undefined;                  // 401: not signed in
  // The person asked to leave: a later teardown of this grant is theirs too.
  lineageOf(row).leaving = true;
  return disconnectUser(USER, { reason: 'user', onlyIfTokenRowId: row.id });
}

/**
 * The shape before the lane: a resume runs beside whatever else is running,
 * and only exchanges for the user share one promise.
 */
function takeOutTheLane() {
  const exchange = soundcloudClient._refreshAndPersistNow.bind(soundcloudClient);
  const running = new Map();
  return [
    jest.spyOn(soundcloudClient, '_refreshAndPersistNow').mockImplementation((refreshToken, userId) => {
      if (running.has(userId)) return running.get(userId);
      const pending = exchange(refreshToken, userId).finally(() => running.delete(userId));
      running.set(userId, pending);
      return pending;
    }),
    jest.spyOn(soundcloudClient, 'refreshTokensAndPersist')
      .mockImplementation((refreshToken) => soundcloudClient._refreshOnce(refreshToken, USER)),
  ];
}

// One turn of the event loop: every promise a step left pending has run by
// then. (It was four; 1,000 schedules give the same outcomes and traces.)
const settle = () => new Promise((r) => setImmediate(r));

async function runSchedule(seed, config) {
  const random = prng(seed);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const chance = (p) => random() < p;

  state.row = null;
  state.user = null;
  now = 1_700_000_000_000;
  parked = [];
  healthy = true;
  trace = [];
  wrongful = [];
  lineages = [];
  accessExpiry = new Map();
  clearAuthCache();
  clearRecentRotations();
  // Unknown about SoundCloud, so half the schedules each way.
  config = { ...config, loginEndsOlderGrants: random() < 0.5 };

  // A revocation is judged on a stored row. Was that row's grant alive, and
  // had nobody asked to leave it?
  const judge = soundcloudClient._disconnectRevoked.bind(soundcloudClient);
  const revoked = jest.spyOn(soundcloudClient, '_disconnectRevoked').mockImplementation((userId, stored) => {
    const lineage = lineages.find((l) => l.id === Number(/^g(\d+)-refresh-/.exec(stored.refresh)[1]));
    if (!lineage.dead && !lineage.leaving) wrongful.push(trace.length);
    return judge(userId, stored);
  });
  const resumes = jest.spyOn(soundcloudClient, '_resumeUnsavedRotation');
  const saves = jest.spyOn(soundcloudClient, '_persistRefreshedTokens');
  const laneSpies = config.lane === 'off' ? takeOutTheLane() : [];
  // "Row present and stamped", seen after any step. Retention would delete a
  // live account six days later.
  let stampedLive = null;
  const checkStamp = () => {
    if (state.uncommitted) return;      // half a transaction, visible to nobody else
    if (stampedLive === null && state.row && state.user?.disconnectedAt) stampedLive = trace.length;
  };
  let outage = false;        // while true, every database statement fails
  await login(config);                         // the account exists and is signed in
  const captures = [capture()];

  if (config.startHeld) {
    // The state everything here is about: the access token expires, the
    // exchange succeeds, and every attempt to save the new pair fails, so the
    // row still holds the spent token and the live pair exists only in memory.
    now += (ACCESS_TTL_S + 1) * 1000;
    healthy = false;
    const stranded = callAs(captures[0]).catch(() => {});
    for (let i = 0; i < 40; i += 1) {
      for (const entry of parked.splice(0)) release(entry, entry.kind.startsWith('token.') ? 'fail' : 'ok');
      await settle();
      if (parked.length === 0) break;
    }
    await stranded;
    trace.push('— pair held —');
  }
  healthy = false;
  const running = new Set();
  const start = (name, promise) => {
    trace.push(`start ${name}`);
    const tracked = promise.catch(() => {}).finally(() => running.delete(tracked));
    running.add(tracked);
  };

  let budget = 8 + Math.floor(random() * 14);
  for (let step = 0; step < 800 && (budget > 0 || parked.length > 0); step += 1) {
    const roll = random();
    if (parked.length > 0 && (roll < 0.6 || budget === 0)) {
      const entry = parked.splice(Math.floor(random() * parked.length), 1)[0];
      let decision = 'ok';
      const database = /^(tx:)?(token|user)\.|^tx:commit$/.test(entry.kind);
      if (database) {
        if (outage) decision = 'fail';
        else if (chance(config.failRate)) decision = entry.write && chance(0.3) ? 'landed-but-failed' : 'fail';
      }
      if (decision === 'ok' && database && chance(0.25)) decision = 'land-late-ack';
      if (entry.kind === 'sc.api' && chance(0.15)) {
        const answer = entry.exec;
        entry.exec = () => { answer(); return new Response('', { status: 401 }); };
      }
      release(entry, decision);
    } else if (budget > 0 && roll < 0.85) {
      budget -= 1;
      const kind = pick(['request', 'request', 'request', 'request', 'older', 'older', 'older', 'login', 'login', 'disconnect', 'revoke']);
      if (kind === 'request') {
        const pair = capture();
        if (pair) { captures.push(pair); start('request', callAs(pair)); }
      } else if (kind === 'older') {
        start('older-pair request', callAs(pick(captures)));
      } else if (kind === 'login') {
        start('login', login(config));
      } else if (kind === 'revoke') {
        // The user removes the app in their SoundCloud settings.
        for (const lineage of lineages) lineage.dead = true;
        trace.push('revoked at SoundCloud');
      } else {
        start('disconnect', disconnect());
      }
    } else if (config.outages && chance(0.35)) {
      outage = !outage;
      trace.push(outage ? 'outage begins' : 'outage ends');
    } else {
      const ms = pick([1_000, 20_000, 45_000, 61_000, 130_000]);
      now += ms;
      trace.push(`clock +${ms / 1000}s`);
    }
    await settle();
    checkStamp();
  }

  // The outage ends: everything still parked goes through, and work drains.
  healthy = true;
  let stuck = 0;
  for (let rounds = 0; parked.length > 0 || running.size > 0; rounds += 1) {
    for (const entry of parked.splice(0)) release(entry, 'ok');
    await settle();
    checkStamp();
    // With nothing parked and the database healthy, everything settles in a
    // few turns. Something still running after this many is waiting for a
    // thing that will never happen.
    if (rounds > 2000) { stuck = running.size; break; }
  }
  const teardowns = revoked.mock.calls.length;
  const halves = () => `${state.row ? 'row' : 'no row'}, ${state.user?.disconnectedAt ? 'stamped' : 'not stamped'}`;
  const settledAs = halves();

  // Long after: every access token and every memo has expired.
  let probe = 'no row';
  if (stuck > 0) {
    probe = `${stuck} operation(s) never settled`;
    clearRecentRotations();          // free the lane for the next schedule
  } else if (state.row) {
    // Dead at SoundCloud, or the person asked to disconnect it and that
    // failed half way: either way it is not expected to keep working.
    const alive = !lineageOf(state.row).dead && !lineageOf(state.row).leaving;
    now += 10 * ACCESS_TTL_S * 1000;
    clearAuthCache();
    const answer = await callAs(capture()).then(() => 'ok', (error) => `failed: ${error.message}`);
    probe = alive ? answer : 'dead grant';
  }
  checkStamp();
  const outcome = {
    seed,
    resumes: resumes.mock.calls.length,
    saves: saves.mock.calls.length,
    exchanges: lineages.reduce((sum, l) => sum + l.n - 1, 0),
    logins: lineages.length,
    teardowns,
    wrongful: wrongful.length,
    stampedLive,
    settledAs,
    endedAs: halves(),
    probe,
    trace: trace.join(' | '),
  };
  revoked.mockRestore();
  resumes.mockRestore();
  saves.mockRestore();
  for (const spy of laneSpies) spy.mockRestore();
  return outcome;
}

const SEEDS = Number(process.env.TOKEN_SCHEDULE_SEEDS) || 100;

let clockSpy;
beforeEach(() => {
  clockSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
  global.fetch = jest.fn(soundCloudFetch);
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => {
  if (ORIGINAL_ENCRYPTION_KEY === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = ORIGINAL_ENCRYPTION_KEY;
  global.fetch = originalFetch;
});

const CONSISTENT = new Set(['row, not stamped', 'no row, stamped']);
const bad = (o) => o.wrongful > 0
  || o.stampedLive !== null
  || !CONSISTENT.has(o.settledAs) || !CONSISTENT.has(o.endedAs)
  || !['ok', 'no row', 'dead grant'].includes(o.probe);
const describeFailures = (failures) => failures.slice(0, 3)
  .map((o) => `seed ${o.seed}: wrongful teardowns ${o.wrongful}, row under a stamp at step ${o.stampedLive}, `
    + `settled as "${o.settledAs}", ended as "${o.endedAs}", probe ${o.probe}\n    ${o.trace}`)
  .join('\n');

const DATABASES = [
  ['a healthy database', { failRate: 0, outages: false }],
  ['one statement in four failing', { failRate: 0.25, outages: false }],
  ['outages that begin and end', { failRate: 0.15, outages: true }],
  ['a rotated pair already held in memory', { failRate: 0.3, outages: false, startHeld: true }],
  ['a held pair and further outages', { failRate: 0.15, outages: true, startHeld: true }],
];

describe.each([
  ['as the server is', 'on'],
  ['with resumes beside everything else, as before the lane', 'off'],
])('random schedules, %s', (_laneName, lane) => {
  test.each(DATABASES)(`%s: ${SEEDS} schedules, no live grant torn down, no row under a stamp, everything settles and a live row works`, async (name, database) => {
    const failures = [];
    const totals = { resumes: 0, saves: 0, exchanges: 0, logins: 0, teardowns: 0 };
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const outcome = await runSchedule(seed, { ...database, lane });
      for (const key of Object.keys(totals)) totals[key] += outcome[key];
      if (bad(outcome)) failures.push(outcome);
    }
    if (process.env.TOKEN_SCHEDULE_STATS) {
      process.stderr.write(`\n[schedules] lane=${lane} ${name}: ${JSON.stringify(totals)} failures=${failures.length}\n`);
    }
    expect(`${failures.length} of ${SEEDS} schedules failed\n${describeFailures(failures)}`)
      .toBe(`0 of ${SEEDS} schedules failed\n`);
  }, 600_000);
});
