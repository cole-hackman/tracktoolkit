import { jest } from '@jest/globals';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { Response } from 'node-fetch';
import { createFakeTokenDb } from '../helpers/fake-token-db.js';

/**
 * A login, a disconnect and a revocation teardown arriving around each other,
 * through the real routes and the real client, against a fake of the user
 * row and the token row (helpers/fake-token-db.js).
 *
 * The state that must never be left behind is "token row present, user
 * stamped disconnected": retention deletes a stamped user after six days,
 * tokens or not. Three things keep it from happening, and each test here is
 * about one of them:
 *   - a login is one transaction: the upsert that clears the stamp and the
 *     new token row commit together;
 *   - a teardown is one transaction, and it is for one token row: the one a
 *     disconnect was authenticated with, or the one a revocation was judged
 *     on. Any other row means a login got there first, and nothing changes;
 *   - a refresh saves only over a token it spent, so it never puts a pair
 *     back over a login's or after a disconnect.
 * None of them waits for another in this process: the database orders them.
 *
 * The fake makes a transaction atomic by construction. Whether the real
 * statements on a real Postgres add up to that, with the connection failing,
 * is routes/token-lifecycle.integration.test.js.
 */

const ORIGINAL_ENV = { ...process.env };
process.env.ENCRYPTION_KEY = 'x'.repeat(32);
process.env.SESSION_SECRET ||= 's'.repeat(40);
process.env.APP_URL ||= 'https://app.example.com';
process.env.APP_URLS ||= 'https://app.example.com';
process.env.SOUNDCLOUD_CLIENT_ID ||= 'client-id';
process.env.SOUNDCLOUD_CLIENT_SECRET ||= 'client-secret';
process.env.SOUNDCLOUD_REDIRECT_URI ||= 'https://app.example.com/api/auth/callback';

const log = [];               // every statement, in the order it reached the database
let hook = null;              // async (kind) => void | throws: runs before the statement takes effect
let after = null;             // async (kind) => void | throws: runs once it has
const db = createFakeTokenDb({
  run: async (kind, exec) => {
    log.push(kind);
    if (hook) await hook(kind);
    const result = await exec();
    if (after) await after(kind);
    return result;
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
  state.row = { ...state.row, encrypted: encrypt(access, KEY), refresh: encrypt(refresh, KEY), expiresAt: new Date(Date.now() - 60_000) };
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
  after = null;
  dropSnapshots.mockClear();
  clearAuthCache();
  clearRecentRotations();
  state.user = { id: 'user-1', soundcloudId: 1, username: 'u', disconnectedAt: null };
  state.row = { id: 'token-row-0', userId: 'user-1' };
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
const lost = () => Object.assign(new Error('Server has closed the connection'), { code: 'P1017' });
const poolTimeout = () => Object.assign(new Error('pool'), { code: 'P2024' });
/** Runs `then` once, the first time a statement of `kind` has taken effect. */
const afterFirst = (kind, then) => {
  let done = false;
  after = async (seen) => {
    if (done || seen !== kind) return;
    done = true;
    await then();
  };
};
const infoLines = () => console.log.mock.calls.map((args) => args[0]);
const errorLines = () => console.error.mock.calls.map((args) => args[0]);

describe('a login is one transaction', () => {
  test('the stamp is cleared and the new token row stored together, user row first, in a new row', async () => {
    state.user.disconnectedAt = new Date();
    state.row = null;

    const response = await login();

    expect(response.headers.location).toBe('https://app.example.com/dashboard');
    expect(log).toEqual(['tx:user.upsert', 'tx:token.deleteMany', 'tx:token.create', 'tx:commit']);
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
  });

  test('every login makes a new token row, so the row\'s id names the login', async () => {
    const before = state.row.id;
    await login();
    const first = state.row.id;
    await login();

    expect(new Set([before, first, state.row.id]).size).toBe(3);
  });

  test('a login that fails at the token row leaves a disconnected user disconnected and stamped', async () => {
    state.user.disconnectedAt = new Date();
    state.row = null;
    hook = async (kind) => { if (kind === 'tx:token.create') throw poolTimeout(); };

    const response = await login();

    // Still stamped, so the six-day sweep still applies to it.
    expect(response.headers.location).toContain('error=callback_failed');
    expect(account()).toEqual({ stored: null, stamped: true });
  });

  test('a commit that lands but is reported lost: run again, and the user is signed in once', async () => {
    let commits = 0;
    after = async (kind) => {
      if (kind !== 'tx:commit') return;
      commits += 1;
      if (commits === 1) throw lost();
    };

    const response = await login();

    expect(response.headers.location).toBe('https://app.example.com/dashboard');
    expect(commits).toBe(2);
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
    expect((await probe()).status).toBe(200);
  });
});

describe('a revocation teardown is for the row it was judged on', () => {
  test('an ordinary revocation: the row goes and the user is stamped, together', async () => {
    sc.valid.delete('T0');

    await Promise.all(Array.from({ length: 10 }, probe));

    expect(log.filter((kind) => kind.startsWith('tx:'))).toEqual(['tx:user.update', 'tx:token.findUnique', 'tx:token.deleteMany', 'tx:commit']);
    expect(account()).toEqual({ stored: null, stamped: true });
    expect(dropSnapshots).toHaveBeenCalledTimes(1);
    await login();
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
    expect((await probe()).status).toBe(200);
  });

  test('a login lands between the judgement and the teardown: nothing is deleted or stamped', async () => {
    sc.valid.delete('T0');
    // The classifier has read the old row and judged it revoked; the person
    // signs in before the teardown starts.
    let signedIn;
    afterFirst('token.findUnique', async () => { signedIn = await login(); });

    await probe();

    expect(signedIn.status).toBe(302);
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
    // Not a teardown at all: the new login's cached library is not dropped,
    // and a superseded judgement is not reported as a failed disconnect.
    expect(dropSnapshots).not.toHaveBeenCalled();
    expect(errorLines()).not.toContain('[ERROR] [account] disconnect after revocation failed:');
    expect(infoLines()).toContain('[INFO] [account] disconnect skipped: another login holds the token row');
    expect((await probe()).status).toBe(200);
  });

  test('a login that completes while the refresh is still at SoundCloud: the refusal is not read as a revocation', async () => {
    const refresh = await refreshInFlight();
    sc.valid.delete('T0');

    expect((await login()).status).toBe(302);          // does not wait for the refresh
    refresh.release();
    await refresh.request;

    expect(log.filter((kind) => kind === 'tx:user.update')).toEqual([]);   // no teardown started
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
  });

  test('a disconnect got there first: the teardown finds no row and the user stays stamped', async () => {
    sc.valid.delete('T0');
    afterFirst('token.findUnique', async () => { await disconnect(); });

    await probe();

    expect(account()).toEqual({ stored: null, stamped: true });
  });

  test('a teardown whose transaction fails changes neither half', async () => {
    sc.valid.delete('T0');
    hook = async (kind) => { if (kind === 'tx:token.deleteMany') throw poolTimeout(); };

    await probe();

    expect(account()).toEqual({ stored: 'T0', stamped: false });
  });

  test('a teardown whose commit landed but was reported lost, with a login before it is run again: the login stands', async () => {
    sc.valid.delete('T0');
    let commits = 0;
    after = async (kind) => {
      if (kind !== 'tx:commit') return;
      commits += 1;
      if (commits === 1) throw lost();
    };
    hook = async (kind) => {
      if (kind !== 'tx:retry') return;
      hook = null;
      after = null;
      // The first run did commit: the row is gone and the user stamped.
      expect(account()).toEqual({ stored: null, stamped: true });
      expect((await login()).status).toBe(302);
    };

    await probe();

    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
  });
});

describe('a disconnect is for the row its request was authenticated with', () => {
  test('an ordinary disconnect: stamp and delete together, user row first', async () => {
    const response = await disconnect();

    expect(response.status).toBe(200);
    expect(log.filter((kind) => kind.startsWith('tx:'))).toEqual(['tx:user.update', 'tx:token.findUnique', 'tx:token.deleteMany', 'tx:commit']);
    expect(account()).toEqual({ stored: null, stamped: true });
  });

  test('the person signs in again while the disconnect is on its way: nothing is disconnected, and it says so', async () => {
    // The disconnect has been authenticated against the old row; the login
    // replaces that row before the disconnect's transaction starts.
    afterFirst('user.findUnique', async () => { expect((await login()).status).toBe(302); });

    const response = await disconnect();

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('SIGNED_IN_AGAIN');
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
    expect(dropSnapshots).not.toHaveBeenCalled();
  });

  test('a disconnect whose commit landed but was reported lost, with a login before it is run again: the login stands', async () => {
    let commits = 0;
    after = async (kind) => {
      if (kind !== 'tx:commit') return;
      commits += 1;
      if (commits === 1) throw lost();
    };
    hook = async (kind) => {
      if (kind !== 'tx:retry') return;
      hook = null;
      after = null;
      expect(account()).toEqual({ stored: null, stamped: true });
      expect((await login()).status).toBe(302);
    };

    await disconnect();

    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
  });

  test('a disconnect whose transaction fails changes neither half', async () => {
    hook = async (kind) => { if (kind === 'tx:token.deleteMany') throw poolTimeout(); };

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

describe('after a login, nothing from the pair before it is used or written', () => {
  test.each([
    ['is still valid at SoundCloud', true],
    ['is no longer honoured', false],
  ])('a job holding an older pair that %s refreshes after the login: the row stays the login\'s', async (_name, valid) => {
    if (valid) sc.valid.add('X0');
    await login();

    await jobWith('stale', 'X0');

    // Its exchange may succeed, but its save only replaces a token it spent,
    // and the row holds the login's.
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
    expect((await probe()).status).toBe(200);
  });

  test('a refresh that was at SoundCloud while the person signed in again does not save over the login', async () => {
    const refresh = await refreshInFlight();

    expect((await login()).status).toBe(302);
    refresh.release();
    await refresh.request;

    expect(sc.issued).toBe(1);                         // the exchange did succeed
    expect(account()).toEqual({ stored: 'L-refresh', stamped: false });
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

describe('disconnect and saves', () => {
  test('a disconnect arriving while a save is at the database: nothing is put back, in the row or in memory', async () => {
    const save = deferred();
    let writes = 0;
    hook = async (kind) => {
      if (kind !== 'token.updateMany') return;
      writes += 1;
      if (writes === 1) await save.promise;
    };
    const request = probe();
    await until(() => log.includes('token.updateMany'));
    expect((await disconnect()).status).toBe(200);

    save.resolve();
    await request;

    expect(account()).toEqual({ stored: null, stamped: true });
    expect(await jobWith('stale', 'T0')).toBe('refused');
  });

  test('a job behind a disconnect whose save fails on the row that has gone: its pair is not kept for a disconnected user', async () => {
    sc.valid.add('X0');
    await disconnect();
    // The job's save cannot read the row at all, on every attempt.
    hook = async (kind) => { if (kind === 'token.findUnique') throw poolTimeout(); };
    await jobWith('stale', 'X0');
    hook = null;
    expect(account()).toEqual({ stored: null, stamped: true });

    sc.presented.length = 0;
    expect(await jobWith('stale', 'X0')).toBe('refused');
    expect(sc.presented).toEqual(['X0']);      // settled upstream, not served from memory
  }, 20_000);

  test('ten requests at one expiry: one exchange, one read and one conditional write', async () => {
    const responses = await Promise.all(Array.from({ length: 10 }, probe));

    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(sc.presented).toEqual(['T0']);
    expect(log.filter((kind) => kind === 'token.updateMany')).toHaveLength(1);
    expect(log.filter((kind) => kind === 'token.findUnique')).toHaveLength(1);
  });
});
