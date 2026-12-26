"use client";

import { useEffect, useState, type RefObject } from "react";

/**
 * When a one-shot animation on a public page may play.
 *
 * - `static`: the exported HTML, and all that a crawler, a visitor without
 *   JavaScript or one who asked for reduced motion ever gets. It must show
 *   the finished picture.
 * - `armed`: scripts are running and the element is still off screen, so it
 *   can go to its start state without anyone seeing it change.
 * - `play`: it has scrolled into view.
 *
 * An element already on screen at load stays `static`: hiding it to reveal it
 * again would be a flash.
 */
export type RevealPhase = "static" | "armed" | "play";

export function useReveal(ref: RefObject<HTMLElement | null>): RevealPhase {
  const [phase, setPhase] = useState<RevealPhase>("static");

  useEffect(() => {
    const element = ref.current;
    if (!element || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    let first = true;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (first) {
          first = false;
          if (entry.isIntersecting) observer.disconnect();
          else setPhase("armed");
        } else if (entry.isIntersecting) {
          setPhase("play");
          observer.disconnect();
        }
      },
      { threshold: 0.35 },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);

  return phase;
}
