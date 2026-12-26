/**
 * preventKeyLeakage used to serialise, parse and walk every JSON response.
 * `sanitizeResponseBody` does the same job in one pass; `sanitizeByRoundTrip`
 * is the original and stays as the definition. This file holds the two to the
 * same bytes: a secret-shaped field that the round trip removes and the fast
 * path keeps would be a leak, so every difference fails here.
 */
import { jest } from '@jest/globals';

const { sanitizeResponseBody, sanitizeByRoundTrip, preventKeyLeakage } = await import('../server/middleware/security.js');

/** What a client would receive, or which error `res.json` would throw. */
function wire(sanitize, data) {
  try {
    return JSON.stringify(sanitize(data));
  } catch (error) {
    return `throws ${error.constructor.name}`;
  }
}

/** Everything JSON can see of `data`, secrets included; null if it cannot be serialised. */
function snapshot(data) {
  try {
    return JSON.stringify(data);
  } catch {
    return null;
  }
}

function expectSameAsRoundTrip(data) {
  const before = snapshot(data);
  const expected = wire(sanitizeByRoundTrip, data);
  const actual = wire(sanitizeResponseBody, data);
  expect(actual).toBe(expected);
  // Handlers send cached objects: the body itself must be left alone.
  expect(snapshot(data)).toBe(before);
}

// mulberry32: a fixed seed, so a failure reproduces.
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SECRET_KEYS = [
  'password', 'Password', 'secret', 'secret_uri', 'secret_token', 'client_secret',
  'access_token', 'refresh_token', 'accessToken', 'TOKEN', 'tokens', 'api_key',
  'apiKey', 'API_KEY', 'privateKey', 'encryption_key', 'signingKey', 'sessionKey',
  'clientKey', 'access_key', 'session_secret', 'nextPageToken',
];
const PLAIN_KEYS = [
  'id', 'title', 'user', 'key', 'keyword', 'artist_key', 'experimentKey', 'client_id',
  'items', 'collection', 'next_href', 'created_at', 'count', '0', '7', 'toJSON',
  'constructor', 'length', 'kind', 'meta',
];

class Row {
  constructor(fields) { Object.assign(this, fields); }
}
class WithToJson {
  constructor(inner) { this.inner = inner; }
  toJSON() { return { shown: this.inner, api_key: 'from toJSON' }; }
}

function makeValue(rand, depth) {
  const roll = rand();
  if (depth <= 0 || roll < 0.34) return makeLeaf(rand);
  if (roll < 0.58) return makeArray(rand, depth);
  if (roll < 0.94) return makeObject(rand, depth);
  return makeOdd(rand, depth);
}

function makeLeaf(rand) {
  const leaves = [
    'text', '', 0, -0, 1.5, 42, NaN, Infinity, true, false, null, undefined,
    () => {}, Symbol('s'), new Date(1766620800000), new Date(NaN), 'p@ss',
  ];
  return leaves[Math.floor(rand() * leaves.length)];
}

function makeArray(rand, depth) {
  const array = [];
  const length = Math.floor(rand() * 5);
  for (let i = 0; i < length; i += 1) array.push(makeValue(rand, depth - 1));
  if (rand() < 0.05) array[length + 2] = makeValue(rand, depth - 1); // a hole
  return array;
}

function makeObject(rand, depth) {
  const object = rand() < 0.08 ? Object.create(null) : {};
  const size = Math.floor(rand() * 6);
  for (let i = 0; i < size; i += 1) {
    const pool = rand() < 0.3 ? SECRET_KEYS : PLAIN_KEYS;
    const key = pool[Math.floor(rand() * pool.length)];
    // A plain-data `toJSON` field is serialised as a field; a function is a hook.
    object[key] = key === 'toJSON' && rand() < 0.5 ? 'not a function' : makeValue(rand, depth - 1);
  }
  return object;
}

function makeOdd(rand, depth) {
  const inner = makeValue(rand, depth - 1);
  const odd = [
    () => new Row({ id: 1, access_token: 'x', nested: inner }),
    () => new WithToJson(inner),
    () => new Map([['api_key', inner]]),
    () => new Set([inner]),
    () => Buffer.from('secret'),
    () => new String('boxed'),
    () => new Number(3),
    () => 10n,
    () => ({ token: 10n }),
    () => ({ password: { deep: 10n } }),
    () => ({ a: inner, toJSON() { return { secret: 1, kept: inner }; } }),
    () => JSON.parse('{"__proto__": {"api_key": 1}, "kept": 2}'),
    () => { const loop = { id: 1, child: inner }; loop.self = loop; return loop; },
    () => { const loop = { secret: {} }; loop.secret.back = loop; return loop; },
    () => { const shared = { password: 'p', ok: inner }; return [shared, shared, { again: shared }]; },
    () => Object.assign([1, 2], { token: 'on an array' }),
    () => { class List extends Array {} return List.from([{ token: 1 }]); },
    () => Object.defineProperty({ shown: 1 }, 'secretToken', { value: 's-abc', enumerable: false }),
    () => Object.defineProperty({}, 'api_key', { get: () => 'from a getter', enumerable: true }),
    () => ({ shown: Object.assign(() => {}, { toJSON: () => ({ token: 't', id: 1 }) }) }),
    () => [Object.assign(() => {}, { toJSON: () => ({ api_key: 'k' }) })],
    () => ({ token: Object.assign(() => {}, { toJSON: () => { throw new TypeError('no'); } }) }),
    () => ({ tokens: [{ encrypted: inner }], id: 1 }),
    () => ({ at: Object.assign(new Date(0), { toJSON: () => ({ token: 't', id: 1 }) }) }),
    () => ({ at: Object.assign(new Date(0), { toISOString: () => ({ api_key: 'k', id: 1 }) }) }),
    () => { class Stamp extends Date { toISOString() { return { secret: 's', id: 1 }; } } return [new Stamp(0)]; },
    () => ({ list: Object.assign([{ id: 1 }], { toJSON: () => ({ token: 't', kept: inner }) }) }),
    () => { const list = [{ token: 1, kept: inner }]; list.constructor = { [Symbol.species]: function Other() { return {}; } }; return { list }; },
    () => ({ n: typeof JSON.rawJSON === 'function' ? JSON.rawJSON('12345678901234567890') : 1, password: 'p' }),
    () => Object.defineProperty({ id: 1 }, 'broken', { get: () => { throw new TypeError('getter'); }, enumerable: true }),
    () => new Proxy({ id: 1, access_token: 'a', nested: inner }, {}),
    () => Object.freeze({ id: 1, refresh_token: 'r', nested: Object.freeze({ secret: 's', ok: 1 }) }),
    () => Object.assign(Object.setPrototypeOf(Object(true), null), { password: 'p' }),
    () => ({ flag: Object.assign(Object.setPrototypeOf(new String('x'), Object.prototype), { token: 't' }) }),
    () => ({ id: 1, password: 'p', [Symbol('s')]: { token: 't' } }),
    () => [10n, { count: 10n }],
  ];
  return odd[Math.floor(rand() * odd.length)]();
}

describe('sanitizeResponseBody against the round trip', () => {
  test('gives the same bytes for 1,500 generated bodies', () => {
    const rand = prng(20261225);
    for (let i = 0; i < 1500; i += 1) {
      const body = rand() < 0.5 ? makeObject(rand, 5) : makeArray(rand, 5);
      expectSameAsRoundTrip(body);
    }
  });

  test('and with BigInt serialised as a number, as server/index.js sets it', () => {
    const had = Object.getOwnPropertyDescriptor(BigInt.prototype, 'toJSON');
    // eslint-disable-next-line no-extend-native
    BigInt.prototype.toJSON = function toJSON() { return Number(this); };
    try {
      expect(wire(sanitizeResponseBody, { count: 10n, token: 11n })).toBe('{"count":10}');
      expect(wire(sanitizeResponseBody, { rows: [{ targetId: 10n, title: 't' }] })).toBe('{"rows":[{"targetId":10,"title":"t"}]}');
      const rand = prng(1225);
      for (let i = 0; i < 500; i += 1) {
        const body = rand() < 0.5 ? makeObject(rand, 5) : makeArray(rand, 5);
        expectSameAsRoundTrip(body);
      }
    } finally {
      if (had) Object.defineProperty(BigInt.prototype, 'toJSON', had);
      else delete BigInt.prototype.toJSON;
    }
  });

  test('gives the same bytes for a likes-shaped response', () => {
    const track = (n) => ({
      id: n,
      title: `Track ${n}`,
      secret_uri: `https://api.soundcloud.com/tracks/${n}?secret_token=s-abc`,
      secret_token: null,
      duration: 1000 * n,
      user: { id: n, username: `user${n}`, avatar_url: 'https://i1.sndcdn.com/a.jpg' },
      publisher_metadata: { id: n, artist: 'A', contains_music: true },
      key: 'kept',
    });
    const body = { collection: Array.from({ length: 300 }, (_, n) => track(n)), next_href: null, total: 300 };
    expectSameAsRoundTrip(body);
    const sent = sanitizeResponseBody(body);
    expect(sent.collection[0].secret_uri).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain('secret');
    expect(sent.collection[0].key).toBe('kept');
  });

  test('hands Express its own copy, never the handler\'s objects', () => {
    const body = { rows: [{ id: 1, key: 'k', at: new Date(0), user: { id: 2 } }], keyword: 'house', next: null };
    const sent = sanitizeResponseBody(body);
    expect(sent).toEqual({ rows: [{ id: 1, key: 'k', at: '1970-01-01T00:00:00.000Z', user: { id: 2 } }], keyword: 'house', next: null });
    expect(sent).not.toBe(body);
    expect(sent.rows).not.toBe(body.rows);
    expect(sent.rows[0]).not.toBe(body.rows[0]);
    expect(sent.rows[0].user).not.toBe(body.rows[0].user);
  });

  test('serialises a value that changes between reads as the one it checked', () => {
    let reads = 0;
    const body = { get row() { reads += 1; return reads === 1 ? { id: 1 } : { token: 'second read' }; } };
    expect(JSON.stringify(sanitizeResponseBody(body))).toBe('{"row":{"id":1}}');
    expect(reads).toBe(1);

    const rows = [{ id: 1, password: 'p' }];
    rows.slice = () => rows;
    expect(JSON.stringify(sanitizeResponseBody({ rows }))).toBe('{"rows":[{"id":1}]}');
    expect(rows[0].password).toBe('p');

    // A hook that appears on the second look: a toJSON getter, a function's
    // toJSON, a Date's toISOString. Each is asked once.
    const flipping = (first, later) => { let asked = 0; return () => (asked++ ? later : first); };
    const leak = () => ({ token: 'second read' });
    const hooked = Object.defineProperty({ a: 1 }, 'toJSON', { get: flipping(undefined, leak), enumerable: true });
    // Seen as a function on the second look, so this one goes the long way,
    // which asks again and strips what the hook returns.
    expect(JSON.stringify(sanitizeResponseBody(hooked))).toBe('{}');
    const fn = Object.defineProperty(() => {}, 'toJSON', { get: flipping(undefined, leak) });
    expect(JSON.stringify(sanitizeResponseBody({ f: fn, ok: 1 }))).toBe('{"ok":1}');
    const inList = Object.defineProperty(() => {}, 'toJSON', { get: flipping(undefined, leak) });
    expect(JSON.stringify(sanitizeResponseBody([inList, 1]))).toBe('[null,1]');
    const date = Object.defineProperty(new Date(0), 'toISOString', { get: flipping(Date.prototype.toISOString, leak) });
    expect(JSON.stringify(sanitizeResponseBody({ d: date }))).toBe('{"d":"1970-01-01T00:00:00.000Z"}');
  });

  test('plain bodies, BigInt and Date rows included, never take the round trip', () => {
    const had = Object.getOwnPropertyDescriptor(BigInt.prototype, 'toJSON');
    // eslint-disable-next-line no-extend-native
    BigInt.prototype.toJSON = function toJSON() { return Number(this); };
    const parse = jest.spyOn(JSON, 'parse');
    try {
      const body = {
        rows: [{ id: 'r1', targetId: 10n, createdAt: new Date(0), secret_uri: null, user: { id: 2, tags: ['a', 10n] } }],
        total: 1,
        next: null,
      };
      expect(JSON.stringify(sanitizeResponseBody(body))).toBe(
        '{"rows":[{"id":"r1","targetId":10,"createdAt":"1970-01-01T00:00:00.000Z","user":{"id":2,"tags":["a",10]}}],"total":1,"next":null}',
      );
      expect(parse).not.toHaveBeenCalled();
      // A hook that answers with an object is not a plain value: the long way.
      BigInt.prototype.toJSON = function toJSON() { return { token: 't', n: Number(this) }; };
      expectSameAsRoundTrip({ count: 10n, list: [11n] });
      expect(JSON.stringify(sanitizeResponseBody({ count: 10n, list: [11n] }))).toBe('{"count":{"n":10},"list":[{"n":11}]}');
    } finally {
      parse.mockRestore();
      if (had) Object.defineProperty(BigInt.prototype, 'toJSON', had);
      else delete BigInt.prototype.toJSON;
    }
  });

  test('reads an array length the way JSON.stringify does', () => {
    for (const length of ['0', '2', 'token', undefined, null, -1, 1.5, NaN, true, 1n, 2 ** 32, Infinity]) {
      const odd = new Proxy([{ token: 't', id: 1 }, { id: 2 }, { id: 3 }], {
        get: (target, name, receiver) => (name === 'length' ? length : Reflect.get(target, name, receiver)),
      });
      expectSameAsRoundTrip({ rows: odd });
    }
  });

  test('removes a secret from a value that defines toJSON', () => {
    const body = { row: new WithToJson({ password: 'p', id: 1 }) };
    expectSameAsRoundTrip(body);
    expect(JSON.parse(JSON.stringify(sanitizeResponseBody(body)))).toEqual({ row: { shown: { id: 1 } } });
  });

  test('removes a secret from a class instance, a Map sibling and a null-prototype object', () => {
    const bare = Object.assign(Object.create(null), { refresh_token: 'r', id: 2 });
    const body = { row: new Row({ id: 1, access_token: 'a' }), map: new Map([['token', 1]]), bare };
    expectSameAsRoundTrip(body);
    expect(JSON.parse(JSON.stringify(sanitizeResponseBody(body)))).toEqual({ row: { id: 1 }, map: {}, bare: { id: 2 } });
  });

  test('throws for a body the round trip cannot serialise', () => {
    const loop = { id: 1 };
    loop.self = loop;
    for (const body of [loop, { count: 10n }, { token: 10n }, { password: { n: 10n } }, { secret: [loop] }]) {
      expect(wire(sanitizeByRoundTrip, body)).toBe('throws TypeError');
      expectSameAsRoundTrip(body);
    }
  });

  test('removes a secret below the depth the fast path walks', () => {
    for (const depth of [60, 63, 64, 65, 66, 80, 300]) {
      const body = {};
      let at = body;
      for (let i = 0; i < depth; i += 1) {
        at.next = i % 2 ? [{}] : {};
        at = i % 2 ? at.next[0] : at.next;
      }
      at.access_token = 'deep';
      at.kept = depth;
      expectSameAsRoundTrip(body);
      expect(wire(sanitizeResponseBody, body)).not.toContain('deep');
      expect(wire(sanitizeResponseBody, body)).toContain(`"kept":${depth}`);
    }
  });

  test('a function json replacer sends the body the long way', () => {
    const body = { id: 1, token: 't', nested: { api_key: 'k', ok: true } };
    let sent;
    const res = {
      app: { get: (name) => (name === 'json replacer' ? (key, value) => value : undefined) },
      json: (payload) => { sent = payload; return res; },
    };
    preventKeyLeakage({}, res, () => {});
    res.json(body);
    expect(Object.keys(sent)).toEqual(['id', 'nested']);
    expect(Object.keys(sent.nested)).toEqual(['ok']);
  });

  test('the middleware sends what the round trip would', () => {
    const body = { user: { id: 'u1', access_token: 'h', profile: { apiKey: 'b', name: 'n' } }, list: [{ secret: 1 }, { ok: 2 }] };
    let sent;
    const res = { json: (payload) => { sent = payload; return res; } };
    preventKeyLeakage({}, res, () => {});
    res.json(body);
    expect(JSON.stringify(sent)).toBe(JSON.stringify(sanitizeByRoundTrip(body)));
    expect(sent).toEqual({ user: { id: 'u1', profile: { name: 'n' } }, list: [{}, { ok: 2 }] });
    expect(body.user.access_token).toBe('h');
  });

  // Last: it fills the per-name cache for the rest of this file.
  test('still removes secrets it has never seen once the name cache is full', () => {
    // Only short names without digits are remembered, so fill it with those.
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    const wide = {};
    for (let i = 0; i < 6000; i += 1) {
      wide[`field_${letters[i % 26]}${letters[Math.floor(i / 26) % 26]}${letters[Math.floor(i / 676) % 26]}`] = i;
    }
    expectSameAsRoundTrip(wide);
    for (let i = 0; i < 50; i += 1) {
      const tail = `${letters[i % 26]}${letters[Math.floor(i / 26)]}`;
      const long = `a_name_longer_than_forty_characters_holding_a_token_${tail}`;
      const body = {
        [`fresh_token_${tail}`]: 'leak',
        [`freshApiKey${tail}`]: 'leak',
        [`numbered_secret_${i}`]: 'leak',
        [long]: 'leak',
        [`plain_${tail}`]: [{ [`deep_secret_${tail}`]: 'leak', ok: i }],
      };
      expectSameAsRoundTrip(body);
      expect(wire(sanitizeResponseBody, body)).toBe(`{"plain_${tail}":[{"ok":${i}}]}`);
    }
  });
});
