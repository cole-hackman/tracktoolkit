/**
 * One id for one bulk action the user confirmed.
 *
 * The chunked tools send one request per chunk, and the server logs one row
 * per request, so nothing tied "unlike these 2,000 tracks" together. Each
 * request now carries `run: { id, total, index, chunks }`; the server stores
 * it with the row it already writes (server/lib/run-info.js). It is
 * measurement only: the server treats the field as optional and no tool's
 * behaviour depends on it.
 */

export interface Run {
  /** The same for every request of one confirmed action. */
  id: string;
  /** Items the user asked for, in the tool's own unit (tracks, users, playlists). */
  total: number;
  /** Requests this action is planned to take. */
  chunks: number;
}

export interface RunField extends Run {
  /** Which request this is, from 0. */
  index: number;
}

function randomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // randomUUID needs a secure context; getRandomValues does not.
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Start a run of `total` items sent `chunkSize` at a time (one request when
 * `chunkSize` is omitted). Returns null when there is nothing to send, so a
 * caller can spread the result without a guard.
 */
export function startRun(total: number, chunkSize?: number): Run | null {
  if (!Number.isInteger(total) || total < 1) return null;
  const chunks = chunkSize && chunkSize > 0 ? Math.ceil(total / chunkSize) : 1;
  return { id: randomId(), total, chunks };
}

/** The `run` field for request number `index` (from 0), or nothing. */
export function runField(run: Run | null, index = 0): { run?: RunField } {
  if (!run) return {};
  return { run: { ...run, index } };
}
