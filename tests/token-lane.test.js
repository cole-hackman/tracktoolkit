import { runInTokenLane, clearTokenLanes, tokenLaneCount } from '../server/lib/token-lane.js';

/**
 * The lane on its own: one refresh per user at a time, in arrival order,
 * shared by key, and nothing kept once a user has no refresh left.
 */

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setImmediate(r));

afterEach(() => clearTokenLanes());

test('a second refresh for the same user starts only when the first has settled', async () => {
  const gate = deferred();
  const order = [];
  const first = runInTokenLane('u1', async () => { order.push('first started'); await gate.promise; order.push('first finished'); });
  const second = runInTokenLane('u1', async () => { order.push('second started'); });
  await tick();
  expect(order).toEqual(['first started']);
  gate.resolve();
  await Promise.all([first, second]);
  expect(order).toEqual(['first started', 'first finished', 'second started']);
});

test('refreshes run in arrival order, each seeing the ones before it finished', async () => {
  const gates = [deferred(), deferred(), deferred()];
  const order = [];
  const all = gates.map((gate, i) => runInTokenLane('u1', async () => { order.push(`start ${i}`); await gate.promise; order.push(`end ${i}`); }));
  // Released out of order: the queue does not care.
  gates[2].resolve();
  gates[1].resolve();
  await tick();
  expect(order).toEqual(['start 0']);
  gates[0].resolve();
  await Promise.all(all);
  expect(order).toEqual(['start 0', 'end 0', 'start 1', 'end 1', 'start 2', 'end 2']);
});

test('the same share key shares the running refresh; another key waits and runs for itself', async () => {
  const gate = deferred();
  let runs = 0;
  const first = runInTokenLane('u1', async () => { runs += 1; await gate.promise; return 'for token-x'; }, { shareKey: 'token-x' });
  const sharer = runInTokenLane('u1', async () => { runs += 1; return 'never runs'; }, { shareKey: 'token-x' });
  const other = runInTokenLane('u1', async () => { runs += 1; return 'for token-y'; }, { shareKey: 'token-y' });
  await tick();
  expect(runs).toBe(1);
  gate.resolve();
  expect(await Promise.all([first, sharer, other])).toEqual(['for token-x', 'for token-x', 'for token-y']);
  expect(runs).toBe(2);
});

test('a share key matches a refresh that is still queued, not only the one running', async () => {
  const gate = deferred();
  let runs = 0;
  const first = runInTokenLane('u1', () => gate.promise);
  const queued = runInTokenLane('u1', async () => { runs += 1; return 'answer'; }, { shareKey: 'token-x' });
  const sharer = runInTokenLane('u1', async () => { runs += 1; return 'never runs'; }, { shareKey: 'token-x' });
  gate.resolve();
  await first;
  expect(await Promise.all([queued, sharer])).toEqual(['answer', 'answer']);
  expect(runs).toBe(1);
});

test('a refresh with no share key never shares, even with another keyless one', async () => {
  let runs = 0;
  const results = await Promise.all([
    runInTokenLane('u1', async () => { runs += 1; return runs; }),
    runInTokenLane('u1', async () => { runs += 1; return runs; }),
  ]);
  expect(results).toEqual([1, 2]);
});

test('once settled, a key is not shared any more: the next caller runs again', async () => {
  let runs = 0;
  await runInTokenLane('u1', async () => { runs += 1; }, { shareKey: 'token-x' });
  await runInTokenLane('u1', async () => { runs += 1; }, { shareKey: 'token-x' });
  expect(runs).toBe(2);
});

test('a failed refresh rejects its own caller and does not block the next', async () => {
  const failing = runInTokenLane('u1', async () => { throw new Error('boom'); });
  const next = runInTokenLane('u1', async () => 'next ran');
  await expect(failing).rejects.toThrow('boom');
  expect(await next).toBe('next ran');
});

test('a synchronous throw rejects its own caller and frees the lane', async () => {
  await expect(runInTokenLane('u1', () => { throw new Error('boom'); })).rejects.toThrow('boom');
  expect(await runInTokenLane('u1', async () => 'next')).toBe('next');
});

test('different users do not wait for each other', async () => {
  const gate = deferred();
  const stuck = runInTokenLane('u1', () => gate.promise);
  expect(await runInTokenLane('u2', async () => 'u2 ran')).toBe('u2 ran');
  gate.resolve();
  await stuck;
});

test('nothing is kept for a user once their refreshes have settled, whether they worked or failed', async () => {
  const gate = deferred();
  const running = runInTokenLane('u1', () => gate.promise);
  const queued = runInTokenLane('u1', async () => { throw new Error('boom'); });
  const other = runInTokenLane('u2', async () => 'done');
  expect(tokenLaneCount()).toBe(2);
  await other;
  await tick();
  expect(tokenLaneCount()).toBe(1);

  gate.resolve();
  await running;
  await queued.catch(() => {});
  await tick();
  expect(tokenLaneCount()).toBe(0);
});

test('after the lanes are cleared, an old refresh settling does not open the new lane to others', async () => {
  const oldGate = deferred();
  const newGate = deferred();
  const order = [];
  const old = runInTokenLane('u1', () => oldGate.promise);
  clearTokenLanes();
  const current = runInTokenLane('u1', async () => { await newGate.promise; order.push('current finished'); });
  await tick();
  oldGate.resolve();
  await old;
  await tick();

  const next = runInTokenLane('u1', async () => { order.push('next ran'); });
  await tick();
  expect(order).toEqual([]);
  newGate.resolve();
  await Promise.all([current, next]);
  expect(order).toEqual(['current finished', 'next ran']);
});

test('no user id: the work just runs', async () => {
  expect(await runInTokenLane(null, async () => 'ran')).toBe('ran');
  expect(await runInTokenLane(undefined, async () => 'ran')).toBe('ran');
  expect(tokenLaneCount()).toBe(0);
});
