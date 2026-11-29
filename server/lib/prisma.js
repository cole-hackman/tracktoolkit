import pkg from '@prisma/client';
const { PrismaClient } = pkg;
import logger from './logger.js';
import { sleep } from './pacing.js';

// Neon (serverless Postgres) closes idle connections — the compute can suspend
// after inactivity and the pooler drops idle clients. Prisma keeps the now-dead
// connection in its pool and the next query fails with `Error { kind: Closed }`
// (or P1001/P1017). These are transient: a retry forces a fresh connection.
const TRANSIENT_DB_ERROR_CODES = ['P1001', 'P1017']; // unreachable / server closed the connection

function isTransientConnectionError(err) {
  if (!err) return false;
  if (TRANSIENT_DB_ERROR_CODES.includes(err.code)) return true;
  const msg = String(err.message || '');
  return /kind:\s*Closed|connection closed|connection reset|terminating connection/i.test(msg);
}

const RETRY_DELAYS_MS = [100, 200];   // after the first attempt

/**
 * How long a transaction may wait for a connection, and how long it may run.
 * Prisma's defaults are 2 s and 5 s. A single statement waits the pool's own
 * `pool_timeout` (30 s in production) and has no time limit at all, so with
 * the defaults a login behind a busy pool or a short lock wait would fail
 * where the two plain statements it replaced did not.
 */
const TRANSACTION_OPTIONS = { maxWait: 30_000, timeout: 30_000 };

function createPrismaClient() {
  const base = new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['query', 'error', 'warn'] : ['error'],
  });

  return base.$extends({
    query: {
      // Retry only transient connection-level failures. App-level errors
      // (validation, unique-constraint P2002, etc.) are not transient and
      // surface immediately.
      //
      // **Never a statement that belongs to a transaction.** Run again, it
      // does not rejoin the transaction: it goes out on a fresh connection as
      // a statement of its own and commits by itself. For
      // `$transaction([stamp, delete])` that was observed on the wire as
      // BEGIN and UPDATE on a connection that then died, followed by a bare
      // UPDATE and a bare DELETE on two others, and the transaction's promise
      // resolved. `__internalParams.transaction` is how Prisma (5.22) tells an
      // extension that an operation is inside one; it is not documented, so
      // tests/routes/token-lifecycle.integration.test.js checks against a real
      // Postgres that a batch stays whole. A whole transaction is retried by
      // `$retryingTransaction` below, which does not depend on it.
      async $allOperations({ model, operation, args, query, __internalParams }) {
        if (__internalParams?.transaction) return query(args);
        for (let attempt = 0; ; attempt++) {
          try {
            return await query(args);
          } catch (err) {
            if (attempt >= RETRY_DELAYS_MS.length || !isTransientConnectionError(err)) throw err;
            const delay = RETRY_DELAYS_MS[attempt];
            logger.warn(
              `[prisma] transient DB connection error on ${model ?? 'raw'}.${operation} ` +
              `(attempt ${attempt + 1}/${RETRY_DELAYS_MS.length}); reconnecting in ${delay}ms`
            );
            await sleep(delay);
          }
        }
      },
    },
    client: {
      /**
       * Run `work(tx)` as one interactive transaction, and run the whole of it
       * again when the connection is lost.
       *
       * `work` must be safe to run twice, **including after a run that did
       * commit**: a connection lost while COMMIT is on its way is reported
       * exactly like one lost before it, so the earlier run may or may not
       * have taken effect, and anything else may have happened since. Write it
       * as "make the rows right" and have it check what it is about to change.
       *
       * It runs on the unextended client, so no statement inside it is ever
       * retried on its own, whatever the extension above can or cannot see.
       */
      async $retryingTransaction(work) {
        for (let attempt = 0; ; attempt++) {
          try {
            return await base.$transaction(work, TRANSACTION_OPTIONS);
          } catch (err) {
            if (attempt >= RETRY_DELAYS_MS.length || !isTransientConnectionError(err)) throw err;
            const delay = RETRY_DELAYS_MS[attempt];
            logger.warn(
              `[prisma] transient DB connection error in a transaction ` +
              `(attempt ${attempt + 1}/${RETRY_DELAYS_MS.length}); running it again in ${delay}ms`
            );
            await sleep(delay);
          }
        }
      },
    },
  });
}

// Prevent multiple instances of Prisma Client in development
export const prisma = globalThis.__prisma || createPrismaClient();

if (process.env.NODE_ENV !== 'production') {
  globalThis.__prisma = prisma;
}

export default prisma;
