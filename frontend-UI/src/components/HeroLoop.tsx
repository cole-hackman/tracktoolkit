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
 *
 * There are two cuts. Below `sm` the wide one would be shown at under half
 * size, so phones get a portrait cut (800x1160) laid out in one column. The
 * `media` on the first source picks the file; a browser that ignores `media`
 * on a video source takes the wide cut. The poster is a CSS background so
 * that it follows the same breakpoint, and so does the box's aspect ratio.
 * On phones the button sits in a strip under the video, not over it.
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
        className="block aspect-[20/29] w-full bg-[url('/hero-loop-phone-poster.webp')] bg-cover sm:aspect-[8/5] sm:bg-[url('/hero-loop-poster.webp')]"
        muted
        loop
        playsInline
        preload="metadata"
        aria-label="Demo of Track Toolkit merging three playlists, unliking three tracks and removing two blocked tracks"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
      >
        <source
          src="/hero-loop.mp4"
          type="video/mp4"
          media="(min-width: 640px)"
        />
        <source src="/hero-loop-phone.mp4" type="video/mp4" />
      </video>
      <div className="flex justify-end border-t border-border/60 px-3 py-2 sm:absolute sm:bottom-3 sm:right-3 sm:border-0 sm:p-0">
        <IconButton
          label={playing ? "Pause the demo" : "Play the demo"}
          variant="outline"
          size="sm"
          onClick={toggle}
          className="rounded-full shadow-sm"
        >
          {playing ? (
            <Pause aria-hidden="true" className="h-4 w-4" />
          ) : (
            <Play aria-hidden="true" className="h-4 w-4" />
          )}
        </IconButton>
      </div>
    </div>
  );
}
