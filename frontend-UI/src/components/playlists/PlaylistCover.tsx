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
 * A playlist's cover. Its own artwork when it has one; otherwise a 2x2 grid
 * of its first four tracks' artwork (one track's when it has fewer than
 * four). Until those arrive, and if they never do, it shows what it always
 * showed: the owner's avatar.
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
      { rootMargin: "200px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [own, seen]);

  const id = typeof playlist.id === "string" ? Number(playlist.id) : playlist.id;
  const { data: tiles } = usePlaylistCoverTiles(id, !own && seen);
  const layout = own ? null : coverLayout(tiles);

  return (
    <span
      ref={ref}
      aria-hidden="true"
      data-cover={layout?.kind ?? (own ? "own" : "placeholder")}
      className={cn("block shrink-0 overflow-hidden bg-muted", className)}
    >
      {layout?.kind === "grid" ? (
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
