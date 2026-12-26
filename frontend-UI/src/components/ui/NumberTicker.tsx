"use client";

import { useEffect, useRef } from "react";
import { animate } from "framer-motion";
import type { RevealPhase } from "@/lib/use-reveal";
import { cn } from "@/lib/utils";

const format = (value: number) => Math.round(value).toLocaleString("en-US");

/**
 * Magic UI's Number Ticker (MIT, magicuidesign/magicui), changed so the
 * exported HTML holds the real number instead of 0. The parent decides when
 * it counts, so several can run together. Width is fixed to the final number.
 */
export function NumberTicker({
  value,
  from = 0,
  phase,
  className,
}: {
  value: number;
  from?: number;
  phase: RevealPhase;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element || phase === "static") return;
    if (phase === "armed") {
      element.textContent = format(from);
      return;
    }
    const controls = animate(from, value, {
      duration: 1.4,
      ease: "easeOut",
      onUpdate: (latest) => {
        element.textContent = format(latest);
      },
    });
    return () => controls.stop();
  }, [phase, from, value]);

  return (
    <span className={cn("relative inline-block tabular-nums", className)}>
      {/* Holds the width. CSS content, so the number is in the page once. */}
      <span
        aria-hidden="true"
        className="invisible before:content-[attr(data-size)]"
        data-size={format(Math.max(value, from))}
      />
      <span ref={ref} className="absolute inset-0 text-center">
        {format(value)}
      </span>
    </span>
  );
}
