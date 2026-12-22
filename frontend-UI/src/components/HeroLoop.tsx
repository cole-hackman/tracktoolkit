"use client";

import { useEffect, useRef, useState } from "react";
import { Pause, Play } from "lucide-react";
import { IconButton } from "@/components/ui/IconButton";

/**
 * The landing hero's product loop: a silent 16-second demo of Combine, Like
 * Manager and Health Check, drawn with the app's own styles and placeholder
 * data.
 *
 * It moves for longer than five seconds, so it has a pause button (WCAG
 * 2.2.2), and it does not start by itself for a visitor who asked for reduced
 * motion: they get the poster and a play button. There is no `autoPlay`
 * attribute for that reason; the effect starts it.
 */
export function HeroLoop() {
  const ref = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    video.play().catch(() => {
      // Autoplay refused (data saver, low power mode): the poster stays.
    });
  }, []);

  const toggle = () => {
    const video = ref.current;
    if (!video) return;
    if (video.paused) {
      video.play().catch(() => {});
    } else {
      video.pause();
    }
  };

  return (
    <div className="relative">
      <video
        ref={ref}
        className="block h-auto w-full"
        width={1600}
        height={1000}
        muted
        loop
        playsInline
        preload="metadata"
        poster="/hero-loop-poster.jpg"
        aria-label="Demo of Track Toolkit merging three playlists, unliking three tracks and removing two blocked tracks"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
      >
        <source src="/hero-loop.mp4" type="video/mp4" />
      </video>
      <IconButton
        label={playing ? "Pause the demo" : "Play the demo"}
        variant="outline"
        size="sm"
        onClick={toggle}
        className="absolute bottom-3 right-3 rounded-full shadow-sm"
      >
        {playing ? (
          <Pause aria-hidden="true" className="h-4 w-4" />
        ) : (
          <Play aria-hidden="true" className="h-4 w-4" />
        )}
      </IconButton>
    </div>
  );
}
