import { runInTokenLane, clearTokenLanes, tokenLaneMaxWaitMs } from '../server/lib/token-lane.js';

/**
 * The lane on its own: one operation per user at a time in arrival order,
 * sharing by key, a bounded wait for callers that must not be held up for
 * ever, and inline execution for a call made from inside the user's own
 * operation while that operation is still running.
 */

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setImmediate(r));

afterEach(() => clearTokenLanes());

test('a second operation for the same user starts only when the first has settled', async () => {
  const gate = deferred();
  const order = [];
  const first = runInTokenLane('u1', async () => { order.push('first starts'); await gate.promise; order.push('first ends'); return 1; });
  const second = runInTokenLane('u1', async () => { order.push('second starts'); return 2; });
  await tick();
  expect(order).toEqual(['first starts']);

  gate.resolve();
  expect(await first).toBe(1);
  expect(await second).toBe(2);
  expect(order).toEqual(['first starts', 'first ends', 'second starts']);
});

test('operations queue in arrival order, each seeing the one before finished', async () => {
  const gates = [deferred(), deferred(), deferred()];
  const order = [];
  const all = gates.map((gate, i) => runInTokenLane('u1', async () => { order.push(`start ${i}`); await gate.promise; order.push(`end ${i}`); }));
  await tick();
  gates[2].resolve();            // out of order on purpose
  gates[1].resolve();
  await tick();
  expect(order).toEqual(['start 0']);
  gates[0].resolve();
  await Promise.all(all);
  expect(order).toEqual(['start 0', 'end 0', 'start 1', 'end 1', 'start 2', 'end 2']);
});

test('the same share key shares the running operation; another key waits', async () => {
  const gate = deferred();
  let runs = 0;
  const work = async () => { runs += 1; await gate.promise; return `run ${runs}`; };
  const a = runInTokenLane('u1', work, { shareKey: 'token-a' });
  const alsoA = runInTokenLane('u1', work, { shareKey: 'token-a' });
  const b = runInTokenLane('u1', work, { shareKey: 'token-b' });
  await tick();
  expect(runs).toBe(1);

  gate.resolve();
  expect(await a).toBe('run 1');
  expect(await alsoA).toBe('run 1');
  expect(await b).toBe('run 2');
});

test('an operation with no share key never shares, even with another keyless one', async () => {
  const gate = deferred();
  let runs = 0;
  const work = async () => { runs += 1; await gate.promise; };
  const all = [runInTokenLane('u1', work), runInTokenLane('u1', work)];
  await tick();
  expect(runs).toBe(1);
  gate.resolve();
  await Promise.all(all);
  expect(runs).toBe(2);
});

test('a failed operation rejects its own caller and does not block the next', async () => {
  const failed = runInTokenLane('u1', async () => { throw new Error('boom'); });
  const next = runInTokenLane('u1', async () => 'after');
  await expect(failed).rejects.toThrow('boom');
  expect(await next).toBe('after');
});

test('different users do not wait for each other', async () => {
  const gate = deferred();
  const parked = runInTokenLane('u1', () => gate.promise);
  expect(await runInTokenLane('u2', async () => 'u2 ran')).toBe('u2 ran');
  gate.resolve();
  await parked;
});

test('a call from inside the user\'s own operation runs inline instead of waiting for itself', async () => {
  const result = await runInTokenLane('u1', async () => {
    const inner = await runInTokenLane('u1', async () => 'inner');
    return `outer saw ${inner}`;
  });
  expect(result).toBe('outer saw inner');
});

test('a call from inside one user\'s operation still waits for another user\'s lane', async () => {
  const gate = deferred();
  const order = [];
  const other = runInTokenLane('u2', async () => { await gate.promise; order.push('u2 done'); });
  const outer = runInTokenLane('u1', async () => {
    await runInTokenLane('u2', async () => { order.push('u1 inside u2 lane'); });
  });
  await tick();
  expect(order).toEqual([]);
  gate.resolve();
  await Promise.all([other, outer]);
  expect(order).toEqual(['u2 done', 'u1 inside u2 lane']);
});

test('a bounded wait gives up and runs anyway, without disturbing the operation it gave up on', async () => {
  const gate = deferred();
  const order = [];
  const stuck = runInTokenLane('u1', async () => { await gate.promise; order.push('stuck one finished'); });
  const impatient = await runInTokenLane('u1', async () => { order.push('went ahead'); return 'done'; }, { maxWaitMs: 30 });
  expect(impatient).toBe('done');
  expect(order).toEqual(['went ahead']);

  // The stuck operation still owns the lane: a patient caller keeps waiting.
  const patient = runInTokenLane('u1', async () => { order.push('patient one ran'); });
  await tick();
  expect(order).toEqual(['went ahead']);
  gate.resolve();
  await Promise.all([stuck, patient]);
  expect(order).toEqual(['went ahead', 'stuck one finished', 'patient one ran']);
});

test('a bounded wait that is long enough waits', async () => {
  const gate = deferred();
  const order = [];
  const first = runInTokenLane('u1', async () => { await gate.promise; order.push('first'); });
  const second = runInTokenLane('u1', async () => { order.push('second'); }, { maxWaitMs: 5_000 });
  await tick();
  gate.resolve();
  await Promise.all([first, second]);
  expect(order).toEqual(['first', 'second']);
});

test('a bounded waiter keeps its place: an operation that arrived later does not overtake it', async () => {
  const gate = deferred();
  const order = [];
  const first = runInTokenLane('u1', () => gate.promise);
  const login = runInTokenLane('u1', async () => { order.push('login'); }, { maxWaitMs: 5_000 });
  const refresh = runInTokenLane('u1', async () => { order.push('refresh'); }, { shareKey: 'token-x' });
  await tick();
  gate.resolve();
  await Promise.all([first, login, refresh]);
  expect(order).toEqual(['login', 'refresh']);
});

test('an operation behind a bounded waiter that gave up waits for it, and for what it gave up on', async () => {
  const gate = deferred();
  const slow = deferred();
  const order = [];
  const stuck = runInTokenLane('u1', async () => { await gate.promise; order.push('stuck one finished'); });
  const impatient = runInTokenLane('u1', async () => { order.push('impatient started'); await slow.promise; order.push('impatient finished'); }, { maxWaitMs: 20 });
  const later = runInTokenLane('u1', async () => { order.push('later ran'); });
  await new Promise((r) => setTimeout(r, 60));
  expect(order).toEqual(['impatient started']);

  slow.resolve();
  await impatient;
  await tick();
  expect(order).toEqual(['impatient started', 'impatient finished']);   // still behind the stuck one

  gate.resolve();
  await Promise.all([stuck, later]);
  expect(order).toEqual(['impatient started', 'impatient finished', 'stuck one finished', 'later ran']);
});

test('a share key matches an operation that is still queued, not only the one running', async () => {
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

test('once an operation has settled, a continuation it left behind queues like anybody else', async () => {
  const gate = deferred();
  const order = [];
  let leaked;
  await runInTokenLane('u1', async () => {
    // Fire and forget: still carries this operation's context when it runs.
    leaked = new Promise((r) => setTimeout(r, 20)).then(() => runInTokenLane('u1', async () => { order.push('leaked'); }));
  });
  const next = runInTokenLane('u1', async () => { order.push('next started'); await gate.promise; order.push('next finished'); });
  await new Promise((r) => setTimeout(r, 60));
  expect(order).toEqual(['next started']);

  gate.resolve();
  await Promise.all([next, leaked]);
  expect(order).toEqual(['next started', 'next finished', 'leaked']);
});

test('after the lanes are cleared, an old operation settling does not open the new lane to others', async () => {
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

test('a synchronous throw rejects its own caller and frees the lane', async () => {
  await expect(runInTokenLane('u1', () => { throw new Error('boom'); })).rejects.toThrow('boom');
  expect(await runInTokenLane('u1', async () => 'next')).toBe('next');
});

describe('tokenLaneMaxWaitMs', () => {
  const original = process.env.TOKEN_LANE_MAX_WAIT_MS;
  afterEach(() => {
    if (original === undefined) delete process.env.TOKEN_LANE_MAX_WAIT_MS;
    else process.env.TOKEN_LANE_MAX_WAIT_MS = original;
  });

  test.each([
    [undefined, 15_000],
    ['', 15_000],
    ['0', 0],
    ['300', 300],
    ['-1', 15_000],
    ['soon', 15_000],
    ['Infinity', 15_000],
  ])('TOKEN_LANE_MAX_WAIT_MS=%s is %i ms', (value, expected) => {
    if (value === undefined) delete process.env.TOKEN_LANE_MAX_WAIT_MS;
    else process.env.TOKEN_LANE_MAX_WAIT_MS = value;
    expect(tokenLaneMaxWaitMs()).toBe(expected);
  });
});

test('no user id: the work just runs', async () => {
  expect(await runInTokenLane(null, async () => 'ran')).toBe('ran');
  expect(await runInTokenLane(undefined, async () => 'ran')).toBe('ran');
});
