/**
 * The landing page's usage figures.
 *
 * Source of truth is `GET /api/stats/public` (server/routes/stats.js): every
 * account ever registered, and the running total of tracks the tools have
 * processed, both written once a day by the retention job. The README badges
 * read the same endpoint.
 *
 * The page is a static export, so the HTML carries `PUBLIC_STATS_SNAPSHOT`
 * (what crawlers and visitors without JavaScript see) and the page then asks
 * the endpoint for today's figures. A counter the endpoint reports as `null`
 * (not written yet), a failed request or a malformed body keeps the snapshot.
 *
 * Every label is rounded DOWN and carries a "+": a public number may never
 * claim more than was measured (STATE.md, Decisions, 2026-08-25).
 */

import { useEffect, useState } from "react";

export interface PublicStats {
  lifetimeUsers: number;
  tracksProcessed: number;
}

/** Read from https://tracktoolkit.com/api/stats/public on 2026-12-09. */
export const PUBLIC_STATS_SNAPSHOT: PublicStats = {
  lifetimeUsers: 4962,
  tracksProcessed: 3398256,
};

const API_BASE = process.env.NEXT_PUBLIC_API_BASE || "";

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * The endpoint's body, each counter checked on its own. A field that is
 * missing, `null` or not a whole non-negative number falls back to `fallback`.
 */
export function readPublicStats(body: unknown, fallback: PublicStats): PublicStats {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  return {
    lifetimeUsers: count(record.lifetimeUsers) ?? fallback.lifetimeUsers,
    tracksProcessed: count(record.tracksProcessed) ?? fallback.tracksProcessed,
  };
}

/** 4,962 → "4,900+". Under 100 the number is shown as it is, with no "+". */
export function usersLabel(users: number): string {
  if (users < 100) return users.toLocaleString("en-US");
  return `${(Math.floor(users / 100) * 100).toLocaleString("en-US")}+`;
}

/** 3,398,256 → "3.3 million+"; 950,400 → "950,000+". */
export function tracksLabel(tracks: number): string {
  if (tracks >= 1_000_000) {
    const tenths = Math.floor(tracks / 100_000);
    const millions = tenths % 10 === 0 ? String(tenths / 10) : (tenths / 10).toFixed(1);
    return `${millions} million+`;
  }
  if (tracks >= 1_000) return `${(Math.floor(tracks / 1_000) * 1_000).toLocaleString("en-US")}+`;
  return tracks.toLocaleString("en-US");
}

/**
 * The snapshot on first render (so the static HTML and the hydrated page
 * agree), replaced by the live figures once they arrive.
 */
export function usePublicStats(): PublicStats {
  const [stats, setStats] = useState<PublicStats>(PUBLIC_STATS_SNAPSHOT);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${API_BASE}/api/stats/public`, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => {
        if (body) setStats(readPublicStats(body, PUBLIC_STATS_SNAPSHOT));
      })
      .catch(() => {
        // Keep the snapshot: an aborted or failed request is not worth a word.
      });
    return () => controller.abort();
  }, []);

  return stats;
}
