/**
 * `$transaction` for a prisma mock made of jest.fn delegates.
 *
 * An array holds calls the mock has already made (a jest.fn runs when called,
 * unlike a PrismaPromise), so this only waits for them. A callback gets the
 * mock itself as its client. Neither form is atomic: a test that is about
 * what a transaction guarantees uses fake-token-db.js instead.
 */
export const transactionOver = (getMock) => async (work) => (
  Array.isArray(work) ? Promise.all(work) : work(getMock())
);
