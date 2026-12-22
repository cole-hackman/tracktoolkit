/**
 * The pure half of playlist covers: how tiles become a cover, and how ids are
 * batched. No imports, so the unit spec can load it directly.
 */

/** The server accepts at most this many ids per call (PLAYLIST_COVERS_MAX_IDS). */
export const COVER_BATCH_SIZE = 20;

export type CoverLayout =
  | { kind: "grid"; tiles: [string, string, string, string] }
  | { kind: "single"; src: string };

/**
 * Four tiles make a 2x2 grid. With one to three, a grid would have holes, so
 * the first track's artwork fills the cover, which is what SoundCloud shows.
 * None means the caller keeps its placeholder.
 */
export function coverLayout(tiles: readonly string[] | null | undefined): CoverLayout | null {
  const usable = (tiles ?? []).filter((t) => typeof t === "string" && t.startsWith("https://"));
  if (usable.length >= 4) {
    return { kind: "grid", tiles: [usable[0], usable[1], usable[2], usable[3]] };
  }
  if (usable.length >= 1) return { kind: "single", src: usable[0] };
  return null;
}

/** [1..45] → [[1..20], [21..40], [41..45]]. */
export function chunkIds(ids: readonly number[], size = COVER_BATCH_SIZE): number[][] {
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += size) chunks.push(ids.slice(i, i + size));
  return chunks;
}
