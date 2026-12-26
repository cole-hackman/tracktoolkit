"use client";

import { useEffect, useRef, useState } from "react";
import { Heart, ListMusic, ScrollText } from "lucide-react";
import { BrandMark } from "@/components/brand/Logo";
import { AnimatedBeam } from "@/components/ui/AnimatedBeam";
import { cn } from "@/lib/utils";

const node =
  "relative z-10 flex items-center gap-2 rounded-lg border bg-card px-2.5 py-2 text-xs font-medium text-foreground shadow-sm sm:px-4 sm:py-2.5 sm:text-sm";

/**
 * What the playlist tools do, as one picture at the top of /tools/: playlists,
 * likes or a tracklist go in, playlists on your own account come out.
 */
export function LibraryFlow({ className }: { className?: string }) {
  const container = useRef<HTMLDivElement>(null);
  const playlists = useRef<HTMLDivElement>(null);
  const likes = useRef<HTMLDivElement>(null);
  const tracklist = useRef<HTMLDivElement>(null);
  const toolkit = useRef<HTMLDivElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const [play, setPlay] = useState(false);

  useEffect(() => {
    setPlay(!window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }, []);

  const beam = { containerRef: container, play };

  return (
    <figure className={className}>
      <div
        ref={container}
        className="relative grid grid-cols-[1fr_auto_1fr] items-center rounded-xl border bg-surface px-3 py-4 sm:px-8 sm:py-5"
      >
        <AnimatedBeam {...beam} fromRef={playlists} toRef={toolkit} curvature={-10} />
        <AnimatedBeam {...beam} fromRef={likes} toRef={toolkit} />
        <AnimatedBeam {...beam} fromRef={tracklist} toRef={toolkit} curvature={10} />
        <AnimatedBeam {...beam} fromRef={toolkit} toRef={result} />

        <div className="flex flex-col items-start gap-2 sm:gap-3">
          <div ref={playlists} className={node}>
            <ListMusic aria-hidden="true" className="h-4 w-4 shrink-0 text-primary-text" />
            Playlists
          </div>
          <div ref={likes} className={node}>
            <Heart aria-hidden="true" className="h-4 w-4 shrink-0 text-primary-text" />
            Likes
          </div>
          <div ref={tracklist} className={node}>
            <ScrollText aria-hidden="true" className="h-4 w-4 shrink-0 text-primary-text" />
            DJ set
          </div>
        </div>
        <div
          ref={toolkit}
          className="relative z-10 flex h-14 w-14 items-center justify-center rounded-xl border bg-card shadow-elevation-1 sm:h-16 sm:w-16"
        >
          <BrandMark title="Track Toolkit" className="h-8 w-8 sm:h-10 sm:w-10" />
        </div>
        <div ref={result} className={cn(node, "justify-self-end")}>
          <ListMusic aria-hidden="true" className="h-4 w-4 shrink-0 text-primary-text" />
          <div>
            New playlist
            <span className="block font-normal text-muted-foreground">split past 500</span>
          </div>
        </div>
      </div>
      <figcaption className="mt-3 text-sm text-muted-foreground">
        The playlist tools in one picture: pick playlists, your likes or a DJ
        set’s tracklist, and the result is saved to your SoundCloud account.
      </figcaption>
    </figure>
  );
}
