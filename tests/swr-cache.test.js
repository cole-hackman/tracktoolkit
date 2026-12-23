import { jest } from '@jest/globals';

const { createSwrCache } = await import('../server/lib/swr-cache.js');

function clock() {
  let t = 0;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

describe('createSwrCache', () => {
  test('serves a fresh value without calling the loader again', async () => {
    const c = clock();
    const cache = createSwrCache({ ttlMs: 100, staleMs: 1000, now: c.now });
    const loader = jest.fn().mockResolvedValue(1);
    expect(await cache.get('k', loader)).toBe(1);
    c.advance(50);
    expect(await cache.get('k', loader)).toBe(1);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  test('serves a stale value at once and refreshes it in the background', async () => {
    const c = clock();
    const cache = createSwrCache({ ttlMs: 100, staleMs: 1000, now: c.now });
    await cache.get('k', async () => 'old');
    c.advance(200);
    let release;
    const loader = jest.fn(() => new Promise((r) => { release = r; }));
    expect(await cache.get('k', loader)).toBe('old');
    expect(loader).toHaveBeenCalledTimes(1);
    release('new');
    await new Promise((r) => setImmediate(r));
    expect(await cache.get('k', loader)).toBe('new');
  });

  test('a value past staleMs is waited for', async () => {
    const c = clock();
    const cache = createSwrCache({ ttlMs: 100, staleMs: 1000, now: c.now });
    await cache.get('k', async () => 'old');
    c.advance(2000);
    expect(await cache.get('k', async () => 'new')).toBe('new');
  });

  test('concurrent misses share one load', async () => {
    const cache = createSwrCache({ ttlMs: 100 });
    const loader = jest.fn(async () => 7);
    const [a, b] = await Promise.all([cache.get('k', loader), cache.get('k', loader)]);
    expect([a, b]).toEqual([7, 7]);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  test('a failed load is not cached', async () => {
    const cache = createSwrCache({ ttlMs: 100 });
    await expect(cache.get('k', async () => { throw new Error('db down'); })).rejects.toThrow('db down');
    expect(await cache.get('k', async () => 3)).toBe(3);
  });

  test('a failed background refresh keeps the stale value', async () => {
    const c = clock();
    const cache = createSwrCache({ ttlMs: 100, staleMs: 1000, now: c.now });
    await cache.get('k', async () => 'old');
    c.advance(200);
    expect(await cache.get('k', async () => { throw new Error('x'); })).toBe('old');
    await new Promise((r) => setImmediate(r));
    expect(await cache.get('k', async () => { throw new Error('x'); })).toBe('old');
  });

  test('clear() drops values and ignores a load that was running', async () => {
    const cache = createSwrCache({ ttlMs: 1000 });
    let release;
    const pending = cache.get('k', () => new Promise((r) => { release = r; }));
    await new Promise((r) => setImmediate(r)); // the loader starts on the next tick
    cache.clear();
    release('before-write');
    expect(await pending).toBe('before-write');
    expect(await cache.get('k', async () => 'after-write')).toBe('after-write');
  });

  test('keeps at most max entries', async () => {
    const cache = createSwrCache({ ttlMs: 1000, max: 2 });
    await cache.get('a', async () => 1);
    await cache.get('b', async () => 2);
    await cache.get('c', async () => 3);
    expect(cache.size).toBe(2);
  });
});
