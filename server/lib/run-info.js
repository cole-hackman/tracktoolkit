/**
 * Run identity for the bulk write tools, and the marker that says a write
 * request started.
 *
 * Why: an operation-log row is one HTTP request, and the chunked tools (bulk
 * unlike, like, unfollow, remove reposts) send one request per chunk, so "the
 * user unliked 2,000 tracks" is 20 rows that nothing ties together. And a row
 * is written when a request ends, so a request cut off by a deploy or a crash
 * leaves nothing at all. Both gaps are measured before the job platform
 * replaces these routes (docs/plans/job-platform/).
 *
 * - The browser makes one id when the user confirms and sends it with every
 *   chunk as `run: { id, total, index, chunks }`. All of it is optional: the
 *   Chrome extension and an older cached page send none.
 * - `markRunStart` writes one `read:run-start` row before the handler runs and
 *   gives the request its own `req` id. logOperation (lib/analytics.js) stamps
 *   `metadata.run` on the row the handler writes at the end, so a marker whose
 *   `req` has no finishing row is a request that never finished.
 *
 * The marker is an operation-log row and not a new table or a log line: the
 * row cascades with the user and is in the account export with no schema
 * change, and a SQL query can count it. Its action carries the `read:` prefix
 * because the aggregates that must not count it (tool statistics, lifetime
 * metrics, the experiment readout) already exclude that prefix. Two admin
 * views do show it, as they show every `read:` row: the daily operations
 * chart and the default Operations list.
 *
 * When the response ends and the handler wrote no finishing row, the marker
 * is annotated, because several handlers answer a failure without logging
 * (clone and from-likes among them):
 *   answered, ms, sc   the status sent, the time taken and the call summary;
 *   clientGone         the client left before an answer. The handler may
 *                      still be running, so this says only that.
 * A marker with a finishing row, or with neither annotation, needs no more:
 * the second is a request that was cut off.
 *
 * Shapes are contract C10 (docs/plans/job-platform/contracts/cutover.md).
 */
import { randomUUID } from 'node:crypto';
import { body } from 'express-validator';
import prisma from './prisma.js';
import logger from './logger.js';
import { safeError } from './safe-error.js';
import { setRunInfo } from './token-context.js';
import { takeScSummary } from './sc-call-summary.js';

export const RUN_START_ACTION = 'read:run-start';
export const RUN_INFO_VERSION = 1;

/** Planned items in one user-level run. Far above any real library. */
export const RUN_MAX_TOTAL = 1_000_000;
/** Planned requests in one run (1,000,000 items at the smallest chunk in use). */
export const RUN_MAX_CHUNKS = 100_000;

const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const RUN_KEYS = new Set(['id', 'total', 'index', 'chunks']);

function isWholeNumber(value, min, max) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * The whole `run` value, or a thrown Error naming what is wrong with it.
 * Whole-value on purpose: express-validator checks arrays element by element,
 * so `run: [{…}]` would pass a per-field chain.
 */
export function checkRunField(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('run must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!RUN_KEYS.has(key)) throw new Error('run has an unknown field');
  }
  if (typeof value.id !== 'string' || !RUN_ID_PATTERN.test(value.id)) {
    throw new Error('run.id must be 16 to 64 letters, digits, hyphens or underscores');
  }
  if (!isWholeNumber(value.total, 1, RUN_MAX_TOTAL)) {
    throw new Error('run.total must be a whole number of planned items');
  }
  if (!isWholeNumber(value.chunks, 1, RUN_MAX_CHUNKS)) {
    throw new Error('run.chunks must be a whole number of planned requests');
  }
  if (!isWholeNumber(value.index, 0, value.chunks - 1)) {
    throw new Error('run.index must be a request number below run.chunks');
  }
  if (value.chunks > value.total) {
    throw new Error('run.chunks cannot exceed run.total');
  }
  return true;
}

/** Add to a route's validator array, before handleValidationErrors. */
export const runField = body('run').optional().custom(checkRunField);

/** A warning that cannot itself reject: a console write can fail (EPIPE). */
function warn(text, err) {
  try {
    logger.warn(text, safeError(err));
  } catch { /* nothing left to tell */ }
}

/** What is stored: the four client fields when sent, plus the request id. */
function storedRun(run) {
  return {
    v: RUN_INFO_VERSION,
    req: run.req,
    ...(run.id !== undefined && { id: run.id, total: run.total, index: run.index, chunks: run.chunks }),
  };
}

/** `metadata.run` for the finishing row, and note that one was written. */
export function stampRun(run) {
  run.logged = true;
  return storedRun(run);
}

/**
 * Mount last, after the validator and the limiter, on a write route.
 * `action` is the operation-log action the handler writes when it ends.
 *
 * Never delays and never fails the request: the marker is written without
 * waiting, and a failed write is a warning.
 */
export function markRunStart(action) {
  return function runStart(req, res, next) {
    const sent = req.body?.run;
    const run = {
      req: randomUUID(),
      ...(sent && { id: sent.id, total: sent.total, index: sent.index, chunks: sent.chunks }),
      logged: false,
    };
    setRunInfo(run);

    const userId = req.user?.id;
    if (!userId) return next();
    const metadata = { run: storedRun(run), for: action };
    // Wrapped in a promise chain so that nothing about the write (a database
    // error, a missing model in a test double) can throw into the request.
    const marker = Promise.resolve()
      .then(() => (typeof prisma.operationLog?.create !== 'function' ? null : prisma.operationLog.create({
        data: {
          userId,
          soundcloudId: req.user.soundcloudId ? Number(req.user.soundcloudId) : null,
          action: RUN_START_ACTION,
          status: 'success',
          metadata,
        },
        select: { id: true },
      })))
      .catch((err) => {
        warn('[run-info] start marker not written:', err);
        return null;
      });

    const startedAt = Date.now();
    // One annotation at most, and only when no finishing row was written.
    let annotated = false;
    const annotate = (extra) => {
      if (annotated || run.logged) return;
      annotated = true;
      marker
        .then((row) => {
          if (!row?.id || run.logged) return null;
          return prisma.operationLog.update({
            where: { id: row.id },
            data: { metadata: { ...metadata, ...extra } },
          });
        })
        .catch((err) => warn('[run-info] start marker not updated:', err));
    };
    // Answered without a finishing row: a refusal (the per-user lock's 409)
    // or a failure the handler does not log. Keep what the request learned
    // from SoundCloud, which would otherwise be lost with it.
    res.on('finish', () => {
      if (run.logged) return;
      let sc = null;
      try { sc = takeScSummary(req.scMetrics); } catch { /* measurement only */ }
      annotate({ answered: res.statusCode, ms: Date.now() - startedAt, ...(sc && { sc }) });
    });
    // The client went away first: 'finish' never fires for that response.
    res.on('close', () => {
      if (!res.writableFinished) annotate({ clientGone: true });
    });
    next();
  };
}
