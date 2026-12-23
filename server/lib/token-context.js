import { AsyncLocalStorage } from 'node:async_hooks';
import { recordScResponse, recordScRetry, takeScSummary } from './sc-call-summary.js';

const tokenContext = new AsyncLocalStorage();

export function runWithTokenContext(context, callback) {
  // The metrics bag counts SoundCloud round trips without threading a counter
  // through every client method. Callers pass in the bag they own (the request
  // timing middleware hangs one off `req`, so it can be read from a 'finish'
  // listener registered before this context exists); otherwise we make one.
  const metrics = context?.metrics ?? { scCalls: 0 };
  return tokenContext.run({ ...context, metrics }, callback);
}

export function getTokenContext() {
  return tokenContext.getStore() || null;
}

/** Count one SoundCloud round trip against the current request, if there is one. */
export function countScCall() {
  const store = tokenContext.getStore();
  if (store?.metrics) store.metrics.scCalls += 1;
}

/** SoundCloud round trips made so far by the current request (0 when unscoped). */
export function getScCallCount() {
  return tokenContext.getStore()?.metrics?.scCalls ?? 0;
}

/** A fresh metrics bag for a caller that owns the request lifetime. */
export function createScMetrics() {
  return { scCalls: 0 };
}

/**
 * Record one SoundCloud exchange (status, latency, rate-limit headers) against
 * the current request. Measurement only: it must never fail the call it
 * describes, so anything it throws is dropped. See sc-call-summary.js.
 */
export function recordScCall(observation) {
  try {
    const metrics = tokenContext.getStore()?.metrics;
    if (metrics) recordScResponse(metrics, observation);
  } catch { /* measurement never breaks a request */ }
}

/** Count a re-send the client made on its own ('429' or 'gateway'). */
export function countScRetry(kind) {
  try {
    const metrics = tokenContext.getStore()?.metrics;
    if (metrics) recordScRetry(metrics, kind);
  } catch { /* measurement never breaks a request */ }
}

/**
 * The call summary since the last one taken in this context, or null. Taking
 * it starts a new one (logOperation calls this once per row it writes).
 */
export function takeScCallSummary() {
  try {
    return takeScSummary(tokenContext.getStore()?.metrics);
  } catch {
    return null;
  }
}

/**
 * The run a write request belongs to (server/lib/run-info.js). Kept on the
 * context so logOperation can stamp it on the row without every handler
 * passing it along.
 */
export function setRunInfo(run) {
  const store = tokenContext.getStore();
  if (store) store.run = run;
}

export function getRunInfo() {
  return tokenContext.getStore()?.run ?? null;
}
