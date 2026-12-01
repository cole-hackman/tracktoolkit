/**
 * `$retryingTransaction` (and `$transaction`) for a prisma mock made of
 * jest.fn delegates: the callback gets the mock itself as its client.
 *
 * Not atomic, and it does not undo anything when the callback throws. A test
 * that is about what a transaction guarantees uses fake-token-db.js, and one
 * that is about what Postgres does with it uses a real database
 * (routes/token-lifecycle.integration.test.js).
 */
export const transactionOver = (getMock) => async (work) => (
  Array.isArray(work) ? Promise.all(work) : work(getMock())
);
