"use client";

import { useQuery } from "@tanstack/react-query";
import { apiFetchJson } from "@/lib/api";
import { chunkIds } from "@/lib/playlist-cover-layout";

export { coverLayout, chunkIds, COVER_BATCH_SIZE } from "@/lib/playlist-cover-layout";
export type { CoverLayout } from "@/lib/playlist-cover-layout";

/**
 * Cover tiles for playlists that have no artwork of their own.
 *
 * The playlist list carries no tracks, so the first tracks' artwork comes
 * from `GET /api/playlists/covers`. Each cover asks for its own playlist, and
 * the asks made within a few milliseconds of each other travel as one
 * request: a list of forty rows is two calls, not forty.
 */

// A scroll reveals rows one after another, a few milliseconds apart. The
// request waits until no new cover has asked for this long, so those rows
// travel together, but never longer than the cap, so a long scroll still
// fills in behind itself.
const BATCH_QUIET_MS = 120;
const BATCH_MAX_WAIT_MS = 600;
const COVER_STALE_MS = 15 * 60 * 1000;

interface Waiter {
  resolve: (tiles: string[] | null) => void;
  reject: (error: unknown) => void;
}

const pending = new Map<number, Waiter[]>();
let timer: ReturnType<typeof setTimeout> | null = null;
let waitingSince = 0;

async function flush() {
  timer = null;
  const batch = new Map(pending);
  pending.clear();
  await Promise.all(
    chunkIds([...batch.keys()]).map(async (ids) => {
      try {
        const body = await apiFetchJson<{ covers?: Record<string, string[]>; failed?: number[] }>(
          `/api/playlists/covers?ids=${ids.join(",")}`,
        );
        const failed = new Set((body?.failed ?? []).map(Number));
        for (const id of ids) {
          const waiters = batch.get(id) ?? [];
          if (failed.has(id)) {
            // Not an answer: reject, so nothing is cached and the cover asks
            // again the next time it is shown.
            for (const w of waiters) w.reject(new Error("Cover could not be read"));
            continue;
          }
          // An id the server left out has its own artwork or is not this
          // account's: no tiles, keep the placeholder.
          const tiles = body?.covers?.[String(id)];
          for (const w of waiters) w.resolve(Array.isArray(tiles) ? tiles : null);
        }
      } catch (error) {
        for (const id of ids) for (const w of batch.get(id) ?? []) w.reject(error);
      }
    }),
  );
}

function loadCoverTiles(playlistId: number): Promise<string[] | null> {
  return new Promise((resolve, reject) => {
    const waiters = pending.get(playlistId) ?? [];
    waiters.push({ resolve, reject });
    pending.set(playlistId, waiters);
    const now = Date.now();
    if (timer === null) waitingSince = now;
    else clearTimeout(timer);
    const wait = Math.max(0, Math.min(BATCH_QUIET_MS, waitingSince + BATCH_MAX_WAIT_MS - now));
    timer = setTimeout(flush, wait);
  });
}

/**
 * The tiles for one playlist, once `enabled` (the cover is on screen and the
 * playlist has no artwork of its own). A failed request is not retried and
 * not shown: the cover stays on its placeholder.
 */
export function usePlaylistCoverTiles(playlistId: number, enabled: boolean) {
  return useQuery({
    queryKey: ["playlist-cover", playlistId] as const,
    queryFn: () => loadCoverTiles(playlistId),
    enabled: enabled && Number.isSafeInteger(playlistId) && playlistId > 0,
    staleTime: COVER_STALE_MS,
    gcTime: 4 * COVER_STALE_MS,
    retry: false,
    refetchOnWindowFocus: false,
  });
}
