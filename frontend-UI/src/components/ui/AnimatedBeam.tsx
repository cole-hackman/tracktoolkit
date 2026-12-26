"use client";

import { useEffect, useId, useState, type RefObject } from "react";
import { motion } from "framer-motion";

/**
 * Magic UI's Animated Beam (MIT, magicuidesign/magicui): a line between two
 * elements with a light running along it. Changed to use the colour tokens
 * and to stop after `repeat` passes, so nothing moves for more than five
 * seconds (WCAG 2.2.2). The line itself stays.
 */
export function AnimatedBeam({
  containerRef,
  fromRef,
  toRef,
  curvature = 0,
  play,
  duration = 2.2,
  repeat = 1,
}: {
  containerRef: RefObject<HTMLElement | null>;
  fromRef: RefObject<HTMLElement | null>;
  toRef: RefObject<HTMLElement | null>;
  curvature?: number;
  /** Run the light. Without it only the line is drawn. */
  play: boolean;
  duration?: number;
  /** Extra passes after the first. */
  repeat?: number;
}) {
  const id = useId();
  const [line, setLine] = useState<{ d: string; width: number; height: number } | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measure = () => {
      if (!fromRef.current || !toRef.current) return;
      const box = container.getBoundingClientRect();
      const a = fromRef.current.getBoundingClientRect();
      const b = toRef.current.getBoundingClientRect();
      const x1 = a.right - box.left;
      const y1 = a.top - box.top + a.height / 2;
      const x2 = b.left - box.left;
      const y2 = b.top - box.top + b.height / 2;
      setLine({
        d: `M ${x1},${y1} Q ${(x1 + x2) / 2},${y1 - curvature} ${x2},${y2}`,
        width: box.width,
        height: box.height,
      });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [containerRef, fromRef, toRef, curvature]);

  if (!line) return null;

  return (
    <svg
      aria-hidden="true"
      fill="none"
      width={line.width}
      height={line.height}
      viewBox={`0 0 ${line.width} ${line.height}`}
      className="pointer-events-none absolute left-0 top-0"
    >
      <path d={line.d} strokeWidth={2} strokeLinecap="round" className="stroke-muted-foreground-subtle"
        strokeOpacity={0.5} />
      {play && (
        <>
          <path d={line.d} strokeWidth={2} strokeLinecap="round" stroke={`url(#${id})`} />
          <defs>
            <motion.linearGradient
              id={id}
              gradientUnits="userSpaceOnUse"
              initial={{ x1: "0%", x2: "-15%", y1: "0%", y2: "0%" }}
              animate={{ x1: ["0%", "115%"], x2: ["-15%", "100%"], y1: "0%", y2: "0%" }}
              transition={{ duration, repeat, ease: "easeInOut" }}
            >
              <stop style={{ stopColor: "hsl(var(--primary))" }} stopOpacity="0" />
              <stop offset="30%" style={{ stopColor: "hsl(var(--primary))" }} />
              <stop offset="100%" style={{ stopColor: "hsl(var(--primary))" }} stopOpacity="0" />
            </motion.linearGradient>
          </defs>
        </>
      )}
    </svg>
  );
}
