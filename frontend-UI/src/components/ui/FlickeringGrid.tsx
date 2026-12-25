"use client";

import { cn } from "@/lib/utils";
import { useCallback, useEffect, useRef } from "react";

interface FlickeringGridProps {
  squareSize?: number;
  gridGap?: number;
  flickerChance?: number;
  color?: string;
  width?: number;
  height?: number;
  className?: string;
  maxOpacity?: number;
  /** Redraws per second. Each redraw re-rolls cells, so this sets how lively it looks. */
  fps?: number;
}

export function FlickeringGrid({
  squareSize = 4,
  gridGap = 6,
  flickerChance = 0.3,
  color = "rgb(255, 85, 0)",
  width,
  height,
  className,
  maxOpacity = 0.15,
  fps = 20,
}: FlickeringGridProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const setupCanvas = useCallback(
    (canvas: HTMLCanvasElement, w: number, h: number) => {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      const ctx = canvas.getContext("2d")!;
      ctx.scale(dpr, dpr);

      const cols = Math.ceil(w / (squareSize + gridGap));
      const rows = Math.ceil(h / (squareSize + gridGap));
      const opacities = new Float32Array(cols * rows).map(() => Math.random() * maxOpacity);

      return { ctx, cols, rows, opacities, w, h };
    },
    [squareSize, gridGap, maxOpacity],
  );

  const draw = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      cols: number,
      rows: number,
      opacities: Float32Array,
      w: number,
      h: number,
    ) => {
      ctx.clearRect(0, 0, w, h);

      for (let i = 0; i < cols; i++) {
        for (let j = 0; j < rows; j++) {
          const idx = i * rows + j;

          // Randomly flicker
          if (Math.random() < flickerChance) {
            opacities[idx] = Math.random() * maxOpacity;
          }

          ctx.globalAlpha = opacities[idx];
          ctx.fillStyle = color;
          ctx.fillRect(
            i * (squareSize + gridGap),
            j * (squareSize + gridGap),
            squareSize,
            squareSize,
          );
        }
      }
      ctx.globalAlpha = 1;
    },
    [color, flickerChance, gridGap, maxOpacity, squareSize],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    let grid: ReturnType<typeof setupCanvas> | null = null;
    const paint = () => {
      if (grid) draw(grid.ctx, grid.cols, grid.rows, grid.opacities, grid.w, grid.h);
    };

    // Size the canvas to its container, now and whenever that changes: a
    // rotated phone, a resized window, text that wraps and makes it taller.
    const fit = () => {
      const w = width ?? container.offsetWidth;
      const h = height ?? container.offsetHeight;
      if (w === 0 || h === 0) {
        grid = null;
        return;
      }
      if (grid && grid.w === w && grid.h === h) return;
      grid = setupCanvas(canvas, w, h);
      paint(); // sizing a canvas clears it
    };
    fit();
    const resizeObserver = new ResizeObserver(fit);
    resizeObserver.observe(container);

    // Respect reduced-motion: the frame painted above stays, nothing animates.
    // The same for a rate of zero.
    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    if (reduceMotion || !(fps > 0)) {
      return () => resizeObserver.disconnect();
    }

    // Every frame repaints every cell, so run only while someone can see it.
    let rafId: number | null = null;
    let onScreen = false;
    let lastDraw = 0;
    // A screen refreshes 60 or 120 times a second; the grid need not. The
    // millisecond of slack keeps a frame that arrives a hair early.
    const frameMs = 1000 / fps - 1;
    const loop = (now: number) => {
      if (now - lastDraw >= frameMs) {
        paint();
        lastDraw = now;
      }
      rafId = requestAnimationFrame(loop);
    };
    const update = () => {
      const shouldRun = onScreen && !document.hidden;
      if (shouldRun && rafId === null) {
        rafId = requestAnimationFrame(loop);
      } else if (!shouldRun && rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    // The observer reports once on observe(), which starts the loop.
    const observer = new IntersectionObserver((entries) => {
      onScreen = entries[entries.length - 1].isIntersecting;
      update();
    });
    observer.observe(canvas);
    document.addEventListener("visibilitychange", update);

    return () => {
      resizeObserver.disconnect();
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [width, height, fps, setupCanvas, draw]);

  return (
    <div ref={containerRef} className={cn("h-full w-full", className)}>
      <canvas ref={canvasRef} />
    </div>
  );
}
