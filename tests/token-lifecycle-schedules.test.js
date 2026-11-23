import { jest } from '@jest/globals';
import { Response } from 'node-fetch';

/**
 * Randomised schedules over the token lifecycle, with a fixed seed per
 * schedule so a failure names the one that produced it.
 *
 * The deterministic suites (routes/token-refresh.test.js and its siblings,
 * token-save-cas.test.js) each pin one interleaving somebody thought of. This
 * explores the ones nobody did. Every database statement and every SoundCloud
 * call parks at a gate, and a seeded scheduler decides what happens next:
 * release one (it succeeds, fails, lands and then reports failure, or lands
 * and has its acknowledgement parked for later), start a request, a login, a
 * disconnect or a job presenting an older captured pair, begin or end a
 * database outage, or move the clock across the expiry skew and the memo
 * TTL. An API call is now and then answered 401 for no reason, so refreshes
 * also start while the access token is good.
 *
 * SoundCloud is modelled the way the client is written against it: every
 * exchange rotates the refresh token, and a spent one is refused with
 * invalid_grant exactly like a revoked one. Nobody revokes anything here, and
 * a new login leaves the older grant valid, so in every schedule:
 *
 *   1. the client must never conclude "revoked" and tear the user down;
 *   2. once the database is healthy again, everything that was started
 *      settles (nothing waits for ever);
 *   3. after that, a request starting from the stored row works.
 *
 * Each database state runs twice: as the server is, and with the lane taken
 * out (`lane: false`: a resume, a login and a disconnect run beside whatever
 * else is running, and only exchanges share a promise, as before the lane).
 * The second is the measure of what is left if the lane is ever bypassed.
 *
 * Not modelled: a second worker process, a statement that lands long after
 * its caller gave up on it, and a SoundCloud that invalidates the older grant
 * when the user logs in again (unknown; see CLAUDE.md, Account lifecycle, for
 * what stays open in that case).
 *
 * TOKEN_SCHEDULE_SEEDS=20000 runs more schedules than the default;
 * TOKEN_SCHEDULE_STATS=1 prints how many resumes, saves and exchanges ran.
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

// ── the world: one user's `tokens` row, a clock, parked operations ──────────
let row;                 // { encrypted, refresh, expiresAt } | null
let now;                 // model clock (ms)
let parked;              // operations waiting for the scheduler
let healthy;             // true: nothing parks, everything succeeds
let trace;               // human-readable schedule, for a failure message

const p2025 = () => Object.assign(new Error('Record to update not found.'), { code: 'P2025' });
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

function release(entry, decision) {
  trace.push(`${decision} ${entry.kind}`);
  if (decision === 'fail') return entry.reject(poolTimeout());
  if (decision === 'land-late-ack') {
    // The statement takes effect now; its caller hears about it later.
    let result;
    let failure = null;
    try { result = entry.exec(); } catch (error) { failure = error; }
    parked.push({
      kind: `ack.${entry.kind}`,
      write: false,
      resolve: entry.resolve,
      reject: entry.reject,
      exec: () => { if (failure) throw failure; return result; },
    });
    return undefined;
  }
  if (decision === 'landed-but-failed') {
    try { entry.exec(); } catch { /* a missing row is still a failure to the caller */ }
    return entry.reject(connectionReset());
  }
  try { return entry.resolve(entry.exec()); } catch (error) { return entry.reject(error); }
}

const write = (data) => { row = { encrypted: data.encrypted, refresh: data.refresh, expiresAt: data.expiresAt }; };

const token = {
  findUnique: () => op('token.findUnique', () => (row ? { ...row } : null)),
  update: (args) => op('token.update', () => {
    if (!row) throw p2025();
    write(args.data);
    return {};
  }, { write: true }),
  updateMany: (args) => op('token.updateMany', () => {
    if (!row) return { count: 0 };
    if (args.where.refresh !== undefined && args.where.refresh !== row.refresh) return { count: 0 };
    write(args.data);
    return { count: 1 };
  }, { write: true }),
  upsert: (args) => op('token.upsert', () => { write(args.create); return {}; }, { write: true }),
  deleteMany: () => op('token.deleteMany', () => { const count = row ? 1 : 0; row = null; return { count }; }, { write: true }),
};

jest.unstable_mockModule('../server/lib/prisma.js', () => ({
  default: { token, user: { update: () => op('user.update', () => ({}), { write: true }) } },
}));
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
const { disconnectUser, storeLoginTokens } = await import('../server/lib/account-lifecycle.js');
const { soundcloudClient, clearRecentRotations, forgetRecentRotation } =
  await import('../server/lib/soundcloud-client.js');

const KEY = process.env.ENCRYPTION_KEY;
const USER = 'user-1';
const ACCESS_TTL_S = 120;          // short, so the clock crosses expiries often
const originalFetch = global.fetch;

// ── SoundCloud: grants ("lineages"), each with one live refresh token ───────
let lineages;            // [{ id, n, live }]
let accessExpiry;        // access token → { at }

function issue(lineage) {
  lineage.n += 1;
  lineage.live = `g${lineage.id}-refresh-${lineage.n}`;
  const access = `g${lineage.id}-access-${lineage.n}`;
  accessExpiry.set(access, { at: now + ACCESS_TTL_S * 1000 });
  return { access_token: access, refresh_token: lineage.live, expires_in: ACCESS_TTL_S };
}

function newGrant() {
  const lineage = { id: lineages.length + 1, n: 0, live: null };
  lineages.push(lineage);
  return issue(lineage);
}

function soundCloudFetch(url, options = {}) {
  const target = String(url);
  if (target.includes('/oauth/token')) {
    const presented = new URLSearchParams(String(options.body)).get('refresh_token');
    return op('sc.exchange', () => {
      const lineage = lineages.find((l) => l.live === presented);
      if (!lineage) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      return new Response(JSON.stringify(issue(lineage)), { status: 200 });
    });
  }
  const access = String(options.headers?.Authorization || '').replace('OAuth ', '');
  return op('sc.api', () => {
    const known = accessExpiry.get(access);
    if (!known || known.at <= now) return new Response('', { status: 401 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
}

// ── actors ──────────────────────────────────────────────────────────────────
const callAs = (pair) => runWithTokenContext(
  { userId: USER }, () => soundcloudClient.scRequest('/me', pair.access, pair.refresh),
);

/** What authenticateUser hands a route: the stored pair, decrypted. */
function capture() {
  if (!row) return null;
  return { access: decrypt(row.encrypted, KEY), refresh: decrypt(row.refresh, KEY) };
}

/**
 * What the OAuth callback does: SoundCloud issues the new grant's pair, then
 * `storeLoginTokens` stores it and forgets (a lane operation). With the lane
 * taken out, the same two steps run at once, beside whatever else is running.
 */
async function login(config) {
  const pair = newGrant();
  const stored = {
    encrypted: encrypt(pair.access_token, KEY),
    refresh: encrypt(pair.refresh_token, KEY),
    expiresAt: new Date(now + pair.expires_in * 1000),
  };
  if (config.lane !== false) return storeLoginTokens(USER, stored);
  await token.upsert({ create: stored });
  forgetRecentRotation(USER);
  return undefined;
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

const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r)); };

async function runSchedule(seed, config) {
  const random = prng(seed);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const chance = (p) => random() < p;

  row = null;
  now = 1_700_000_000_000;
  parked = [];
  healthy = true;
  trace = [];
  lineages = [];
  accessExpiry = new Map();
  clearAuthCache();
  clearRecentRotations();

  const revoked = jest.spyOn(soundcloudClient, '_disconnectRevoked');
  const resumes = jest.spyOn(soundcloudClient, '_resumeUnsavedRotation');
  const saves = jest.spyOn(soundcloudClient, '_persistRefreshedTokens');
  const laneSpies = config.lane === false ? takeOutTheLane() : [];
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
      // A disconnect whose delete fails still forgets the held pair, and the
      // next request is then torn down. That is what the user asked for, so
      // the delete is not failed here: it would only add expected teardowns.
      if ((entry.kind.startsWith('token.') && entry.kind !== 'token.deleteMany') || entry.kind === 'user.update') {
        if (outage) decision = 'fail';
        else if (chance(config.failRate)) decision = entry.write && chance(0.3) ? 'landed-but-failed' : 'fail';
      }
      if (decision === 'ok' && entry.kind.startsWith('token.') && chance(0.25)) decision = 'land-late-ack';
      if (entry.kind === 'sc.api' && chance(0.15)) {
        const answer = entry.exec;
        entry.exec = () => { answer(); return new Response('', { status: 401 }); };
      }
      release(entry, decision);
    } else if (budget > 0 && roll < 0.85) {
      budget -= 1;
      const kind = pick(['request', 'request', 'request', 'older', 'older', 'login', 'disconnect']);
      if (kind === 'request') {
        const pair = capture();
        if (pair) { captures.push(pair); start('request', callAs(pair)); }
      } else if (kind === 'older') {
        start('older-pair request', callAs(pick(captures)));
      } else if (kind === 'login') {
        start('login', login(config));
      } else {
        start('disconnect', disconnectUser(USER, { reason: 'user' }));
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
  }

  // The outage ends: everything still parked goes through, and work drains.
  healthy = true;
  let stuck = 0;
  for (let rounds = 0; parked.length > 0 || running.size > 0; rounds += 1) {
    for (const entry of parked.splice(0)) release(entry, 'ok');
    await settle();
    // With nothing parked and the database healthy, everything settles in a
    // few turns. Something still running after this many is waiting for a
    // thing that will never happen.
    if (rounds > 2000) { stuck = running.size; break; }
  }
  const revokedDuringRun = revoked.mock.calls.length;

  // Long after: every access token and every memo has expired.
  let probe = 'no row';
  if (stuck > 0) {
    probe = `${stuck} operation(s) never settled`;
    clearRecentRotations();          // free the lane for the next schedule
  } else if (row) {
    now += 10 * ACCESS_TTL_S * 1000;
    clearAuthCache();
    probe = await callAs(capture()).then(() => 'ok', (error) => `failed: ${error.message}`);
  }
  const outcome = {
    seed,
    resumes: resumes.mock.calls.length,
    saves: saves.mock.calls.length,
    exchanges: lineages.reduce((sum, l) => sum + l.n - 1, 0),
    revokedDuringRun,
    revokedAtProbe: revoked.mock.calls.length - revokedDuringRun,
    probe,
    rowAfterProbe: row ? 'present' : 'gone',
    trace: trace.join(' | '),
  };
  revoked.mockRestore();
  resumes.mockRestore();
  saves.mockRestore();
  for (const spy of laneSpies) spy.mockRestore();
  return outcome;
}

const SEEDS = Number(process.env.TOKEN_SCHEDULE_SEEDS) || 200;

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

const bad = (o) => o.revokedDuringRun > 0 || o.revokedAtProbe > 0 || (o.probe !== 'ok' && o.probe !== 'no row');
const describeFailures = (failures) => failures.slice(0, 3)
  .map((o) => `seed ${o.seed}: revoked ${o.revokedDuringRun}+${o.revokedAtProbe}, probe ${o.probe}\n    ${o.trace}`)
  .join('\n');

const DATABASES = [
  ['a healthy database', { failRate: 0, outages: false }],
  ['one statement in four failing', { failRate: 0.25, outages: false }],
  ['outages that begin and end', { failRate: 0.15, outages: true }],
  ['a rotated pair already held in memory', { failRate: 0.3, outages: false, startHeld: true }],
  ['a held pair and further outages', { failRate: 0.15, outages: true, startHeld: true }],
];

describe.each([
  ['as the client is', true],
  ['with the lane taken out', false],
])('random schedules, %s', (_laneName, lane) => {
  test.each(DATABASES)(`%s: ${SEEDS} schedules, nobody is torn down, everything settles and the stored row still works`, async (name, db) => {
    const failures = [];
    const totals = { resumes: 0, saves: 0, exchanges: 0 };
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const outcome = await runSchedule(seed, { ...db, lane });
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
