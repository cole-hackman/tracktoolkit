/**
 * A fake of the two rows the token lifecycle is about: one user's `users`
 * row (only `disconnectedAt` matters) and their `tokens` row.
 *
 * It behaves like Postgres through Prisma for the statements involved:
 *
 *   - a statement is lazy, like a PrismaPromise: awaited on its own it runs;
 *     handed to `$transaction([...])` it runs with the others;
 *   - a transaction, array or callback, takes effect whole or not at all,
 *     and nothing else runs in the middle of it. That is what the server's
 *     transactions rely on, and it was checked against a real Postgres: they
 *     all take the user row first, so they queue on it;
 *   - `update` throws P2025 when its row is missing; `updateMany` and
 *     `deleteMany` with `refresh` in their WHERE act only when the stored
 *     ciphertext is byte-for-byte the one named, and report the count.
 *
 * `run(kind, exec, info)` is the test's scheduler: it decides when `exec`
 * runs (and may fail it instead). A transaction goes through it once, as
 * `tx.login`, `tx.disconnect` or `tx.revoked`.
 */
const p2025 = () => Object.assign(new Error('Record to update not found.'), { code: 'P2025' });

export function createFakeTokenDb({ run = (_kind, exec) => exec(), userId = 'user-1' } = {}) {
  const state = { row: null, user: null };
  let txRunning = Promise.resolve();        // a callback transaction in progress

  const writeRow = (data) => {
    state.row = { encrypted: data.encrypted, refresh: data.refresh, expiresAt: data.expiresAt };
  };
  const rowMatches = (where) => state.row !== null
    && (where?.refresh === undefined || where.refresh === state.row.refresh);

  // What each statement does to the state. Synchronous.
  const effects = {
    'token.findUnique': () => (state.row ? { ...state.row } : null),
    'token.update': (args) => {
      if (!state.row) throw p2025();
      writeRow(args.data);
      return {};
    },
    'token.updateMany': (args) => {
      if (!rowMatches(args.where)) return { count: 0 };
      writeRow(args.data);
      return { count: 1 };
    },
    'token.upsert': (args) => {
      if (!state.user) throw Object.assign(new Error('Foreign key constraint failed'), { code: 'P2003' });
      writeRow(args.create);
      return {};
    },
    'token.deleteMany': (args) => {
      if (!rowMatches(args?.where)) return { count: 0 };
      state.row = null;
      return { count: 1 };
    },
    'user.findUnique': () => (state.user ? { ...state.user, tokens: state.row ? [{ ...state.row }] : [] } : null),
    'user.update': (args) => {
      if (!state.user) throw p2025();
      Object.assign(state.user, args.data);
      return { ...state.user };
    },
    'user.upsert': (args) => {
      if (state.user) Object.assign(state.user, args.update);
      else state.user = { id: userId, disconnectedAt: null, ...args.create };
      return { ...state.user };
    },
    'user.delete': () => {
      if (!state.user) throw p2025();
      state.user = null;
      state.row = null;
      return {};
    },
  };
  const WRITES = new Set(Object.keys(effects).filter((kind) => !kind.endsWith('findUnique')));

  const statement = (kind, args) => {
    const exec = () => effects[kind](args);
    let started = null;
    const start = () => {
      started ??= txRunning.then(() => run(kind, exec, { write: WRITES.has(kind), args }));
      return started;
    };
    return {
      kind,
      exec,
      then: (onFulfilled, onRejected) => start().then(onFulfilled, onRejected),
      catch: (onRejected) => start().catch(onRejected),
      finally: (onFinally) => start().finally(onFinally),
    };
  };
  const delegate = (model, methods) => Object.fromEntries(
    methods.map((method) => [method, (args) => statement(`${model}.${method}`, args)]),
  );
  const token = delegate('token', ['findUnique', 'update', 'updateMany', 'upsert', 'deleteMany']);
  const user = delegate('user', ['findUnique', 'update', 'upsert', 'delete']);

  const snapshot = () => ({ row: state.row && { ...state.row }, user: state.user && { ...state.user } });
  const restore = (saved) => { state.row = saved.row; state.user = saved.user; };

  function $transaction(work) {
    if (Array.isArray(work)) {
      const kind = work.some((s) => s.kind === 'token.upsert') ? 'tx.login' : 'tx.disconnect';
      const exec = () => {
        const saved = snapshot();
        try {
          return work.map((s) => s.exec());
        } catch (error) {
          restore(saved);
          throw error;
        }
      };
      return txRunning.then(() => run(kind, exec, { write: true, statements: work.map((s) => s.kind) }));
    }
    // A callback transaction: its statements take effect at once, in order,
    // and are undone together if the callback throws.
    const immediate = (model, methods) => Object.fromEntries(methods.map((method) => [
      method,
      async (args) => effects[`${model}.${method}`](args),
    ]));
    const tx = {
      token: immediate('token', ['findUnique', 'update', 'updateMany', 'upsert', 'deleteMany']),
      user: immediate('user', ['findUnique', 'update', 'upsert', 'delete']),
    };
    const exec = () => {
      const saved = snapshot();
      const done = Promise.resolve().then(() => work(tx)).catch((error) => {
        restore(saved);
        throw error;
      });
      txRunning = done.then(() => {}, () => {});
      return done;
    };
    return txRunning.then(() => run('tx.revoked', exec, { write: true }));
  }

  return { prisma: { token, user, $transaction }, state };
}
