"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { coverLayout, usePlaylistCoverTiles } from "@/lib/playlist-covers";

export interface PlaylistCoverSource {
  id: number | string;
  artwork_url?: string | null;
  /** Server fallback: the playlist's artwork, else its owner's avatar. */
  coverUrl?: string | null;
}

interface PlaylistCoverProps {
  playlist: PlaylistCoverSource;
  /** Rendered size in CSS pixels; the box itself is sized by `className`. */
  size: number;
  /** Size, rounding and flex behaviour, e.g. "h-12 w-12 rounded-lg". */
  className?: string;
}

const PLACEHOLDER = "/brand/icon-192.png";

/**
 * The nearest ancestor that scrolls, or null for the page. The playlist
 * picker is a list that scrolls inside its panel, and an observer rooted at
 * the viewport treats the rows that panel clips as off screen until each one
 * is scrolled in, one request per row. Rooted at the scroller, `rootMargin`
 * reaches past its edge and the next rows are asked for together.
 */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}

/**
 * A playlist's cover. Its own artwork when it has one; otherwise a 2x2 grid
 * of its first four tracks' artwork (one track's when it has fewer than
 * four). While those are on their way it is a plain grey tile; the owner's
 * avatar is only for a playlist with no usable track artwork, or a read that
 * failed. (It used to show the avatar while loading, which read as "this is
 * the cover" for the seconds the first request takes.)
 *
 * Decorative: every use sits next to the playlist's title, so the images
 * carry no alt text and the box is hidden from assistive technology.
 */
export function PlaylistCover({ playlist, size, className }: PlaylistCoverProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const [seen, setSeen] = useState(false);
  const own = playlist.artwork_url || null;

  // Tiles are fetched only for covers that have been on screen: a library of
  // 300 playlists must not ask for 300 covers because one page listed them.
  useEffect(() => {
    if (own || seen) return;
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setSeen(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setSeen(true);
          observer.disconnect();
        }
      },
      { root: scrollParent(el), rootMargin: "400px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [own, seen]);

  const id = typeof playlist.id === "string" ? Number(playlist.id) : playlist.id;
  const { data: tiles, isSuccess, isError } = usePlaylistCoverTiles(id, !own && seen);
  const layout = own ? null : coverLayout(tiles);
  const loading = !own && !isSuccess && !isError;

  return (
    <span
      ref={ref}
      aria-hidden="true"
      data-cover={loading ? "loading" : (layout?.kind ?? (own ? "own" : "placeholder"))}
      className={cn("block shrink-0 overflow-hidden bg-muted", loading && "motion-safe:animate-pulse", className)}
    >
      {loading ? null : layout?.kind === "grid" ? (
        <span className="grid h-full w-full grid-cols-2 grid-rows-2">
          {layout.tiles.map((src, index) => (
            <img
              key={index}
              src={src}
              alt=""
              width={Math.ceil(size / 2)}
              height={Math.ceil(size / 2)}
              loading="lazy"
              decoding="async"
              className="h-full w-full object-cover"
            />
          ))}
        </span>
      ) : (
        <img
          src={own || (layout?.kind === "single" ? layout.src : null) || playlist.coverUrl || PLACEHOLDER}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          decoding="async"
          className="h-full w-full object-cover"
        />
      )}
    </span>
  );
}
