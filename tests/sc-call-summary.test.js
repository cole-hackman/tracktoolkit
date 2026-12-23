import {
  endpointClass,
  recordScResponse,
  recordScRetry,
  takeScSummary,
  SC_LATENCY_EDGES_MS,
} from '../server/lib/sc-call-summary.js';

const API = 'https://api.soundcloud.com';
const headers = (map) => ({ get: (name) => (name.toLowerCase() in map ? map[name.toLowerCase()] : null) });
const record = (metrics, over = {}) => recordScResponse(metrics, {
  url: `${API}/likes/tracks/123`,
  method: 'DELETE',
  status: 200,
  durationMs: 120,
  ...over,
});

describe('endpointClass', () => {
  test.each([
    [`${API}/likes/tracks/5`, 'likes'],
    [`${API}/me/likes/tracks?limit=200`, 'likes'],
    [`${API}/me/favorites?limit=200`, 'likes'],
    [`${API}/users/9/likes/tracks`, 'likes'],
    [`${API}/me/likes/playlists`, 'likes'],
    [`${API}/reposts/tracks/5`, 'reposts'],
    [`${API}/me/followings/7`, 'followings'],
    [`${API}/users/7/followers`, 'followings'],
    [`${API}/playlists/1?show_tracks=true&secret_token=s-abc`, 'playlists'],
    [`${API}/tracks?ids=1,2`, 'tracks'],
    [`${API}/me`, 'other'],
    ['https://secure.soundcloud.com/oauth/token', 'auth'],
    [`${API}/sign-out`, 'auth'],
    ['not a url', 'other'],
    [undefined, 'other'],
  ])('%s is %s', (url, expected) => {
    expect(endpointClass(url)).toBe(expected);
  });
});

describe('recordScResponse', () => {
  test('counts by class, method and status, and buckets latency', () => {
    const metrics = {};
    record(metrics, { durationMs: 50 });
    record(metrics, { durationMs: 51 });
    record(metrics, { status: 429, durationMs: 99999 });
    record(metrics, { url: `${API}/me/likes/tracks`, method: 'get', durationMs: 700 });

    const summary = takeScSummary(metrics);
    expect(summary.v).toBe(1);
    expect(summary.calls).toBe(4);
    expect(Object.keys(summary.by).sort()).toEqual(['likes:DELETE', 'likes:GET']);
    const del = summary.by['likes:DELETE'];
    expect(del.n).toBe(3);
    expect(del.st).toEqual({ 200: 2, 429: 1 });
    expect(del.lat).toHaveLength(SC_LATENCY_EDGES_MS.length + 1);
    expect(del.lat[0]).toBe(1); // <= 50 ms
    expect(del.lat[1]).toBe(1); // <= 100 ms
    expect(del.lat[SC_LATENCY_EDGES_MS.length]).toBe(1); // slower than the last edge
    expect(summary.by['likes:GET'].lat[4]).toBe(1); // <= 800 ms
  });

  test('reads the rate-limit headers and keeps the observation closest to empty', () => {
    const metrics = {};
    record(metrics, { headers: headers({ 'x-ratelimit-limit': '500', 'x-ratelimit-remaining': '40', 'x-ratelimit-reset': '1798000000' }) });
    record(metrics, { headers: headers({ 'x-ratelimit-limit': '500', 'x-ratelimit-remaining': '12', 'x-ratelimit-reset': '1798000600' }) });
    record(metrics, { headers: headers({ 'x-ratelimit-limit': '15000', 'x-ratelimit-remaining': '14000', 'x-ratelimit-reset': '1798009999' }) });

    const { rl } = takeScSummary(metrics).by['likes:DELETE'];
    expect(rl).toEqual({ seen: 3, bad: 0, limit: 500, limitMax: 15000, remaining: 12, reset: 1798000600 });
  });

  test('a remaining of zero is a real value: the window is empty', () => {
    const metrics = {};
    record(metrics, { status: 429, headers: headers({ 'x-ratelimit-limit': '500', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1798000000' }) });
    expect(takeScSummary(metrics).by['likes:DELETE'].rl).toMatchObject({ seen: 1, bad: 0, remaining: 0, limit: 500 });
  });

  test.each([
    ['a limit of -1', { 'x-ratelimit-limit': '-1', 'x-ratelimit-remaining': '-1', 'x-ratelimit-reset': '-1' }],
    ['a limit of 0', { 'x-ratelimit-limit': '0', 'x-ratelimit-remaining': '0' }],
    ['text', { 'x-ratelimit-limit': 'unlimited', 'x-ratelimit-remaining': 'many' }],
    ['a missing limit', { 'x-ratelimit-remaining': '10' }],
    ['a missing remaining', { 'x-ratelimit-limit': '500' }],
    ['a remaining above the limit', { 'x-ratelimit-limit': '500', 'x-ratelimit-remaining': '501' }],
    ['a negative remaining', { 'x-ratelimit-limit': '500', 'x-ratelimit-remaining': '-1' }],
    ['a decimal', { 'x-ratelimit-limit': '500.5', 'x-ratelimit-remaining': '1e3' }],
    ['a number too long to be a count', { 'x-ratelimit-limit': '9'.repeat(40), 'x-ratelimit-remaining': '1' }],
  ])('%s is counted as bad and not used', (_name, map) => {
    const metrics = {};
    record(metrics, { headers: headers(map) });
    const entry = takeScSummary(metrics).by['likes:DELETE'];
    expect(entry.rl).toEqual({ seen: 1, bad: 1 });
    expect(entry.n).toBe(1);
  });

  test('a nonsense reset is dropped while limit and remaining are kept', () => {
    const metrics = {};
    record(metrics, { headers: headers({ 'x-ratelimit-limit': '500', 'x-ratelimit-remaining': '3', 'x-ratelimit-reset': '-1' }) });
    expect(takeScSummary(metrics).by['likes:DELETE'].rl).toEqual({ seen: 1, bad: 0, limit: 500, limitMax: 500, remaining: 3 });
  });

  test('no rate-limit headers at all leaves no rl entry', () => {
    const metrics = {};
    record(metrics, { headers: headers({}) });
    record(metrics); // no headers object
    expect(takeScSummary(metrics).by['likes:DELETE'].rl).toBeUndefined();
  });

  test('Retry-After as seconds and as a date; nonsense is counted, not kept', () => {
    const metrics = {};
    const now = Date.parse('2026-12-22T12:00:00Z');
    record(metrics, { status: 429, now, headers: headers({ 'retry-after': '30' }) });
    record(metrics, { status: 429, now, headers: headers({ 'retry-after': 'Tue, 22 Dec 2026 12:02:00 GMT' }) });
    record(metrics, { status: 429, now, headers: headers({ 'retry-after': '-5' }) });
    record(metrics, { status: 429, now, headers: headers({ 'retry-after': 'soon' }) });
    record(metrics, { status: 429, now, headers: headers({ 'retry-after': '99999999' }) });
    expect(takeScSummary(metrics).by['likes:DELETE'].ra).toEqual({ n: 2, bad: 3, min: 30, max: 120 });
  });

  test('no response is status 0, and a timeout is counted as one', () => {
    const metrics = {};
    record(metrics, { status: 0, timedOut: true, durationMs: 30000 });
    record(metrics, { status: 0 });
    record(metrics, { status: 'weird' });
    const entry = takeScSummary(metrics).by['likes:DELETE'];
    expect(entry.st).toEqual({ 0: 3 });
    expect(entry.to).toBe(1);
  });

  test('tolerates headers that throw and odd inputs', () => {
    const metrics = {};
    expect(() => record(metrics, { headers: { get() { throw new Error('boom'); } } })).not.toThrow();
    expect(() => record(metrics, { durationMs: NaN, method: 'PROPFIND', url: null })).not.toThrow();
    expect(() => recordScResponse(null, {})).not.toThrow();
    expect(() => recordScResponse(metrics, null)).not.toThrow();
    const summary = takeScSummary(metrics);
    expect(summary.by['other:OTHER'].n).toBe(1);
  });

  test('stores numbers only: no URL, id or secret token survives', () => {
    const metrics = {};
    record(metrics, {
      url: `${API}/playlists/987654321?secret_token=s-SECRETVALUE`,
      method: 'GET',
      headers: headers({ 'x-ratelimit-limit': '500', 'x-ratelimit-remaining': '9', 'x-ratelimit-reset': '1798000000', authorization: 'OAuth TOKENVALUE' }),
    });
    const text = JSON.stringify(takeScSummary(metrics));
    expect(text).not.toMatch(/987654321|SECRETVALUE|TOKENVALUE|soundcloud\.com|http/);
    const leaves = [];
    const walk = (v) => (v && typeof v === 'object' ? Object.values(v).forEach(walk) : leaves.push(v));
    walk(JSON.parse(text));
    expect(leaves.every((v) => typeof v === 'number')).toBe(true);
  });

  test('the number of class:method keys is capped', () => {
    const metrics = { sc: { calls: 0, r429: 0, gateway: 0, by: {} } };
    for (let i = 0; i < 24; i += 1) metrics.sc.by[`k${i}`] = { n: 1, st: {}, lat: [] };
    record(metrics);
    const summary = takeScSummary(metrics);
    expect(summary.calls).toBe(1);
    expect(summary.by['likes:DELETE']).toBeUndefined();
  });
});

describe('retries and taking the summary', () => {
  test('retries are counted by kind', () => {
    const metrics = {};
    recordScRetry(metrics, '429');
    recordScRetry(metrics, '429');
    recordScRetry(metrics, 'gateway');
    recordScRetry(metrics, 'something else');
    record(metrics);
    expect(takeScSummary(metrics).retries).toEqual({ r429: 2, gateway: 1 });
  });

  test('null when nothing was called, and taking starts a new summary', () => {
    const metrics = { scCalls: 7 };
    expect(takeScSummary(metrics)).toBeNull();
    expect(takeScSummary(undefined)).toBeNull();
    record(metrics);
    expect(takeScSummary(metrics).calls).toBe(1);
    expect(takeScSummary(metrics)).toBeNull();
    record(metrics);
    expect(takeScSummary(metrics).calls).toBe(1);
    expect(metrics.scCalls).toBe(7); // the round-trip counter is someone else's
  });
});
