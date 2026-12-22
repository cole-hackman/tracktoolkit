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

const BATCH_DELAY_MS = 40;
const COVER_STALE_MS = 15 * 60 * 1000;

interface Waiter {
  resolve: (tiles: string[] | null) => void;
  reject: (error: unknown) => void;
}

const pending = new Map<number, Waiter[]>();
let timer: ReturnType<typeof setTimeout> | null = null;

async function flush() {
  timer = null;
  const batch = new Map(pending);
  pending.clear();
  await Promise.all(
    chunkIds([...batch.keys()]).map(async (ids) => {
      try {
        const body = await apiFetchJson<{ covers?: Record<string, string[]> }>(
          `/api/playlists/covers?ids=${ids.join(",")}`,
        );
        for (const id of ids) {
          // An id the server left out has its own artwork, is not this
          // account's, or could not be read: no tiles, keep the placeholder.
          const tiles = body?.covers?.[String(id)];
          for (const w of batch.get(id) ?? []) w.resolve(Array.isArray(tiles) ? tiles : null);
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
    if (timer === null) timer = setTimeout(flush, BATCH_DELAY_MS);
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
