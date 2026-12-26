"use client";

import { useRef } from "react";
import { NumberTicker } from "@/components/ui/NumberTicker";
import { useReveal } from "@/lib/use-reveal";

const TOTAL = 1240;
const LIMIT = 500;
const PARTS = [500, 500, 240];

/**
 * The split in numbers, for the 500-track guide. The names are the ones
 * POST /playlists/merge gives the parts (server/routes/api.js).
 */
export function PlaylistSplitExample() {
  const ref = useRef<HTMLElement>(null);
  const phase = useReveal(ref);

  return (
    <figure ref={ref} className="mt-6 rounded-xl border bg-card p-4 shadow-sm sm:p-6">
      <div className="text-sm">
        A merge of{" "}
        <span className="font-semibold text-foreground">{TOTAL.toLocaleString("en-US")} tracks</span> becomes
      </div>
      <div className="mt-4 grid grid-cols-3 gap-2 sm:gap-4">
        {PARTS.map((count, index) => (
          <div key={index} className="min-w-0 rounded-lg border bg-surface p-3 text-center sm:p-4">
            <NumberTicker
              value={count}
              phase={phase}
              className="font-display text-2xl font-semibold text-foreground sm:text-3xl"
            />
            <div className="text-xs">tracks</div>
            <div aria-hidden="true" className="mt-3 h-1.5 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full origin-left rounded-full bg-primary transition-transform ease-out"
                // Inline: tailwindcss-animate also claims `duration-[…]`, so the class is dropped.
                style={{ transitionDuration: "1400ms", transform: `scaleX(${phase === "armed" ? 0 : count / LIMIT})` }}
              />
            </div>
            <div className="mt-3 text-xs font-medium text-foreground sm:text-sm">
              Your title ({index + 1}/{PARTS.length})
            </div>
          </div>
        ))}
      </div>
      <figcaption className="mt-4 text-sm">An example. A full bar is a playlist with 500 tracks.</figcaption>
    </figure>
  );
}
