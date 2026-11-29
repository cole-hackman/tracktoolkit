/**
 * A fake of the two rows the token lifecycle is about: one user's `users`
 * row (only `disconnectedAt` matters) and their `tokens` row.
 *
 * It behaves like Postgres through Prisma for the statements involved:
 *
 *   - `update` throws P2025 when its row is missing; `updateMany` and
 *     `deleteMany` act only on a row matching every field of their WHERE
 *     (`id`, `refresh`), and report the count;
 *   - `token.create` gives the row a new `id` every time;
 *   - `$retryingTransaction(work)` runs `work(tx)` with every statement taking
 *     effect at once, undoes all of them if `work` or the commit fails, lets
 *     nothing else run while it is open (the server's transactions all write
 *     the user row first, so on a real Postgres they queue on its lock), and
 *     runs `work` again after a lost connection, as prisma.js does. A commit
 *     can be made to land and still report a lost connection.
 *
 * What it cannot show is whether the real statements, on a real Postgres,
 * add up to that. routes/token-lifecycle.integration.test.js does.
 *
 * `run(kind, exec, info)` is the test's scheduler: it decides when `exec`
 * runs, and may fail it instead. Statements inside a transaction arrive as
 * `tx:user.update` and so on, its commit as `tx:commit`, and the pause
 * before it is run again as `tx:retry`.
 */
const p2025 = () => Object.assign(new Error('Record to update not found.'), { code: 'P2025' });
const isLostConnection = (error) => error?.code === 'P1017' || error?.code === 'P1001';

export function createFakeTokenDb({ run = (_kind, exec) => exec(), userId = 'user-1' } = {}) {
  // `uncommitted`: a transaction is open, so the rows show its work so far.
  const state = { row: null, user: null, uncommitted: false };
  let rowIds = 0;
  let txOpen = Promise.resolve();          // settles when no transaction is open

  const writeRow = (data) => {
    state.row = { ...state.row, encrypted: data.encrypted, refresh: data.refresh, expiresAt: data.expiresAt };
  };
  const rowMatches = (where) => state.row !== null
    && (where?.refresh === undefined || where.refresh === state.row.refresh)
    && (where?.id === undefined || where.id === state.row.id);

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
    'token.create': (args) => {
      if (!state.user) throw Object.assign(new Error('Foreign key constraint failed'), { code: 'P2003' });
      if (state.row) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      rowIds += 1;
      state.row = { id: `token-row-${rowIds}`, userId: state.user.id };
      writeRow(args.data);
      return { ...state.row };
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
  const MODELS = { token: ['findUnique', 'update', 'updateMany', 'create', 'deleteMany'], user: ['findUnique', 'update', 'upsert', 'delete'] };
  const isWrite = (kind) => !kind.endsWith('findUnique');

  /**
   * Delegates whose statements run through `run` under `prefix`. A statement
   * outside a transaction takes effect only while none is open, however long
   * ago the scheduler was asked to run it: on a real Postgres it would be
   * waiting for the transaction's locks, and it must not be undone with it.
   */
  const delegates = (prefix, inTransaction) => Object.fromEntries(Object.entries(MODELS).map(([model, methods]) => [
    model,
    Object.fromEntries(methods.map((method) => [method, (args) => {
      const kind = `${model}.${method}`;
      const effect = () => effects[kind](args);
      const exec = inTransaction ? effect : async () => {
        while (state.uncommitted) await txOpen;
        return effect();
      };
      return Promise.resolve().then(() => run(`${prefix}${kind}`, exec, { write: isWrite(kind), args }));
    }])),
  ]));

  async function transactionOnce(work) {
    const before = txOpen;
    let close;
    txOpen = new Promise((resolve) => { close = resolve; });
    await before;
    state.uncommitted = true;
    const saved = { row: state.row && { ...state.row }, user: state.user && { ...state.user } };
    const undo = () => { state.row = saved.row; state.user = saved.user; };
    // A commit that lands and is then reported lost keeps its effect.
    let committed = false;
    try {
      const result = await work(delegates('tx:', true));
      await run('tx:commit', () => { committed = true; }, { write: true });
      return result;
    } catch (error) {
      if (!committed) undo();
      throw error;
    } finally {
      state.uncommitted = false;
      close();
    }
  }

  async function $retryingTransaction(work) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await transactionOnce(work);
      } catch (error) {
        if (attempt >= 2 || !isLostConnection(error)) throw error;
        // The pause before the next run: anything can happen in it.
        await run('tx:retry', () => {}, { write: false });
      }
    }
  }

  return { prisma: { ...delegates('', false), $retryingTransaction }, state };
}
