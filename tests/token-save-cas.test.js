import { jest } from '@jest/globals';
import { Response } from 'node-fetch';
import { transactionOver } from './helpers/fake-transaction.js';

/**
 * The token row under concurrency, one exact schedule per test.
 *
 * `soundcloudClient` is driven directly against a fake `tokens` row that
 * behaves like Postgres for the statements involved:
 *
 *   - `update` throws P2025 when the row is missing;
 *   - `updateMany` with `refresh` in its WHERE changes the row only when the
 *     stored ciphertext is byte-for-byte the one named, and reports the count;
 *   - every write stores what it was given, so a fresh `encrypt()` (random
 *     nonce) is a new ciphertext even for the same plaintext.
 *
 * `beforeWrite` runs when a write statement reaches the database: it can park
 * the write, fail it, let it land and then report failure, let it land and
 * hold back its acknowledgement (`{ ack }`), or let something else land
 * first. `beforeRead` runs after a read has taken its snapshot of the row;
 * `parkRead` holds a read back before it executes.
 *
 * What keeps the row right, one section each:
 *   1. one token operation per user at a time (the lane, token-lane.js):
 *      refreshes, and a login, a disconnect and a deletion too;
 *   2. for refreshes that overlap anyway, held pairs ordered by exchange
 *      (tested with the lane taken out, see `withoutTheLane`);
 *   3. for a login or a disconnect that did not wait (the lane's wait is
 *      bounded for them): a compare-and-swap on the row, and nothing held,
 *      remembered or served once one of them has completed. What this second
 *      line does not catch is pinned at the end of 3b.
 *
 * tests/token-lifecycle-schedules.test.js explores the schedules nobody
 * wrote down.
 */

const ORIGINAL_ENCRYPTION_KEY = process.env.ENCRYPTION_KEY;
process.env.ENCRYPTION_KEY = 'x'.repeat(32);

let row;                      // { encrypted, refresh, expiresAt } | null
const writes = [];            // every write that changed the row, in order
let beforeWrite = null;       // async hook: (kind, args, n) => void | 'land-then-fail' | { ack } | throws
let beforeRead = null;        // async hook, after the read took its snapshot
let parkRead = null;          // async hook, before the read executes at all

const p2025 = () => Object.assign(new Error('Record to update not found.'), { code: 'P2025' });
const poolTimeout = () => Object.assign(
  new Error('Timed out fetching a new connection from the connection pool'), { code: 'P2024' },
);

const connectionReset = () => Object.assign(new Error('Server has closed the connection'), { code: 'P1017' });

let writeAttempts = 0;
async function gate(kind, args) {
  writeAttempts += 1;
  return beforeWrite ? beforeWrite(kind, args, writeAttempts) : undefined;
}
const apply = (data) => {
  row = { encrypted: data.encrypted, refresh: data.refresh, expiresAt: data.expiresAt };
  writes.push(row.refresh);
};

const tokenUpdate = jest.fn(async (args) => {
  const verdict = await gate('update', args);
  if (!row) throw p2025();
  apply(args.data);
  if (verdict === 'land-then-fail') throw connectionReset();
  if (verdict?.ack) await verdict.ack;
  return {};
});
const tokenUpdateMany = jest.fn(async (args) => {
  const verdict = await gate('updateMany', args);
  const matches = row && (args.where.refresh === undefined || args.where.refresh === row.refresh);
  if (matches) apply(args.data);
  if (verdict === 'land-then-fail') throw connectionReset();
  if (verdict?.ack) await verdict.ack;
  return { count: matches ? 1 : 0 };
});
const tokenUpsert = jest.fn(async (args) => {
  const verdict = await gate('upsert', args);
  apply(args.create);
  if (verdict?.ack) await verdict.ack;
  return {};
});
const tokenFindUnique = jest.fn(async () => {
  if (parkRead) await parkRead();
  const snapshot = row ? { ...row } : null;
  if (beforeRead) await beforeRead();
  return snapshot;
});
const tokenDeleteMany = jest.fn(async (args) => {
  // A revocation teardown names the row it was judged on.
  if (!row || (args.where.refresh !== undefined && args.where.refresh !== row.refresh)) return { count: 0 };
  row = null;
  return { count: 1 };
});
const userUpdate = jest.fn().mockResolvedValue({});

// The stamp is not modelled here: this file is about the token row. The
// stamp and the transactions that keep it in step with the row are in
// tests/routes/login-teardown-races.test.js and the random schedules.
const prismaMock = {
  user: { update: userUpdate },
  token: {
    update: tokenUpdate, updateMany: tokenUpdateMany, upsert: tokenUpsert, findUnique: tokenFindUnique, deleteMany: tokenDeleteMany,
  },
};
prismaMock.$transaction = transactionOver(() => prismaMock);
jest.unstable_mockModule('../server/lib/prisma.js', () => ({ default: prismaMock }));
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
  sleep: jest.fn(async () => {}),
  mapWithConcurrency: async (items, _l, fn) => Promise.all(items.map(fn)),
}));

const { encrypt, decrypt } = await import('../server/lib/crypto.js');
const { runWithTokenContext } = await import('../server/lib/token-context.js');
const { clearAuthCache, setCachedAuth, getCachedAuth } = await import('../server/lib/auth-cache.js');
const { disconnectUser, storeLoginTokens } = await import('../server/lib/account-lifecycle.js');
const { soundcloudClient, clearRecentRotations, forgetRecentRotation, persistWatchCount } =
  await import('../server/lib/soundcloud-client.js');

const KEY = process.env.ENCRYPTION_KEY;
const USER = 'user-1';
const originalFetch = global.fetch;

const stored = () => (row ? decrypt(row.refresh, KEY) : null);
const setRow = (access, refresh, expiresInMs = 3600_000) => {
  row = {
    encrypted: encrypt(access, KEY),
    refresh: encrypt(refresh, KEY),
    expiresAt: new Date(Date.now() + expiresInMs),
  };
};

/**
 * A login that did NOT wait in the lane: its row lands and its forget runs,
 * right now, whatever else is in flight. Section 3 only. The real callback
 * goes through `storeLoginTokens`, which is `realLogin` below.
 */
const login = (n = 1) => {
  setRow(`login-access-${n}`, `login-refresh-${n}`);
  forgetRecentRotation(USER);
};

/** What the OAuth callback does. */
const realLogin = (n = 1) => storeLoginTokens(USER, {
  encrypted: encrypt(`login-access-${n}`, KEY),
  refresh: encrypt(`login-refresh-${n}`, KEY),
  expiresAt: new Date(Date.now() + 3600_000),
});

/**
 * SoundCloud at a token boundary: each exchange rotates, a spent refresh token
 * is refused with invalid_grant, and only `stale-access` (plus any access
 * token named in `expired`) draws a 401.
 */
function soundCloud() {
  const state = { spent: new Set(), presented: [], expired: new Set(['stale-access']), issued: 0, beforeExchange: null };
  global.fetch = jest.fn(async (url, options = {}) => {
    const target = String(url);
    if (target.includes('/oauth/token')) {
      const presented = new URLSearchParams(String(options.body)).get('refresh_token');
      state.presented.push(presented);
      if (state.spent.has(presented)) {
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      }
      state.spent.add(presented);
      state.issued += 1;
      const n = state.issued;
      if (state.beforeExchange) await state.beforeExchange(n);
      return new Response(JSON.stringify({
        access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 3600,
      }), { status: 200 });
    }
    const auth = String(options.headers?.Authorization || '').replace('OAuth ', '');
    if (state.expired.has(auth)) return new Response('', { status: 401 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  return state;
}

/** A caller presenting a captured pair, the way a route or a job does. */
const callAs = (access, refresh) =>
  runWithTokenContext({ userId: USER }, () => soundcloudClient.scRequest('/me', access, refresh));

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/** Yield to everything already queued, a few times over. */
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r)); };

let clockSpy = null;
function advanceClock(ms) {
  const base = Date.now();
  clockSpy?.mockRestore();
  clockSpy = jest.spyOn(Date, 'now').mockImplementation(() => base + ms);
}

/** Exchange good-refresh → refresh-1 while every save fails, leaving it held. */
async function holdAPair() {
  beforeWrite = async () => { throw poolTimeout(); };
  await expect(callAs('stale-access', 'good-refresh')).rejects.toThrow();
  beforeWrite = null;
  expect(stored()).toBe('good-refresh');
}

// A login also writes the user row, to clear the stamp; a teardown sets it.
const tornDown = () => tokenDeleteMany.mock.calls.length > 0
  || userUpdate.mock.calls.some(([args]) => args.data.disconnectedAt !== null);

beforeEach(() => {
  setRow('stale-access', 'good-refresh', -60_000);
  writes.length = 0;
  writeAttempts = 0;
  beforeWrite = null;
  beforeRead = null;
  parkRead = null;
  for (const fn of [tokenUpdate, tokenUpdateMany, tokenUpsert, tokenFindUnique, tokenDeleteMany, userUpdate]) fn.mockClear();
  clearAuthCache();
  clearRecentRotations();
  clockSpy?.mockRestore();
  clockSpy = null;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { clockSpy?.mockRestore(); clockSpy = null; jest.restoreAllMocks(); });
afterAll(() => {
  if (ORIGINAL_ENCRYPTION_KEY === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = ORIGINAL_ENCRYPTION_KEY;
  global.fetch = originalFetch;
});


/** An API call that records which access token each request carried. */
function recordAccessTokens() {
  const used = [];
  const inner = global.fetch;
  global.fetch = jest.fn(async (url, options) => {
    if (!String(url).includes('/oauth/token')) used.push(String(options.headers.Authorization).replace('OAuth ', ''));
    return inner(url, options);
  });
  return used;
}

/** Long after: every access token and both memos have expired. Start from the row. */
async function laterRequest(sc) {
  advanceClock(3 * 3600_000);
  clearAuthCache();
  for (let n = 1; n <= sc.issued; n += 1) sc.expired.add(`access-${n}`);
  const access = decrypt(row.encrypted, KEY);
  sc.expired.add(access);
  return callAs(access, stored()).then(() => 'ok', (error) => `failed: ${error.message}`);
}

/**
 * The shape before the lane: a resume runs beside whatever else is running,
 * and only exchanges for a user share one promise. For section 2, which shows
 * the ordering of held pairs holds on its own when operations do overlap.
 */
function withoutTheLane() {
  const exchange = soundcloudClient._refreshAndPersistNow.bind(soundcloudClient);
  const running = new Map();
  jest.spyOn(soundcloudClient, '_refreshAndPersistNow').mockImplementation((token, userId) => {
    if (running.has(userId)) return running.get(userId);
    const pending = exchange(token, userId).finally(() => running.delete(userId));
    running.set(userId, pending);
    return pending;
  });
  jest.spyOn(soundcloudClient, 'refreshTokensAndPersist')
    .mockImplementation((token) => soundcloudClient._refreshOnce(token, USER));
}

// ─────────────────────────────────────────────────────────────────────────────
describe('1. one token operation per user at a time', () => {
  test('a second refresh presenting the same token shares the one that is running', async () => {
    const sc = soundCloud();
    const stall = deferred();
    let n = 0;
    beforeWrite = async () => { n += 1; if (n === 1) await stall.promise; };

    const a = callAs('stale-access', 'good-refresh');
    await settle();
    const b = callAs('stale-access', 'good-refresh');
    await settle();
    expect(sc.presented).toEqual(['good-refresh']);      // one exchange, not two
    expect(n).toBe(1);

    stall.resolve();
    await Promise.all([a, b]);
    expect(sc.presented).toEqual(['good-refresh']);
    expect(stored()).toBe('refresh-1');
    expect(writes).toHaveLength(1);
  });

  test('a refresh presenting another token waits its turn, then decides for itself', async () => {
    const sc = soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    const stall = deferred();
    let n = 0;
    beforeWrite = async () => { n += 1; if (n === 1) await stall.promise; };

    const resume = callAs('stale-access', 'good-refresh');     // parked in its save
    await settle();
    expect(n).toBe(1);

    sc.expired.add('access-1');
    const reads = tokenFindUnique.mock.calls.length;
    const other = callAs('access-1', 'refresh-1');             // the held pair's own token
    await settle();
    // Nothing ran beside the parked resume: no exchange, no read, no write.
    expect(sc.presented).toEqual(['good-refresh']);
    expect(tokenFindUnique.mock.calls.length).toBe(reads);
    expect(n).toBe(1);

    stall.resolve();
    // (The resume's own caller is handed access-1, which this test has
    // expired for the second caller's sake, so only the second is awaited.)
    await resume.catch(() => {});
    await other;
    // The resume saved refresh-1 first; then the other exchanged it.
    expect(sc.presented).toEqual(['good-refresh', 'refresh-1']);
    expect(writes.map((ciphertext) => decrypt(ciphertext, KEY))).toEqual(['refresh-1', 'refresh-2']);
    expect(stored()).toBe('refresh-2');
    expect(await laterRequest(sc)).toBe('ok');
    expect(tornDown()).toBe(false);
  });

  test('a stalled resume, requests arriving behind it, and an outage: the user ends on a live pair', async () => {
    // The schedule that tore a user down when a resume ran beside exchanges:
    // here the exchanges cannot start until the resume has settled.
    const sc = soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    const stall = deferred();
    let n = 0;
    beforeWrite = async () => {
      n += 1;
      if (n === 1) { await stall.promise; throw connectionReset(); }   // the resume's first attempt
      if (n >= 4) throw poolTimeout();                                 // an outage begins later
    };

    const resume = callAs('stale-access', 'good-refresh');
    await settle();
    sc.expired.add('access-1');
    const behind = [callAs('stale-access', 'good-refresh'), callAs('access-1', 'refresh-1')];
    await settle();
    expect(sc.presented).toEqual(['good-refresh']);

    stall.resolve();
    await Promise.allSettled([resume, ...behind]);
    beforeWrite = null;

    expect(await laterRequest(sc)).toBe('ok');
    expect(tornDown()).toBe(false);
  });

  test('an operation that fails does not block the next one', async () => {
    const sc = soundCloud();
    beforeWrite = async () => { throw p2025(); };
    await expect(callAs('stale-access', 'good-refresh')).rejects.toThrow();

    beforeWrite = null;
    setRow('stale-access', 'other-refresh', -60_000);
    await callAs('stale-access', 'other-refresh');

    expect(sc.presented).toEqual(['good-refresh', 'other-refresh']);
    expect(stored()).toBe('refresh-2');
  });

  test('two users never wait for each other', async () => {
    const sc = soundCloud();
    const stall = deferred();
    let n = 0;
    beforeWrite = async (_kind, args) => { n += 1; if (args.where.userId === USER) await stall.promise; };

    const parked = callAs('stale-access', 'good-refresh');
    await settle();
    // Another user's refresh goes straight through. Their row is missing in
    // this one-row fake, so the save ends in P2025; what matters is that the
    // exchange ran.
    await runWithTokenContext({ userId: 'user-2' },
      () => soundcloudClient.scRequest('/me', 'stale-access', 'their-refresh')).catch(() => {});
    expect(sc.presented).toEqual(['good-refresh', 'their-refresh']);

    stall.resolve();
    await parked;
  });
});

describe('1b. a login, a disconnect and an account deletion wait in the lane too', () => {
  test('a login arriving during an exchange waits for that save, then its pair is the one stored', async () => {
    const sc = soundCloud();
    const exchanging = deferred();
    const answer = deferred();
    sc.beforeExchange = async () => { exchanging.resolve(); await answer.promise; };
    const refresh = callAs('stale-access', 'good-refresh');
    await exchanging.promise;

    // Started from here, not from inside the refresh: a call made within a
    // lane operation runs as part of it, which is not what a callback is.
    const loggedIn = realLogin(1);
    await settle();
    expect(tokenUpsert).not.toHaveBeenCalled();         // waiting its turn

    answer.resolve();
    await refresh;                                      // the old session's request still completes
    await loggedIn;

    expect(writes.map((ciphertext) => decrypt(ciphertext, KEY))).toEqual(['refresh-1', 'login-refresh-1']);
    expect(stored()).toBe('login-refresh-1');
    // And the old pair is not remembered past the login.
    const used = recordAccessTokens();
    await callAs('stale-access', 'good-refresh');
    expect(used.at(-1)).toBe('login-access-1');
    expect(tornDown()).toBe(false);
  });

  test('a login arriving while a save is parked: the save lands first, the login second', async () => {
    soundCloud();
    const stall = deferred();
    let n = 0;
    beforeWrite = async () => { n += 1; if (n === 1) await stall.promise; };
    const refresh = callAs('stale-access', 'good-refresh');
    await settle();
    expect(n).toBe(1);

    const loggedIn = realLogin(1);
    await settle();
    expect(tokenUpsert).not.toHaveBeenCalled();         // waiting its turn

    stall.resolve();
    await refresh;
    await loggedIn;
    expect(writes.map((ciphertext) => decrypt(ciphertext, KEY))).toEqual(['refresh-1', 'login-refresh-1']);
  });

  test('a login arriving while a held pair is being resumed: the held pair never lands over it', async () => {
    const sc = soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    const stall = deferred();
    let n = 0;
    beforeWrite = async () => { n += 1; if (n === 1) await stall.promise; };
    const resume = callAs('stale-access', 'good-refresh');
    await settle();

    const loggedIn = realLogin(1);
    stall.resolve();
    await resume;
    await loggedIn;

    expect(stored()).toBe('login-refresh-1');
    expect(await laterRequest(sc)).toBe('ok');
    expect(tornDown()).toBe(false);
  });

  test('a disconnect arriving while a save is parked waits for it, and then nothing is left', async () => {
    soundCloud();
    const stall = deferred();
    let n = 0;
    beforeWrite = async () => { n += 1; if (n === 1) await stall.promise; };
    const refresh = callAs('stale-access', 'good-refresh');
    await settle();

    const disconnected = disconnectUser(USER, { reason: 'user' });
    await settle();
    expect(tokenDeleteMany).not.toHaveBeenCalled();     // waiting its turn

    stall.resolve();
    await refresh;
    await disconnected;
    expect(row).toBeNull();
    // Nothing remembered: the spent token is not served from memory.
    await expect(callAs('stale-access', 'good-refresh')).rejects.toThrow();
  });

  test('a disconnect arriving while a held pair is being resumed: nothing is resurrected', async () => {
    soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    const stall = deferred();
    let n = 0;
    beforeWrite = async () => { n += 1; if (n === 1) await stall.promise; };
    const resume = callAs('stale-access', 'good-refresh');
    await settle();

    const disconnected = disconnectUser(USER, { reason: 'user' });
    stall.resolve();
    await resume.catch(() => {});
    await disconnected;

    expect(row).toBeNull();
    expect(await soundcloudClient._resolveInvalidGrant('good-refresh', USER)).toBeNull();
    await expect(callAs('stale-access', 'good-refresh')).rejects.toThrow();
  });

  test('a revocation found during a refresh tears the connection down inside that refresh', async () => {
    // disconnectUser asks for the lane from inside a lane operation. It must
    // run inline, not wait for itself.
    const sc = soundCloud();
    sc.spent.add('good-refresh');                      // SoundCloud refuses the stored token

    await expect(callAs('stale-access', 'good-refresh')).rejects.toThrow();

    expect(row).toBeNull();
    expect(tokenDeleteMany).toHaveBeenCalledTimes(1);
    expect(userUpdate).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('2. operations that overlap anyway: held pairs are ordered by exchange', () => {
  beforeEach(() => withoutTheLane());

  // Row = good-refresh, held = refresh-1. Y resumes it and its save stalls.
  // The held access token crosses its expiry skew, X exchanges the held
  // refresh-1 for refresh-2 and saves it. Then Y's stalled attempt times out
  // and its retry goes through.
  async function slowResumeThenNewerSave(sc) {
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    const stall = deferred();
    let stalled = 0;
    beforeWrite = async () => {
      if (stalled === 0) {
        stalled = 1;
        await stall.promise;
        throw poolTimeout();
      }
    };
    const y = callAs('stale-access', 'good-refresh');
    await settle();
    expect(stalled).toBe(1);

    advanceClock(61_000 + 3600_000 - 30_000);   // held access token now inside the skew
    await callAs('stale-access', 'good-refresh');
    expect(sc.presented).toEqual(['good-refresh', 'refresh-1']);
    expect(stored()).toBe('refresh-2');

    stall.resolve();
    await y.catch(() => {});
    await settle();
  }

  test('a slow resume never writes its pair over a newer one saved meanwhile', async () => {
    const sc = soundCloud();
    await slowResumeThenNewerSave(sc);

    expect(stored()).toBe('refresh-2');
    expect(await laterRequest(sc)).toBe('ok');
    expect(tornDown()).toBe(false);
  });

  // The same, except X's save fails on every attempt, so refresh-2 is held.
  async function newerPairHeldWhileResumeStalls(sc, { resumeSaveLands }) {
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    const stall = deferred();
    let call = 0;
    beforeWrite = async () => {
      call += 1;
      if (call === 1) {                 // Y's first attempt: parked
        await stall.promise;
        if (!resumeSaveLands) throw poolTimeout();
        return;
      }
      if (call <= 5) throw poolTimeout();   // X's four attempts
      if (!resumeSaveLands) throw poolTimeout();  // Y's retries fail too
    };
    const y = callAs('stale-access', 'good-refresh');
    await settle();
    expect(call).toBe(1);

    advanceClock(61_000 + 3600_000 - 30_000);
    await expect(callAs('stale-access', 'good-refresh')).rejects.toThrow();
    expect(sc.presented).toEqual(['good-refresh', 'refresh-1']);
    expect(stored()).toBe('good-refresh');   // nothing saved yet

    stall.resolve();
    await y.catch(() => {});
    await settle();
    beforeWrite = null;
  }

  test('a stalled resume landing afterwards does not drop the newer held pair', async () => {
    const sc = soundCloud();
    await newerPairHeldWhileResumeStalls(sc, { resumeSaveLands: true });

    expect(await laterRequest(sc)).toBe('ok');
    expect(tornDown()).toBe(false);
  });

  test('a stalled resume failing afterwards does not re-hold its older pair over the newer one', async () => {
    const sc = soundCloud();
    await newerPairHeldWhileResumeStalls(sc, { resumeSaveLands: false });

    expect(await laterRequest(sc)).toBe('ok');
    expect(tornDown()).toBe(false);
  });

  test('two exchanges on: a stalled resume failing does not replace the held pair', async () => {
    const sc = soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    const stall = deferred();
    let n = 0;
    beforeWrite = async () => { n += 1; if (n === 1) { await stall.promise; throw connectionReset(); } };
    const a = callAs('stale-access', 'good-refresh');      // A: resume, parked
    await settle();
    expect(n).toBe(1);
    await callAs('stale-access', 'good-refresh');          // B: another resume saves refresh-1
    expect(stored()).toBe('refresh-1');
    sc.expired.add('access-1');
    await callAs('access-1', 'refresh-1');                 // C: 1 -> 2, saved
    expect(stored()).toBe('refresh-2');
    sc.expired.add('access-2');
    beforeWrite = async () => { throw poolTimeout(); };    // outage
    await callAs('access-2', 'refresh-2').catch(() => {}); // D: 2 -> 3, not saved, held
    expect(stored()).toBe('refresh-2');

    stall.resolve();
    await a.catch(() => {});
    await settle();
    beforeWrite = null;

    expect(await laterRequest(sc)).toBe('ok');
    expect(tornDown()).toBe(false);
  });

  test('two exchanges on: a late acknowledgement of a resume save does not drop the held pair', async () => {
    const sc = soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    const ack = deferred();
    let n = 0;
    beforeWrite = async () => { n += 1; return n === 1 ? { ack: ack.promise } : undefined; };
    const a = callAs('stale-access', 'good-refresh');      // lands, acknowledgement held back
    await settle();
    expect(stored()).toBe('refresh-1');
    sc.expired.add('access-1');
    await callAs('access-1', 'refresh-1');
    expect(stored()).toBe('refresh-2');
    sc.expired.add('access-2');
    beforeWrite = async () => { throw poolTimeout(); };
    await callAs('access-2', 'refresh-2').catch(() => {});
    beforeWrite = null;

    ack.resolve();
    await a.catch(() => {});
    await settle();

    expect(await laterRequest(sc)).toBe('ok');
    expect(tornDown()).toBe(false);
  });

  test('two exchanges on: a resume whose read was slow finds the row moved on, and leaves the newer held pair alone', async () => {
    const sc = soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    const slowRead = deferred();
    let reads = 0;
    parkRead = async () => { reads += 1; if (reads === 1) await slowRead.promise; };
    const a = callAs('stale-access', 'good-refresh');      // A: resume, its read not yet executed
    await settle();
    expect(reads).toBe(1);

    await callAs('stale-access', 'good-refresh');          // B: another resume saves refresh-1
    sc.expired.add('access-1');
    await callAs('access-1', 'refresh-1');                 // C: 1 -> 2, saved
    expect(stored()).toBe('refresh-2');
    sc.expired.add('access-2');
    beforeWrite = async () => { throw poolTimeout(); };
    await callAs('access-2', 'refresh-2').catch(() => {}); // D: 2 -> 3, not saved, held
    beforeWrite = null;

    slowRead.resolve();                                    // A now reads refresh-2: moved on
    await a.catch(() => {});
    await settle();

    expect(await laterRequest(sc)).toBe('ok');
    expect(tornDown()).toBe(false);
  });

  test('a resume that finds the row moved on leaves a newer rotation\'s memo alone', async () => {
    const sc = soundCloud();
    await holdAPair();
    const slowRead = deferred();
    let reads = 0;
    parkRead = async () => { reads += 1; if (reads === 1) await slowRead.promise; };
    const a = callAs('stale-access', 'good-refresh');      // A: resume, its read not yet executed
    await settle();
    expect(reads).toBe(1);

    await callAs('stale-access', 'good-refresh');          // B: another resume saves refresh-1
    sc.expired.add('access-1');
    await callAs('access-1', 'refresh-1');                 // C: 1 -> 2, saved; the memo now maps refresh-1
    expect(stored()).toBe('refresh-2');

    slowRead.resolve();                                    // A reads refresh-2: moved on, drops ITS pair
    await a.catch(() => {});
    await settle();

    // A second call of C's request still holds ('access-1', 'refresh-1').
    // The memo answers it; without the memo it would spend a refused
    // exchange on the spent token first.
    sc.presented.length = 0;
    await callAs('access-1', 'refresh-1');
    expect(sc.presented).toEqual([]);
    expect(tornDown()).toBe(false);
  });

  test('a resume that finds the row gone, heard late, does not drop a later login\'s held pair', async () => {
    const sc = soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    const lateAnswer = deferred();
    let reads = 0;
    beforeWrite = async () => { row = null; forgetRecentRotation(USER); };      // a disconnect that did not wait
    beforeRead = async () => { reads += 1; if (reads === 2) await lateAnswer.promise; };   // the re-read after the missed swap
    const a = callAs('stale-access', 'good-refresh');
    await settle();
    expect(reads).toBe(2);
    beforeRead = null;
    beforeWrite = null;

    login(1);                                               // signed in again
    sc.expired.add('login-access-1');
    beforeWrite = async () => { throw poolTimeout(); };
    await callAs('login-access-1', 'login-refresh-1').catch(() => {});          // its rotation is held
    beforeWrite = null;

    lateAnswer.resolve();                                   // the old resume now hears "gone"
    await a.catch(() => {});
    await settle();

    expect(await laterRequest(sc)).toBe('ok');
    expect(tornDown()).toBe(false);
  });

  test('across a login: a late acknowledgement of a resume save does not drop the new login\'s held pair', async () => {
    const sc = soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    const ack = deferred();
    let n = 0;
    beforeWrite = async () => { n += 1; return n === 1 ? { ack: ack.promise } : undefined; };
    const a = callAs('stale-access', 'good-refresh');
    await settle();

    login(1);
    sc.expired.add('login-access-1');
    beforeWrite = async () => { throw poolTimeout(); };
    await callAs('login-access-1', 'login-refresh-1').catch(() => {});   // the login's rotation, held
    beforeWrite = null;

    ack.resolve();
    await a.catch(() => {});
    await settle();

    expect(await laterRequest(sc)).toBe('ok');
    expect(tornDown()).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('3a. a login or a disconnect that did not wait, during a resume', () => {
  // The resume reads the row, finds the spent token it expects, and writes the
  // held pair. `change` runs when that write reaches the database: after the
  // compare, before the statement executes.
  async function resumeWhile(change) {
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    let first = true;
    beforeWrite = async () => {
      if (!first) return;
      first = false;
      change();
    };
    return callAs('stale-access', 'good-refresh');
  }

  test.each([
    ['whose callback has already forgotten the held pair', () => login(1)],
    ['whose callback has not run yet', () => setRow('login-access-1', 'login-refresh-1')],
  ])('a login %s is not written over', async (_name, change) => {
    soundCloud();

    await resumeWhile(change);

    expect(stored()).toBe('login-refresh-1');
    expect(writes).toEqual([]);          // the held pair never reached the row
    expect(tokenUpdateMany).toHaveBeenCalledTimes(1);   // superseded ends the save: no retry
    expect(tornDown()).toBe(false);
  });

  test('a disconnect followed by a login is not written over either', async () => {
    soundCloud();

    await resumeWhile(() => {
      row = null;
      forgetRecentRotation(USER);
      login(2);
    });

    expect(stored()).toBe('login-refresh-2');
    expect(writes).toEqual([]);
  });

  test('a disconnect leaves nothing written, nothing held and nothing served', async () => {
    soundCloud();

    await expect(resumeWhile(() => {
      row = null;
      forgetRecentRotation(USER);
    })).rejects.toThrow();

    expect(row).toBeNull();
    expect(writes).toEqual([]);
    expect(await soundcloudClient._resolveInvalidGrant('good-refresh', USER)).toBeNull();
  });

  test('a disconnect lands while the resume is reading: the held pair is not served', async () => {
    soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    const used = recordAccessTokens();
    // The read fails, which on its own means "no evidence, serve the held
    // pair". But a forget happened during it.
    parkRead = async () => {
      parkRead = null;
      row = null;
      forgetRecentRotation(USER);
      throw poolTimeout();
    };

    await expect(callAs('stale-access', 'good-refresh')).rejects.toThrow();

    expect(used).not.toContain('access-1');
    expect(stored()).toBeNull();
  });

  test('the row is unreadable and nothing else happened: the held pair is served and stays held', async () => {
    const sc = soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    const used = recordAccessTokens();
    parkRead = async () => { parkRead = null; throw poolTimeout(); };

    await callAs('stale-access', 'good-refresh');

    expect(used.at(-1)).toBe('access-1');
    expect(sc.presented).toEqual(['good-refresh']);     // nothing more sent upstream
    await callAs('stale-access', 'good-refresh');       // and the next request saves it
    expect(stored()).toBe('refresh-1');
  });

  test('the row is gone and nobody said so: the held pair is dropped, not served', async () => {
    const sc = soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    const used = recordAccessTokens();
    row = null;                                          // a retention sweep: no forget

    await expect(callAs('stale-access', 'good-refresh')).rejects.toThrow();

    expect(used).not.toContain('access-1');
    expect(sc.presented).toEqual(['good-refresh', 'good-refresh']);   // the presented token, settled upstream
    await expect(callAs('stale-access', 'good-refresh')).rejects.toThrow();
    expect(used).not.toContain('access-1');
    expect(tokenDeleteMany).not.toHaveBeenCalled();     // no row, so nothing judged revoked
  });

  test('a login row found by the resume inside the memo window: the old pair is not served', async () => {
    soundCloud();
    await holdAPair();                                   // the rotation memo is still warm
    setRow('login-access-1', 'login-refresh-1');         // the upsert landed, its forget has not run
    const used = recordAccessTokens();

    await callAs('stale-access', 'good-refresh').catch(() => {});

    expect(used.at(-1)).toBe('login-access-1');
    expect(used).not.toContain('access-1');
    expect(stored()).toBe('login-refresh-1');

    // Nor on the next request inside the memo window: the memo's entry for
    // this token went with the held pair.
    await callAs('stale-access', 'good-refresh').catch(() => {});
    expect(used).not.toContain('access-1');
    expect(used.at(-1)).toBe('login-access-1');
  });

  test('a login lands and the re-read after the missed swap fails: not written over, not served the old pair', async () => {
    soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    let n = 0;
    beforeWrite = async () => {
      n += 1;
      if (n === 1) {
        login(1);
        tokenFindUnique.mockImplementationOnce(async () => { throw poolTimeout(); });
      }
    };
    const used = recordAccessTokens();

    await callAs('stale-access', 'good-refresh').catch(() => {});

    expect(stored()).toBe('login-refresh-1');
    expect(writes).toEqual([]);
    // A failed re-read is not "saved": the held pair's access token is never used.
    expect(used).not.toContain('access-1');
    expect(tornDown()).toBe(false);
  });

  test('a re-encryption of the same pair between the compare and the write: saved by the next attempt', async () => {
    const sc = soundCloud();

    // What the key-rotation script does to a row: same tokens, new ciphertext.
    await resumeWhile(() => setRow('stale-access', 'good-refresh', -60_000));

    expect(stored()).toBe('refresh-1');
    expect(writes).toHaveLength(1);
    expect(sc.presented).toEqual(['good-refresh']);     // nothing went back upstream
    expect(tornDown()).toBe(false);
  });

  test('the same, with the re-read failing once: retried, not treated as superseded', async () => {
    const sc = soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    let n = 0;
    beforeWrite = async () => {
      n += 1;
      if (n === 1) {
        setRow('stale-access', 'good-refresh', -60_000);
        tokenFindUnique.mockImplementationOnce(async () => { throw poolTimeout(); });
      }
    };

    await callAs('stale-access', 'good-refresh');

    expect(stored()).toBe('refresh-1');
    expect(sc.presented).toEqual(['good-refresh']);
  });

  test('the row deleted without a forget (a retention sweep): P2025, the held pair dropped, nothing sent upstream', async () => {
    const sc = soundCloud();

    await expect(resumeWhile(() => { row = null; })).rejects.toMatchObject({ message: 'Token refresh failed' });

    expect(writes).toEqual([]);
    expect(sc.presented).toEqual(['good-refresh']);     // superseded would have gone upstream again
    // Dropped: a later presenter goes upstream instead of being served from memory.
    setRow('stale-access', 'good-refresh', -60_000);
    advanceClock(3 * 61_000);
    await callAs('stale-access', 'good-refresh').catch(() => {});
    expect(sc.presented).toEqual(['good-refresh', 'good-refresh']);
  });

  test('a save that lands but reports failure: the retry recognises its own pair', async () => {
    const sc = soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();
    let first = true;
    beforeWrite = async () => {
      if (!first) return undefined;
      first = false;
      return 'land-then-fail';
    };
    const used = recordAccessTokens();

    await callAs('stale-access', 'good-refresh');

    expect(stored()).toBe('refresh-1');
    expect(writes).toHaveLength(1);
    // Recognised as saved, so the resume served the pair itself. Calling it
    // superseded would have sent the spent token upstream again.
    expect(sc.presented).toEqual(['good-refresh']);
    expect(used.at(-1)).toBe('access-1');
    // And no longer held: a stale presenter is settled against the row.
    advanceClock(2 * 61_000);
    await callAs('stale-access', 'good-refresh');
    expect(sc.presented).toEqual(['good-refresh', 'good-refresh']);
    expect(tornDown()).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('3b. a login or a disconnect that did not wait, during an exchange and its save', () => {
  // Still open in this second line, and pinned so it is noticed when it
  // closes: a save that has seen no forget issues the ordinary unconditional
  // update. So a row written without the lane while the exchange was in
  // flight is written over, whether or not its forget has run by then (the
  // watch starts at the save). `storeLoginTokens` waits in the lane, which is
  // what keeps a login out of this position (section 1b); this is what is
  // left if it gives up waiting. Harmless if SoundCloud keeps the older grant
  // valid after a new login (unknown); otherwise the row ends on a dead pair.
  // Closing it here means reading and comparing the row before every save:
  // see CLAUDE.md, Account lifecycle.
  test.failing.each([
    ['and whose forget has run', () => login(1)],
    ['and whose forget has not run yet', () => setRow('login-access-1', 'login-refresh-1')],
  ])('a login that did not wait, landing during the exchange %s, is not written over', async (_name, land) => {
    const sc = soundCloud();
    sc.beforeExchange = async () => { land(); };

    await callAs('stale-access', 'good-refresh').catch(() => {});

    expect(stored()).toBe('login-refresh-1');
  });

  test('a disconnect between a save landing and its acknowledgement: not remembered, not served', async () => {
    soundCloud();
    const ack = deferred();
    let n = 0;
    beforeWrite = async () => { n += 1; return n === 1 ? { ack: ack.promise } : undefined; };
    const refresh = callAs('stale-access', 'good-refresh');
    await settle();
    expect(stored()).toBe('refresh-1');                 // landed

    row = null;                                        // a disconnect that did not wait
    forgetRecentRotation(USER);
    ack.resolve();

    await expect(refresh).rejects.toThrow();
    await expect(callAs('stale-access', 'good-refresh')).rejects.toThrow();
  });

  test('a login between a save landing and its acknowledgement: not remembered, the login\'s pair stays', async () => {
    soundCloud();
    const ack = deferred();
    let n = 0;
    beforeWrite = async () => { n += 1; return n === 1 ? { ack: ack.promise } : undefined; };
    const refresh = callAs('stale-access', 'good-refresh');
    await settle();
    expect(stored()).toBe('refresh-1');

    login(1);
    ack.resolve();
    await expect(refresh).rejects.toThrow();

    // The old session's token is settled against the row, not served from a memo.
    const used = recordAccessTokens();
    await callAs('stale-access', 'good-refresh');
    expect(used.at(-1)).toBe('login-access-1');
    expect(stored()).toBe('login-refresh-1');
  });

  // The first attempt fails and something forgets the user's rotation (here a
  // disconnect whose delete failed: its `finally` still forgets). The retry
  // compares the row and writes only what it compared.
  test('a retry after a forget: a login landing between the compare and the write is not written over', async () => {
    soundCloud();
    let call = 0;
    beforeWrite = async () => {
      call += 1;
      if (call === 1) {
        forgetRecentRotation(USER);
        throw poolTimeout();
      }
      if (call === 2) setRow('login-access-1', 'login-refresh-1');
    };

    await callAs('stale-access', 'good-refresh').catch(() => {});

    expect(call).toBe(2);
    expect(stored()).toBe('login-refresh-1');
    expect(writes).toEqual([]);
  });

  test('a retry after a forget, nothing else landing: the pair is saved with a conditional write', async () => {
    soundCloud();
    let call = 0;
    beforeWrite = async () => {
      call += 1;
      if (call === 1) {
        forgetRecentRotation(USER);
        throw poolTimeout();
      }
    };

    await callAs('stale-access', 'good-refresh').catch(() => {});

    expect(stored()).toBe('refresh-1');
    expect(tokenUpdateMany).toHaveBeenCalledTimes(1);
    expect(tokenUpdateMany.mock.calls[0][0].where).toEqual({ userId: USER, refresh: expect.any(String) });
  });

  test('a retry after a disconnect: the row is read as gone, and a login inserting its row next is not written over', async () => {
    soundCloud();
    let call = 0;
    beforeWrite = async () => {
      call += 1;
      if (call === 1) {
        row = null;                                   // the disconnect's delete
        forgetRecentRotation(USER);
        beforeRead = async () => { beforeRead = null; login(1); };   // lands right after the retry's read
        throw poolTimeout();
      }
    };

    await expect(callAs('stale-access', 'good-refresh')).rejects.toThrow();

    expect(call).toBe(1);                             // no second write was issued
    expect(stored()).toBe('login-refresh-1');
    expect(writes).toEqual([]);
  });

  test('a first attempt that lands but reports failure, then a forget: the row is recognised', async () => {
    soundCloud();
    let n = 0;
    beforeWrite = async () => {
      n += 1;
      if (n > 1) return undefined;
      forgetRecentRotation(USER);        // a disconnect whose delete failed still forgets
      return 'land-then-fail';
    };

    setCachedAuth(USER, { accessToken: 'stale-access', refreshToken: 'good-refresh' });

    await callAs('stale-access', 'good-refresh').catch(() => {});

    expect(stored()).toBe('refresh-1');
    expect(writes).toHaveLength(1);
    // Recognised as this save's own write, so the auth memo holding the pair
    // it replaced is dropped rather than left to serve a spent token.
    expect(getCachedAuth(USER)).toBeFalsy();
    expect(tornDown()).toBe(false);
  });

  test('a retry after a forget, and the row re-encrypted between the compare and the write: still saved', async () => {
    const sc = soundCloud();
    let n = 0;
    beforeWrite = async () => {
      n += 1;
      if (n === 1) { forgetRecentRotation(USER); throw poolTimeout(); }
      if (n === 2) setRow('stale-access', 'good-refresh', -60_000);
    };

    await callAs('stale-access', 'good-refresh').catch(() => {});

    expect(stored()).toBe('refresh-1');
    expect(sc.presented).toEqual(['good-refresh']);
    expect(tornDown()).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('no save is left being watched once it has ended', () => {
  // A watch is how a save hears about a forget. One that is never released
  // keeps an entry per user for the life of the process.
  test('after a save that worked', async () => {
    soundCloud();
    await callAs('stale-access', 'good-refresh');
    expect(persistWatchCount()).toBe(0);
  });

  test('after a save that failed and left its pair held, and after the resume that saved it', async () => {
    soundCloud();
    await holdAPair();
    expect(persistWatchCount()).toBe(0);
    await callAs('stale-access', 'good-refresh');
    expect(stored()).toBe('refresh-1');
    expect(persistWatchCount()).toBe(0);
  });

  test('after a save that was superseded, and one whose row was gone', async () => {
    const sc = soundCloud();
    await holdAPair();
    setRow('login-access-1', 'login-refresh-1');
    await callAs('stale-access', 'good-refresh').catch(() => {});
    expect(persistWatchCount()).toBe(0);

    row = null;
    sc.expired.add('login-access-1');
    await expect(callAs('login-access-1', 'login-refresh-1')).rejects.toThrow();
    expect(sc.presented).toContain('login-refresh-1');   // it did exchange, and the save found no row
    expect(persistWatchCount()).toBe(0);
  });
});

describe('the ordinary save is unchanged', () => {
  test('a refresh with nothing held and nothing forgotten is one unconditional update', async () => {
    soundCloud();

    await callAs('stale-access', 'good-refresh');

    expect(stored()).toBe('refresh-1');
    expect(tokenUpdate).toHaveBeenCalledTimes(1);
    expect(tokenUpdateMany).not.toHaveBeenCalled();
    expect(tokenFindUnique).not.toHaveBeenCalled();
  });

  test('five requests presenting a spent token while its pair is held: one save, nothing sent upstream', async () => {
    const sc = soundCloud();
    await holdAPair();
    advanceClock(61_000);
    clearAuthCache();

    const results = await Promise.allSettled([1, 2, 3, 4, 5].map(() => callAs('stale-access', 'good-refresh')));

    expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
    expect(stored()).toBe('refresh-1');
    expect(sc.presented).toEqual(['good-refresh']);
    expect(tornDown()).toBe(false);
  });
});
