import { jest } from '@jest/globals';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { Response } from 'node-fetch';
import { createFakeTokenDb } from '../helpers/fake-token-db.js';

/**
 * A login, a disconnect and a revocation teardown arriving around each other,
 * through the real routes, the real client and the real lane, against a fake
 * of the user row and the token row (helpers/fake-token-db.js).
 *
 * The state that must never be left behind is "token row present, user
 * stamped disconnected": retention deletes a stamped user after six days,
 * tokens or not. The callback used to clear the stamp in its `user.upsert`
 * and then wait for the lane. A refresh it waited for found the old grant
 * revoked, tore down and stamped; the login then stored its pair under that
 * stamp.
 *
 * Now the stamp and the row change together, in one transaction each for a
 * login, a disconnect and a revocation teardown, and a revocation teardown
 * applies only to the row it was judged on.
 */

const ORIGINAL_ENV = { ...process.env };
process.env.ENCRYPTION_KEY = 'x'.repeat(32);
process.env.SESSION_SECRET ||= 's'.repeat(40);
process.env.APP_URL ||= 'https://app.example.com';
process.env.APP_URLS ||= 'https://app.example.com';
process.env.SOUNDCLOUD_CLIENT_ID ||= 'client-id';
process.env.SOUNDCLOUD_CLIENT_SECRET ||= 'client-secret';
process.env.SOUNDCLOUD_REDIRECT_URI ||= 'https://app.example.com/api/auth/callback';

const log = [];               // every statement and transaction, in the order it reached the database
let hook = null;              // async (kind) => void | throws: runs before the statement takes effect
const db = createFakeTokenDb({
  run: async (kind, exec) => {
    log.push(kind);
    if (hook) await hook(kind);
    return exec();
  },
});
const { state } = db;

jest.unstable_mockModule('../../server/lib/prisma.js', () => ({
  default: { ...db.prisma, growthAction: { create: async () => ({}) } },
}));
jest.unstable_mockModule('../../server/lib/analytics.js', () => ({
  logOperation: () => {},
  startOperationTimer: () => () => 0,
  extractClientInfo: () => ({}),
  getAnalyticsWriteHealth: () => ({ status: 'ok' }),
}));
const dropSnapshots = jest.fn(async () => {});
jest.unstable_mockModule('../../server/lib/snapshot-cache.js', () => ({
  dropSnapshots,
  readSnapshot: async () => null,
  writeSnapshot: async () => {},
  invalidateSnapshot: async () => ({ count: 0 }),
  SNAPSHOT_RESOURCES: ['likes', 'playlists', 'followings', 'followers', 'reposts'],
}));

const { default: authRoutes } = await import('../../server/routes/auth.js');
const { authenticateUser } = await import('../../server/middleware/auth.js');
const { encrypt, decrypt } = await import('../../server/lib/crypto.js');
const { signSession } = await import('../../server/lib/session.js');
const { clearAuthCache } = await import('../../server/lib/auth-cache.js');
const { soundcloudClient, clearRecentRotations } = await import('../../server/lib/soundcloud-client.js');
const { runWithTokenContext } = await import('../../server/lib/token-context.js');

const KEY = process.env.ENCRYPTION_KEY;
const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/api/auth', authRoutes);
app.get('/probe', authenticateUser, async (req, res) => {
  try {
    await soundcloudClient.scRequest('/me', req.accessToken, req.refreshToken);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Its own listener on the loopback, so nothing else on the machine answers.
let server;
beforeAll((done) => { server = app.listen(0, '127.0.0.1', done); });
afterAll((done) => {
  server.closeAllConnections();
  server.close(done);
  process.env = ORIGINAL_ENV;
});

const cookie = () => [`session=${encodeURIComponent(signSession(
  JSON.stringify({ userId: 'user-1', soundcloudId: 1, username: 'u', iat: Date.now() }),
  process.env.SESSION_SECRET,
))}`];
const probe = () => request(server).get('/probe').set('Cookie', cookie()).then((r) => r, (error) => ({ status: 0, error }));
const login = () => request(server).get('/api/auth/callback?code=abc')
  .set('Cookie', ['pkce_verifier=v', 'app_url=https://app.example.com']).then((r) => r);
const disconnect = () => request(server).post('/api/auth/disconnect').set('Cookie', cookie()).then((r) => r);
const deleteAccount = () => request(server).delete('/api/auth/account').set('Cookie', cookie())
  .send({ confirm: 'DELETE' }).then((r) => r);
/** A request holding an older captured pair, as a long-running job would. */
const jobWith = (access, refresh) => runWithTokenContext(
  { userId: 'user-1' }, () => soundcloudClient.scRequest('/me', access, refresh),
).then(() => 'served', () => 'refused');

const setRow = (access, refresh) => {
  state.row = { encrypted: encrypt(access, KEY), refresh: encrypt(refresh, KEY), expiresAt: new Date(Date.now() - 60_000) };
};
const stored = () => state.row && decrypt(state.row.refresh, KEY);
const stamped = () => state.user.disconnectedAt !== null;
/** The two halves of the state that must agree. */
const account = () => ({ stored: stored(), stamped: stamped() });

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (condition, ms = 4000) => {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > ms) throw new Error('until: timed out');
    await wait(5);
  }
};

// SoundCloud: refresh tokens that are valid, access tokens that are refused,
// and a gate an exchange can be parked at.
let sc;
beforeEach(() => {
  log.length = 0;
  hook = null;
  dropSnapshots.mockClear();
  delete process.env.TOKEN_LANE_MAX_WAIT_MS;
  clearAuthCache();
  clearRecentRotations();
  state.user = { id: 'user-1', soundcloudId: 1, username: 'u', disconnectedAt: null };
  setRow('stale', 'T0');
  sc = { valid: new Set(['T0']), refused: new Set(['stale']), issued: 0, presented: [], gate: null };
  global.fetch = jest.fn(async (url, options = {}) => {
    const target = String(url);
    if (target.includes('/oauth/token')) {
      const body = new URLSearchParams(String(options.body));
      if (body.get('grant_type') === 'authorization_code') {
        sc.valid.add('L-refresh');
        return new Response(JSON.stringify({ access_token: 'L-access', refresh_token: 'L-refresh', expires_in: 3600 }), { status: 200 });
      }
      const presented = body.get('refresh_token');
      sc.presented.push(presented);
      if (sc.gate) await sc.gate(presented);
      if (!sc.valid.has(presented)) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      sc.valid.delete(presented);
      sc.issued += 1;
      sc.valid.add(`R${sc.issued}`);
      return new Response(JSON.stringify({ access_token: `A${sc.issued}`, refresh_token: `R${sc.issued}`, expires_in: 3600 }), { status: 200 });
    }
    if (target.includes('sign-out')) return new Response('', { status: 200 });
    const access = String(options.headers?.Authorization).replace('OAuth ', '');
    if (sc.refused.has(access)) return new Response('', { status: 401 });
    return new Response(JSON.stringify({ id: 1, username: 'u' }), { status: 200 });
  });
  for (const method of ['error', 'warn', 'log', 'info']) jest.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

/** A refresh of T0 that is in flight, parked at SoundCloud until released. */
async function refreshInFlight() {
  const parked = deferred();
  sc.gate = async (presented) => { if (presented === 'T0') await parked.promise; };
  const request = probe();
  await until(() => sc.presented.length === 1);
  return { release: parked.resolve, request };
}

describe('a login waiting for a refresh that finds the old grant revoked', () => {
  test('the grant was revoked before the login: the login ends signed in and not stamped', async () => {
    sc.valid.delete('T0');
    const refresh = await refreshInFlight();
    const callback = login();
    await until(() => log.includes('user.upsert'));
    await wait(60);
    expect(log).not.toContain('tx.login');            // waiting its turn

    refresh.release();
    const response = await callback;
    await refresh.request;

    expect(response.status).toBe(302);
    expect(response.headers.location).toBe('https://app.example.com/dashboard');
    // The teardown ran first, on the old row, and stamped. The login then
    // stored its pair and cleared the stamp in one transaction.
    expect(log.filter((kind) => kind.startsWith('tx.'))).toEqual(['tx.revoked', 'tx.login']);
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
  });

  test('SoundCloud drops the older grant when the user signs in again, with another tab mid-refresh', async () => {
    const refresh = await refreshInFlight();
    hook = async (kind) => { if (kind === 'user.upsert') sc.valid.delete('T0'); };
    const callback = login();
    await until(() => log.includes('user.upsert'));
    await wait(60);

    refresh.release();
    await Promise.all([refresh.request, callback]);

    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
    expect((await probe()).status).toBe(200);
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
  });

  test('the callback does not clear the stamp before it has its turn', async () => {
    state.user.disconnectedAt = new Date();
    state.row = null;
    hook = async (kind) => { if (kind === 'tx.login') throw Object.assign(new Error('pool'), { code: 'P2024' }); };

    const response = await login();

    // The login failed at the token transaction: still disconnected, still
    // stamped, so the six-day sweep still applies to it.
    expect(response.headers.location).toContain('error=callback_failed');
    expect(account()).toEqual({ stored: null, stamped: true });
  });
});

describe('a disconnect and a login around each other', () => {
  test('disconnect, then login, behind a slow refresh: they run in that order and the login stands', async () => {
    const refresh = await refreshInFlight();
    const leaving = disconnect();
    await wait(60);
    const callback = login();
    await until(() => log.includes('user.upsert'));
    await wait(60);

    refresh.release();
    await Promise.all([refresh.request, leaving, callback]);

    expect(log.filter((kind) => kind.startsWith('tx.'))).toEqual(['tx.disconnect', 'tx.login']);
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
  });

  test('login, then disconnect, behind a slow refresh: they run in that order and the disconnect stands', async () => {
    const refresh = await refreshInFlight();
    const callback = login();
    await until(() => log.includes('user.upsert'));
    const leaving = disconnect();
    await wait(60);

    refresh.release();
    await Promise.all([refresh.request, leaving, callback]);

    expect(log.filter((kind) => kind.startsWith('tx.'))).toEqual(['tx.login', 'tx.disconnect']);
    expect(account()).toEqual({ stored: null, stamped: true });
  });

  test('a disconnect whose transaction is slow, and a login that arrives meanwhile: the login waits for it', async () => {
    const slow = deferred();
    hook = async (kind) => { if (kind === 'tx.disconnect') await slow.promise; };
    const leaving = disconnect();
    await until(() => log.includes('tx.disconnect'));
    const callback = login();
    await until(() => log.includes('user.upsert'));
    await wait(60);
    expect(log).not.toContain('tx.login');

    slow.resolve();
    await Promise.all([leaving, callback]);

    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
  });

  test('a disconnect whose transaction fails changes neither half', async () => {
    hook = async (kind) => { if (kind === 'tx.disconnect') throw Object.assign(new Error('pool'), { code: 'P2024' }); };

    const response = await disconnect();

    expect(response.status).toBe(500);
    expect(account()).toEqual({ stored: 'T0', stamped: false });
  });

  test('ten logins, ten disconnects and twenty requests at once: the two halves agree, then a login works', async () => {
    const all = [];
    for (let i = 0; i < 10; i += 1) all.push(probe(), login(), disconnect(), probe());
    await Promise.all(all);
    expect(stored() !== null).toBe(!stamped());

    await login();
    expect((await probe()).status).toBe(200);
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
  }, 20_000);
});

describe('a revocation teardown applies only to the row it was judged on', () => {
  test('a login that did not wait lands between the judgement and the teardown: nothing is deleted or stamped', async () => {
    process.env.TOKEN_LANE_MAX_WAIT_MS = '0';
    sc.valid.delete('T0');
    const teardown = deferred();
    hook = async (kind) => { if (kind === 'tx.revoked') await teardown.promise; };
    const request = probe();
    await until(() => log.includes('tx.revoked'));       // judged revoked on T0, teardown parked

    const response = await login();
    expect(response.status).toBe(302);
    teardown.resolve();
    await request;

    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
    // Not a teardown at all: the new login's cached library is not dropped,
    // and a superseded judgement is not reported as a failed disconnect.
    expect(dropSnapshots).not.toHaveBeenCalled();
    expect(console.error.mock.calls.map((args) => args[0])).not.toContain('[ERROR] [account] disconnect after revocation failed:');
    expect(console.log.mock.calls.map((args) => args[0])).toContain('[INFO] [account] disconnect skipped: the stored pair changed');
    expect((await probe()).status).toBe(200);
  });

  test('a login arriving while the teardown is at the database waits for it and ends signed in', async () => {
    sc.valid.delete('T0');
    const teardown = deferred();
    hook = async (kind) => { if (kind === 'tx.revoked') await teardown.promise; };
    const request = probe();
    await until(() => log.includes('tx.revoked'));
    const callback = login();
    await until(() => log.includes('user.upsert'));
    await wait(60);

    teardown.resolve();
    await Promise.all([request, callback]);

    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
  });

  test('a disconnect got there first: the teardown finds no row and leaves the stamp it found', async () => {
    process.env.TOKEN_LANE_MAX_WAIT_MS = '0';
    sc.valid.delete('T0');
    const teardown = deferred();
    hook = async (kind) => { if (kind === 'tx.revoked') await teardown.promise; };
    const request = probe();
    await until(() => log.includes('tx.revoked'));
    await disconnect();
    const stampedAt = state.user.disconnectedAt;

    teardown.resolve();
    await request;

    expect(account()).toEqual({ stored: null, stamped: true });
    expect(state.user.disconnectedAt).toBe(stampedAt);   // the six-day clock is not restarted
  });

  test('an ordinary revocation: the row goes and the user is stamped, together', async () => {
    sc.valid.delete('T0');

    await Promise.all(Array.from({ length: 10 }, probe));

    expect(log.filter((kind) => kind.startsWith('tx.'))).toEqual(['tx.revoked']);
    expect(account()).toEqual({ stored: null, stamped: true });
    expect(dropSnapshots).toHaveBeenCalledTimes(1);
    await login();
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
    expect((await probe()).status).toBe(200);
  });

  test('a teardown whose transaction fails changes neither half', async () => {
    sc.valid.delete('T0');
    hook = async (kind) => { if (kind === 'tx.revoked') throw Object.assign(new Error('pool'), { code: 'P2024' }); };

    await probe();

    expect(account()).toEqual({ stored: 'T0', stamped: false });
  });
});

describe('after a login, nothing from the pair before it is used or written', () => {
  /** A job holding an older pair starts its refresh behind a login that is waiting. */
  async function jobQueuedBehindALogin() {
    const refresh = await refreshInFlight();
    const callback = login();
    await until(() => log.includes('user.upsert'));
    await wait(40);
    const job = jobWith('stale', 'X0');
    await wait(40);
    refresh.release();
    await Promise.allSettled([refresh.request, callback, job]);
    return job;
  }

  test('a job holding an older pair that SoundCloud no longer honours, queued behind the login: the row stays the login\'s', async () => {
    const job = await jobQueuedBehindALogin();

    // Refused, found superseded (the row holds another pair), and answered
    // from the row: no teardown, nothing written.
    expect(await job).toBe('served');
    expect(log.filter((kind) => kind.startsWith('tx.'))).toEqual(['tx.login']);
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
  });

  // NOT fixed, and the same on main. If the older grant is still valid at
  // SoundCloud, the job's exchange succeeds and its save is the ordinary
  // unconditional update, so the row ends holding the older grant's new pair.
  // It is a working pair of the same user and nothing is torn down; the
  // login's grant is simply not the one stored. Closing it means reading the
  // row before every exchange (see CLAUDE.md, Account lifecycle, open item 2).
  // Remove `.failing` when it is.
  test.failing('the same job when the older grant is still valid: its save lands over the login\'s pair', async () => {
    sc.valid.add('X0');

    await jobQueuedBehindALogin();

    expect(stored()).toBe('L-refresh');
  });

  test('the 30 s auth memo is dropped by the login, so the next request starts from the login\'s pair', async () => {
    sc.refused.clear();
    await probe();                       // fills the memo with the old pair
    sc.refused.add('stale');

    await login();
    const response = await probe();

    expect(response.status).toBe(200);
    expect(sc.presented).toEqual([]);    // no refresh of the old pair was attempted
    expect(stored()).toBe('L-refresh');
  });
});

describe('the wait for the lane is bounded for a login, a disconnect and a deletion', () => {
  let stuck;
  let stuckRequest;
  beforeEach(() => {
    process.env.TOKEN_LANE_MAX_WAIT_MS = '300';
    stuck = deferred();
    stuckRequest = null;
  });
  // Let the parked exchange go once the test has made its point, so nothing
  // is left open when the file ends.
  afterEach(async () => {
    stuck.resolve();
    await stuckRequest;
  });

  /** A refresh that does not come back from SoundCloud while the test runs. */
  async function stuckRefresh() {
    sc.gate = async (presented) => { if (presented === 'T0') await stuck.promise; };
    stuckRequest = probe();
    await until(() => sc.presented.length === 1);
  }
  const timed = async (start) => {
    const started = Date.now();
    const response = await start();
    return { response, took: Date.now() - started };
  };

  test('a login waits, gives up and goes ahead', async () => {
    await stuckRefresh();

    const { response, took } = await timed(login);

    expect(response.status).toBe(302);
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(3000);
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
  });

  test('a disconnect waits, gives up and goes ahead', async () => {
    await stuckRefresh();

    const { response, took } = await timed(disconnect);

    expect(response.status).toBe(200);
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(3000);
    expect(account()).toEqual({ stored: null, stamped: true });
  });

  test('an account deletion waits, gives up and goes ahead', async () => {
    await stuckRefresh();

    const { response, took } = await timed(deleteAccount);

    expect(response.status).toBe(200);
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(3000);
    expect(state.user).toBeNull();
  });

  test('a refresh that does come back is waited for, not overtaken', async () => {
    process.env.TOKEN_LANE_MAX_WAIT_MS = '3000';
    const refresh = await refreshInFlight();
    const callback = login();
    await until(() => log.includes('user.upsert'));
    await wait(150);
    expect(log).not.toContain('tx.login');

    refresh.release();
    await Promise.all([refresh.request, callback]);

    expect(log.indexOf('token.update')).toBeLessThan(log.indexOf('tx.login'));
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
  });
});

describe('disconnect and saves', () => {
  test('a disconnect arriving while a save is at the database: nothing is put back, in the row or in memory', async () => {
    const save = deferred();
    let updates = 0;
    hook = async (kind) => {
      if (kind !== 'token.update') return;
      updates += 1;
      if (updates === 1) await save.promise;
    };
    const request = probe();
    await until(() => log.includes('token.update'));
    const leaving = disconnect();
    await wait(60);

    save.resolve();
    await Promise.all([request, leaving]);

    expect(account()).toEqual({ stored: null, stamped: true });
    expect(await jobWith('stale', 'T0')).toBe('refused');
  });

  test('a job behind a disconnect whose save fails on the row that has gone: its pair is not kept for a disconnected user', async () => {
    sc.valid.add('X0');
    const refresh = await refreshInFlight();
    const leaving = disconnect();
    await wait(60);
    // The job's save meets a pool timeout where the update would have said
    // "no such row", on every attempt.
    hook = async (kind) => {
      if (kind === 'token.update' && state.row === null) throw Object.assign(new Error('pool'), { code: 'P2024' });
    };
    const job = jobWith('stale', 'X0');
    refresh.release();
    await Promise.allSettled([refresh.request, leaving, job]);
    hook = null;
    expect(account()).toEqual({ stored: null, stamped: true });

    sc.presented.length = 0;
    expect(await jobWith('stale', 'X0')).toBe('refused');
    expect(sc.presented).toEqual(['X0']);      // settled upstream, not served from memory
  }, 20_000);

  test('ten requests at one expiry: one exchange, one save', async () => {
    const responses = await Promise.all(Array.from({ length: 10 }, probe));

    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(sc.presented).toEqual(['T0']);
    expect(log.filter((kind) => kind === 'token.update')).toHaveLength(1);
  });
});
