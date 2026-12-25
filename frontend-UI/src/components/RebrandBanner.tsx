"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { Megaphone, X } from "lucide-react";
import {
  PREVIOUS_PRODUCT_NAME,
  PRODUCT_NAME,
  ANNOUNCEMENT_HEIGHT_VAR,
  REBRAND_BANNER_ID,
  REBRAND_STATE_EVENT,
  dismissRebrandBanner,
  isRebrandBannerDismissed,
} from "@/lib/rebrand";

/**
 * Site-wide rebrand notice, sticky at the top of every page.
 *
 * Layout contract: the banner sits in normal flow (so nothing has to be padded
 * out of its way) and publishes its measured height as `--announcement-h` on
 * the document element. The two `position: fixed` headers that would otherwise
 * sit underneath it — the landing nav and the app's mobile header — read that
 * variable as their `top`. It is `0px` once the banner is dismissed.
 *
 * The banner is in the static HTML, so the page does not shift down when React
 * starts. Two inline scripts in the root layout cover the time before that:
 * one hides it for a browser that has dismissed it, the other publishes its
 * height (`REBRAND_DISMISSED_SCRIPT` and `REBRAND_HEIGHT_SCRIPT` in
 * lib/rebrand.ts).
 *
 * z-40 is deliberate: above ordinary page content, below the mobile drawer
 * (z-50) and every modal (z-70), which are meant to cover the whole viewport.
 */

export function RebrandBanner() {
  // Starts visible to match the static HTML. For someone who dismissed it, CSS
  // is already hiding the element, and the effect below then removes it.
  const [visible, setVisible] = useState(true);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const sync = () => setVisible(!isRebrandBannerDismissed());
    sync();
    // Acknowledging the modal settles the banner too, and that happens in a
    // different component; without this the strip would linger until reload.
    window.addEventListener(REBRAND_STATE_EVENT, sync);
    return () => window.removeEventListener(REBRAND_STATE_EVENT, sync);
  }, []);

  // Publish the height, and keep it right when the text wraps to two lines on
  // a narrow screen or the window is resized.
  useLayoutEffect(() => {
    const root = document.documentElement;
    const el = ref.current;
    if (!visible || !el) {
      root.style.setProperty(ANNOUNCEMENT_HEIGHT_VAR, "0px");
      return;
    }

    const publish = () => {
      root.style.setProperty(ANNOUNCEMENT_HEIGHT_VAR, `${Math.round(el.getBoundingClientRect().height)}px`);
    };
    publish();

    const observer = new ResizeObserver(publish);
    observer.observe(el);
    return () => {
      observer.disconnect();
      root.style.setProperty(ANNOUNCEMENT_HEIGHT_VAR, "0px");
    };
  }, [visible]);

  const handleDismiss = useCallback(() => {
    dismissRebrandBanner();
    setVisible(false);
  }, []);

  if (!visible) return null;

  return (
    <div
      ref={ref}
      id={REBRAND_BANNER_ID}
      role="region"
      aria-label="Site announcement"
      // In every page's HTML now: keep it out of search result snippets.
      data-nosnippet=""
      className="sticky top-0 z-40 border-b border-primary/25 bg-primary/10 backdrop-blur-sm"
    >
      <div className="mx-auto flex w-full max-w-6xl items-center gap-2 px-3 py-2 sm:gap-3 sm:px-6">
        <Megaphone
          className="hidden h-4 w-4 shrink-0 text-primary sm:block"
          aria-hidden="true"
        />
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-foreground sm:text-sm">
          <span className="font-semibold">
            {PREVIOUS_PRODUCT_NAME} is now {PRODUCT_NAME}.
          </span>{" "}
          <span className="text-muted-foreground">
            Same tools, same account — just a new name.
          </span>
        </p>
        <Link
          href="/faq/#rebrand"
          className="shrink-0 whitespace-nowrap text-xs font-medium text-foreground underline underline-offset-2 transition hover:text-primary-text sm:text-sm"
        >
          Read the FAQ
        </Link>
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Dismiss announcement"
          className="shrink-0 rounded-full p-1.5 text-muted-foreground transition-colors hover:bg-primary/15 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

export default RebrandBanner;
