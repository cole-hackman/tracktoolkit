import { jest } from '@jest/globals';
import { Response } from 'node-fetch';

/**
 * Saving a held pair, and saving after a forget, is a compare-and-swap on the
 * row's `refresh` ciphertext. These drive `soundcloudClient` directly against
 * a fake `tokens` row that behaves like Postgres for the statements involved:
 *
 *   - `update` throws P2025 when the row is missing;
 *   - `updateMany` with `refresh` in its WHERE changes the row only when the
 *     stored ciphertext is byte-for-byte the one named, and reports the count;
 *   - every write stores what it was given, so a fresh `encrypt()` (random
 *     nonce) is a new ciphertext even for the same plaintext.
 *
 * Each test is one exact schedule: `beforeWrite` runs at the moment a write
 * statement reaches the database, so it can park the write, fail it, let it
 * land and then report failure, or let something else land first.
 * tests/token-lifecycle-schedules.test.js explores the schedules nobody
 * wrote down.
 */

const ORIGINAL_ENCRYPTION_KEY = process.env.ENCRYPTION_KEY;
process.env.ENCRYPTION_KEY = 'x'.repeat(32);

let row;                      // { encrypted, refresh, expiresAt } | null
const writes = [];            // every write that changed the row, in order
let beforeWrite = null;       // async hook: (kind, args, n) => void | 'land-then-fail' | throws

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
  return {};
});
const tokenUpdateMany = jest.fn(async (args) => {
  const verdict = await gate('updateMany', args);
  const matches = row && (args.where.refresh === undefined || args.where.refresh === row.refresh);
  if (matches) apply(args.data);
  if (verdict === 'land-then-fail') throw connectionReset();
  return { count: matches ? 1 : 0 };
});
const tokenFindUnique = jest.fn(async () => (row ? { ...row } : null));
const tokenDeleteMany = jest.fn(async () => { row = null; return { count: 1 }; });
const userUpdate = jest.fn().mockResolvedValue({});

jest.unstable_mockModule('../server/lib/prisma.js', () => ({
  default: {
    user: { update: userUpdate },
    token: { update: tokenUpdate, updateMany: tokenUpdateMany, findUnique: tokenFindUnique, deleteMany: tokenDeleteMany },
  },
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
  sleep: jest.fn(async () => {}),
  mapWithConcurrency: async (items, _l, fn) => Promise.all(items.map(fn)),
}));

const { encrypt, decrypt } = await import('../server/lib/crypto.js');
const { runWithTokenContext } = await import('../server/lib/token-context.js');
const { clearAuthCache } = await import('../server/lib/auth-cache.js');
const { disconnectUser } = await import('../server/lib/account-lifecycle.js');
const { soundcloudClient, clearRecentRotations, forgetRecentRotation } =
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

/** What the OAuth callback does: upsert a fresh pair, then forget. */
const login = (n = 1) => {
  setRow(`login-access-${n}`, `login-refresh-${n}`);
  forgetRecentRotation(USER);
};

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

const tornDown = () => tokenDeleteMany.mock.calls.length > 0 || userUpdate.mock.calls.length > 0;

beforeEach(() => {
  setRow('stale-access', 'good-refresh', -60_000);
  writes.length = 0;
  writeAttempts = 0;
  beforeWrite = null;
  for (const fn of [tokenUpdate, tokenUpdateMany, tokenFindUnique, tokenDeleteMany, userUpdate]) fn.mockClear();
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

describe('a slow save of a held pair', () => {
  // The schedule: a pair is held (row = good-refresh, held = refresh-1). Y
  // resumes it and its save stalls in the pool. While Y waits, the held
  // access token crosses its expiry skew, X exchanges the held refresh-1 for
  // refresh-2 and saves it. Then Y's stalled attempt times out and its retry
  // goes through.
  async function slowResumeThenNewerSave(sc) {
    await holdAPair();
    advanceClock(61_000);           // past the rotation memo
    clearAuthCache();

    const stall = deferred();
    let stalled = 0;
    beforeWrite = async (_kind, _args) => {
      // Only Y's first attempt stalls; everything after goes straight through.
      if (stalled === 0) {
        stalled = 1;
        await stall.promise;
        throw poolTimeout();
      }
    };

    const y = callAs('stale-access', 'good-refresh');
    await settle();
    expect(stalled).toBe(1);        // Y is parked inside its first save attempt

    advanceClock(61_000 + 3600_000 - 30_000);   // held access token now inside the skew
    await callAs('stale-access', 'good-refresh');
    expect(sc.presented).toEqual(['good-refresh', 'refresh-1']);
    expect(stored()).toBe('refresh-2');

    stall.resolve();
    await y.catch(() => {});
    await settle();
  }

  test('never overwrites a newer pair of the same lineage saved meanwhile', async () => {
    const sc = soundCloud();
    await slowResumeThenNewerSave(sc);

    // refresh-1 was spent by X's exchange. Writing it back strands the row.
    expect(stored()).toBe('refresh-2');
  });

  test('and so the user is still connected once the memos have expired', async () => {
    const sc = soundCloud();
    await slowResumeThenNewerSave(sc);

    advanceClock(3 * 3600_000);
    clearAuthCache();
    sc.expired.add('access-1').add('access-2');
    // The next request starts from whatever the row holds.
    const access = decrypt(row.encrypted, KEY);
    await callAs(access, stored()).catch(() => {});

    expect(tornDown()).toBe(false);
  });
});

describe('a held pair and a newer rotation whose save also failed', () => {
  // Row = good-refresh, held = refresh-1. Y resumes and its save stalls. The
  // held access token crosses the skew; X exchanges refresh-1 for refresh-2
  // and every one of X's save attempts fails, so refresh-2 is held instead.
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

  async function nextRequestAfterMemos(sc) {
    advanceClock(3 * 3600_000);
    clearAuthCache();
    sc.expired.add('access-1').add('access-2');
    const access = decrypt(row.encrypted, KEY);
    return callAs(access, stored());
  }

  test('the stalled resume landing afterwards does not drop the newer held pair', async () => {
    const sc = soundCloud();
    await newerPairHeldWhileResumeStalls(sc, { resumeSaveLands: true });

    await nextRequestAfterMemos(sc).catch(() => {});

    expect(tornDown()).toBe(false);
  });

  test('the stalled resume failing afterwards does not re-hold the older pair over the newer one', async () => {
    const sc = soundCloud();
    await newerPairHeldWhileResumeStalls(sc, { resumeSaveLands: false });

    // refresh-2 is the live token. The next request must end up on it.
    await expect(nextRequestAfterMemos(sc)).resolves.toBeDefined();
    expect(tornDown()).toBe(false);
  });
});

describe('the row changes between a resume\'s compare and its write', () => {
  // The resume reads the row, finds the spent token it expects, and writes the
  // held pair. `beforeWrite` runs when that write reaches the database: after
  // the compare, before the statement executes.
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

  test('a re-encryption of the same pair only delays the save', async () => {
    const sc = soundCloud();

    // What the key-rotation script does to a row: same tokens, new ciphertext.
    await resumeWhile(() => setRow('stale-access', 'good-refresh', -60_000));

    expect(stored()).toBe('good-refresh');
    expect(tornDown()).toBe(false);

    clearAuthCache();
    await callAs('stale-access', 'good-refresh');
    expect(stored()).toBe('refresh-1');
    expect(sc.presented.filter((t) => t === 'refresh-1')).toEqual([]);   // still the live token
    expect(tornDown()).toBe(false);
  });
});

describe('a save that lands but reports failure', () => {
  test('the retry recognises its own pair in the row instead of calling it superseded', async () => {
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

    await callAs('stale-access', 'good-refresh');

    expect(stored()).toBe('refresh-1');
    expect(writes).toHaveLength(1);
    // Saved, so no longer held: a stale presenter goes upstream, is refused,
    // and is settled against the row.
    advanceClock(2 * 61_000);
    await callAs('stale-access', 'good-refresh');
    expect(sc.presented).toEqual(['good-refresh', 'good-refresh']);
    expect(tornDown()).toBe(false);
  });
});

describe('a retry after a forget', () => {
  // The first attempt fails and something forgets the user's rotation (here a
  // disconnect whose delete failed: its `finally` still forgets). The retry
  // compares the row, finds the token it replaced, and writes. A login lands
  // between that compare and the write.
  test('a login landing between the compare and the write is not written over', async () => {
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

  test('with nothing else landing, the retry saves the pair', async () => {
    soundCloud();
    let call = 0;
    beforeWrite = async () => {
      call += 1;
      if (call === 1) {
        forgetRecentRotation(USER);
        throw poolTimeout();
      }
    };

    await callAs('stale-access', 'good-refresh');

    expect(stored()).toBe('refresh-1');
    expect(tokenUpdateMany).toHaveBeenCalledTimes(1);
    expect(tokenUpdateMany.mock.calls[0][0].where).toEqual({ userId: USER, refresh: expect.any(String) });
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

  // Still open, and pinned so it is noticed when it closes: the first save
  // attempt after an exchange does not compare the row, so a login that
  // completes while the exchange is in flight is written over by the older
  // grant's new pair. Harmless if SoundCloud keeps the older grant valid after
  // a new login (unknown); otherwise the row ends on a dead pair. Closing it
  // means reading and comparing the row before every save, or before every
  // exchange: see CLAUDE.md, Account lifecycle.
  test.failing('a login that completes during the exchange is not written over', async () => {
    const sc = soundCloud();
    sc.beforeExchange = async () => { login(1); };

    await callAs('stale-access', 'good-refresh').catch(() => {});

    expect(stored()).toBe('login-refresh-1');
  });
});
