import { jest } from '@jest/globals';

const create = jest.fn();
const update = jest.fn();
jest.unstable_mockModule('../server/lib/prisma.js', () => ({
  default: { operationLog: { create, update } },
}));

const { checkRunField, markRunStart, RUN_START_ACTION } = await import('../server/lib/run-info.js');
const { runWithTokenContext, getRunInfo, recordScCall } = await import('../server/lib/token-context.js');
const { recordScResponse } = await import('../server/lib/sc-call-summary.js');
const { logOperation } = await import('../server/lib/analytics.js');
const { fetchWithTimeout } = await import('../server/lib/soundcloud-client.js');
const {
  validateBulkUnlike, validateBulkLike, validateBulkUnfollow, validateBulkUnrepost,
  validateMergePlaylists, validateCreateFromLikes, validateClonePlaylist,
} = await import('../server/middleware/validation.js');

const RUN = { id: '0b9f6a1e-7c1d-4a55-9b1c-2f6f0e9d4a11', total: 250, index: 2, chunks: 3 };
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function runValidation(middlewares, body) {
  const req = { params: {}, query: {}, body };
  let statusCode = null;
  let payload = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(data) { payload = data; return this; },
  };
  for (const middleware of middlewares) {
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });
    if (!nextCalled) break;
  }
  return { statusCode, payload };
}

function fakeRes(statusCode = 200) {
  const listeners = {};
  return {
    statusCode,
    writableFinished: false,
    on(event, fn) { listeners[event] = fn; },
    emit(event) { listeners[event]?.(); },
  };
}

beforeEach(() => {
  create.mockReset().mockResolvedValue({ id: 'marker-1' });
  update.mockReset().mockResolvedValue({});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('checkRunField', () => {
  test('accepts a well-formed run', () => {
    expect(checkRunField(RUN)).toBe(true);
    expect(checkRunField({ id: 'a'.repeat(16), total: 1, index: 0, chunks: 1 })).toBe(true);
  });

  test.each([
    ['an array', [RUN]],
    ['a string', 'run-1'],
    ['null', null],
    ['an unknown field', { ...RUN, note: 'x' }],
    ['a missing id', { total: 1, index: 0, chunks: 1 }],
    ['a short id', { ...RUN, id: 'abc' }],
    ['an id with a path in it', { ...RUN, id: '../../../../etc/passwd-0000' }],
    ['an id that is an array', { ...RUN, id: ['0b9f6a1e-7c1d-4a55-9b1c-2f6f0e9d4a11'] }],
    ['an id that is too long', { ...RUN, id: 'a'.repeat(65) }],
    ['a total sent as a string', { ...RUN, total: '250' }],
    ['a total of zero', { ...RUN, total: 0 }],
    ['a fractional total', { ...RUN, total: 2.5 }],
    ['a total beyond the ceiling', { ...RUN, total: 1_000_001 }],
    ['a negative index', { ...RUN, index: -1 }],
    ['an index at or past chunks', { ...RUN, index: 3 }],
    ['zero chunks', { ...RUN, chunks: 0, index: 0 }],
    ['more chunks than items', { ...RUN, total: 2, chunks: 3 }],
    ['NaN', { ...RUN, total: NaN }],
  ])('refuses %s', (_name, value) => {
    expect(() => checkRunField(value)).toThrow();
  });
});

describe('the run field on the seven write routes', () => {
  const routes = [
    ['bulk-unlike', validateBulkUnlike, { trackIds: [1, 2] }],
    ['bulk-like', validateBulkLike, { trackIds: [1, 2] }],
    ['bulk-unfollow', validateBulkUnfollow, { userIds: [1, 2] }],
    ['bulk-remove-reposts', validateBulkUnrepost, { items: [{ id: 1, resourceType: 'track' }] }],
    ['merge', validateMergePlaylists, { sourcePlaylistIds: [1, 2], title: 'Merged' }],
    ['from-likes', validateCreateFromLikes, { trackIds: [1, 2], title: 'Mine' }],
    ['clone', validateClonePlaylist, { url: 'https://soundcloud.com/a/sets/b' }],
  ];

  test.each(routes)('%s: optional, so a body without it still passes', async (_name, validator, body) => {
    expect((await runValidation(validator, body)).statusCode).toBeNull();
  });

  test.each(routes)('%s: a well-formed run passes', async (_name, validator, body) => {
    expect((await runValidation(validator, { ...body, run: RUN })).statusCode).toBeNull();
  });

  test.each(routes)('%s: a malformed run is a 400 naming the field', async (_name, validator, body) => {
    const { statusCode, payload } = await runValidation(validator, { ...body, run: [RUN] });
    expect(statusCode).toBe(400);
    expect(payload.details.map((d) => d.field)).toContain('run');
  });
});

describe('markRunStart', () => {
  const user = { id: 'user-1', soundcloudId: 42 };
  const inContext = (fn) => runWithTokenContext({ userId: 'user-1' }, fn);

  test('writes a start marker, without waiting for it, and puts the run on the context', async () => {
    let release;
    create.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ id: 'marker-1' }); }));
    const next = jest.fn();
    let seen;
    await inContext(async () => {
      markRunStart('bulk-unlike')({ user, body: { run: RUN } }, fakeRes(), next);
      seen = getRunInfo();
      await settle();
    });
    expect(next).toHaveBeenCalledTimes(1); // the marker is still pending
    expect(seen).toMatchObject({ ...RUN, logged: false });
    expect(seen.req).toMatch(/^[0-9a-f-]{36}$/);
    expect(create).toHaveBeenCalledWith({
      data: {
        userId: 'user-1',
        soundcloudId: 42,
        action: RUN_START_ACTION,
        status: 'success',
        metadata: { run: { v: 1, req: seen.req, ...RUN }, for: 'bulk-unlike' },
      },
      select: { id: true },
    });
    release();
  });

  test('a client that sends no run still gets a marker with a request id', async () => {
    await inContext(async () => {
      markRunStart('from-likes')({ user, body: { trackIds: [1] } }, fakeRes(), () => {});
      await settle();
    });
    const { metadata } = create.mock.calls[0][0].data;
    expect(Object.keys(metadata.run).sort()).toEqual(['req', 'v']);
    expect(metadata.for).toBe('from-likes');
  });

  test('logOperation stamps the same run on the finishing row and the marker is left alone', async () => {
    const res = fakeRes(200);
    await inContext(async () => {
      markRunStart('bulk-unlike')({ user, body: { run: RUN } }, res, () => {});
      await logOperation({ userId: 'user-1', action: 'bulk-unlike', metadata: { total: 2 } });
      res.emit('finish');
      await settle();
    });
    const rows = create.mock.calls.map((c) => c[0].data);
    const marker = rows.find((r) => r.action === RUN_START_ACTION);
    const finish = rows.find((r) => r.action === 'bulk-unlike');
    expect(finish.metadata).toEqual({ total: 2, run: marker.metadata.run });
    expect(update).not.toHaveBeenCalled();
  });

  test('view: and read: rows are not runs', async () => {
    await inContext(async () => {
      markRunStart('bulk-unlike')({ user, body: { run: RUN } }, fakeRes(), () => {});
      await logOperation({ userId: 'user-1', action: 'read:likes' });
      await logOperation({ userId: 'user-1', action: 'view:like-manager' });
    });
    const rows = create.mock.calls.map((c) => c[0].data).filter((d) => d.action !== RUN_START_ACTION);
    expect(rows.map((r) => r.metadata)).toEqual([undefined, undefined]);
  });

  test('a request answered without a finishing row says so on its marker', async () => {
    const res = fakeRes(409);
    await inContext(async () => {
      markRunStart('bulk-unlike')({ user, body: { run: RUN } }, res, () => {});
      res.emit('finish');
      await settle();
    });
    expect(update).toHaveBeenCalledTimes(1);
    const { where, data } = update.mock.calls[0][0];
    expect(where).toEqual({ id: 'marker-1' });
    expect(data.metadata).toMatchObject({ for: 'bulk-unlike', answered: 409, ms: expect.any(Number) });
    expect(data.metadata.sc).toBeUndefined();
  });

  test('a failure answered without a finishing row keeps what SoundCloud said', async () => {
    const res = fakeRes(502);
    const scMetrics = {};
    recordScResponse(scMetrics, { url: 'https://api.soundcloud.com/playlists/1', method: 'GET', status: 429, durationMs: 80 });
    await inContext(async () => {
      markRunStart('clone')({ user, body: {}, scMetrics }, res, () => {});
      res.emit('finish');
      res.writableFinished = true;
      res.emit('close');
      await settle();
    });
    expect(update).toHaveBeenCalledTimes(1);
    const { metadata } = update.mock.calls[0][0].data;
    expect(metadata).toMatchObject({ for: 'clone', answered: 502 });
    expect(metadata.sc.by['playlists:GET'].st).toEqual({ 429: 1 });
    expect(metadata.clientGone).toBeUndefined();
  });

  test('a client that leaves before an answer is marked as gone, not as answered', async () => {
    const res = fakeRes(200);
    await inContext(async () => {
      markRunStart('clone')({ user, body: {} }, res, () => {});
      res.emit('close'); // no 'finish': the response was never fully sent
      await settle();
    });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].data.metadata).toEqual({
      run: expect.any(Object), for: 'clone', clientGone: true,
    });
  });

  test('a client that leaves while the handler goes on to log leaves the marker alone', async () => {
    const res = fakeRes(200);
    await inContext(async () => {
      markRunStart('bulk-unlike')({ user, body: {} }, res, () => {});
      await logOperation({ userId: 'user-1', action: 'bulk-unlike' });
      res.emit('close');
      await settle();
    });
    expect(update).not.toHaveBeenCalled();
  });

  test('a failing database can neither throw into the request nor reject', async () => {
    create.mockRejectedValue(new Error('db down'));
    console.warn.mockImplementation(() => { throw new Error('EPIPE'); });
    const next = jest.fn();
    const res = fakeRes(500);
    await inContext(async () => {
      expect(() => markRunStart('merge')({ user, body: {} }, res, next)).not.toThrow();
      res.emit('finish');
      await settle();
    });
    expect(next).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  test('no user, no marker', async () => {
    const next = jest.fn();
    markRunStart('merge')({ body: {} }, fakeRes(), next);
    await settle();
    expect(next).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('the call summary reaches the operation log', () => {
  const ok = (headerMap = {}, status = 200) => ({
    status,
    ok: status < 400,
    headers: { get: (name) => headerMap[name.toLowerCase()] ?? null },
  });

  test('fetchWithTimeout records each exchange and logOperation stores it once', async () => {
    global.fetch = jest.fn()
      .mockResolvedValueOnce(ok({ 'x-ratelimit-limit': '500', 'x-ratelimit-remaining': '77', 'x-ratelimit-reset': '1798000000' }))
      .mockResolvedValueOnce(ok({ 'retry-after': '2' }, 429))
      .mockRejectedValueOnce(new Error('socket hang up'));

    await runWithTokenContext({ userId: 'user-1' }, async () => {
      await fetchWithTimeout('https://api.soundcloud.com/likes/tracks/1', { method: 'DELETE' });
      await fetchWithTimeout('https://api.soundcloud.com/likes/tracks/2', { method: 'DELETE' });
      await expect(fetchWithTimeout('https://api.soundcloud.com/me/likes/tracks')).rejects.toThrow('socket hang up');
      await logOperation({ userId: 'user-1', action: 'bulk-unlike' });
      await logOperation({ userId: 'user-1', action: 'bulk-unlike' });
    });

    const [first, second] = create.mock.calls.map((c) => c[0].data.metadata);
    expect(first.sc.calls).toBe(3);
    expect(first.sc.by['likes:DELETE']).toMatchObject({
      n: 2,
      st: { 200: 1, 429: 1 },
      rl: { seen: 1, bad: 0, limit: 500, limitMax: 500, remaining: 77, reset: 1798000000 },
      ra: { n: 1, bad: 0, min: 2, max: 2 },
    });
    expect(first.sc.by['likes:GET'].st).toEqual({ 0: 1 });
    expect(second).toBeUndefined(); // the same calls are never counted twice
  });

  test('a response with no headers object, as test doubles return, is tolerated', async () => {
    global.fetch = jest.fn().mockResolvedValue({ status: 200, ok: true });
    await runWithTokenContext({ userId: 'user-1' }, async () => {
      await expect(fetchWithTimeout('https://api.soundcloud.com/me')).resolves.toMatchObject({ status: 200 });
    });
  });

  test('outside a token context nothing is recorded and nothing throws', async () => {
    expect(() => recordScCall({ url: 'https://api.soundcloud.com/me', status: 200, durationMs: 1 })).not.toThrow();
    await logOperation({ userId: 'user-1', action: 'merge' });
    expect(create.mock.calls[0][0].data.metadata).toBeUndefined();
  });
});
