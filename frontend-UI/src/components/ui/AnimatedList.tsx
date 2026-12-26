"use client";

import { Children, useRef, type ReactNode } from "react";
import { useReveal } from "@/lib/use-reveal";

const STEP_MS = 220;

/**
 * Magic UI's Animated List (MIT, magicuidesign/magicui), changed so every
 * item is in the page from the start: the original adds them one by one,
 * which leaves the exported HTML empty and pushes the page down as it plays.
 * Here the space is kept and each row fades in after the one before.
 *
 * It is a CSS animation from the first paint, so a list on screen at load
 * plays without JavaScript. One that starts below the fold is held back and
 * plays when it is scrolled to.
 */
export function AnimatedList({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLUListElement>(null);
  const phase = useReveal(ref);

  return (
    <ul ref={ref} className={className}>
      {Children.map(children, (child, index) => (
        <li
          className={phase === "armed" ? "opacity-0" : "animate-fade-in-up motion-reduce:animate-none"}
          style={{ animationDelay: `${index * STEP_MS}ms` }}
        >
          {child}
        </li>
      ))}
    </ul>
  );
}
