/**
 * Every public, indexable page, with the date its content last changed.
 * `app/sitemap.ts` builds `sitemap.xml` from this list at build time, so a
 * tool page or a guide is in the sitemap as soon as it exists.
 *
 * `lastmod` is only worth sending if it is true, and a hand-kept date is easy
 * to forget. So each entry also carries `fingerprint`: a hash of the text of
 * the page's `<main>` as built (`scripts/page-fingerprint.cjs`).
 * `e2e/seo.spec.ts` recomputes it from the export and fails when the text
 * changed but this entry did not. When it fails: set `lastmod` to the day
 * the change ships and paste the new fingerprint the failure prints
 * (`node scripts/page-fingerprint.cjs` lists them all after a build).
 *
 * Only the main content counts. The header, the footer and link targets are
 * shared chrome, and a change there is not a change to the page.
 */

import { GUIDES, guidePath } from "@/lib/guides";
import { TOOL_PAGES } from "@/lib/tool-pages";

export interface PublicPage {
  /** Canonical path, with its trailing slash. */
  path: string;
  /** YYYY-MM-DD. */
  lastmod: string;
  fingerprint: string;
}

/** Keyed by path. A page missing here fails the build (see `PUBLIC_PAGES`). */
const PAGE_DATES: Record<string, { lastmod: string; fingerprint: string }> = {
  "/": { lastmod: "2026-12-09", fingerprint: "73b81c6825ec53eb" },
  "/about/": { lastmod: "2026-09-22", fingerprint: "860aadf330dc67c9" },
  "/faq/": { lastmod: "2026-12-09", fingerprint: "b05a12d715e91cff" },
  "/privacy/": { lastmod: "2026-09-23", fingerprint: "6e21a4f8c58b5c30" },
  "/terms/": { lastmod: "2026-09-23", fingerprint: "0950162287a8a89a" },
  "/accessibility/": { lastmod: "2026-10-07", fingerprint: "2b6bbab743df9c81" },
  "/tools/": { lastmod: "2026-12-09", fingerprint: "5ed9ed45e3cb599a" },
  "/tools/combine-playlists/": { lastmod: "2026-12-09", fingerprint: "bb590cc5f5ce1af4" },
  "/tools/likes-to-playlist/": { lastmod: "2026-12-09", fingerprint: "eaddece7a0ba9b24" },
  "/tools/like-manager/": { lastmod: "2026-12-09", fingerprint: "974813ddd82dc208" },
  "/tools/following-manager/": { lastmod: "2026-12-09", fingerprint: "6422e20827cf363a" },
  "/tools/set-to-playlist/": { lastmod: "2026-12-09", fingerprint: "02a8a1fcefe60bb7" },
  "/guides/": { lastmod: "2026-12-09", fingerprint: "219bb48206a31bd6" },
  "/guides/soundcloud-500-track-playlist-limit/": { lastmod: "2026-12-09", fingerprint: "c7399764d765a08f" },
  "/guides/remove-unavailable-tracks-from-soundcloud-playlists/": { lastmod: "2026-12-09", fingerprint: "7c5bf72fda3ab028" },
  "/guides/1001tracklists-to-soundcloud-playlist/": { lastmod: "2026-12-09", fingerprint: "7b163f55869fe284" },
  "/guides/export-soundcloud-likes/": { lastmod: "2026-12-09", fingerprint: "65baba8fc40b6941" },
};

const PATHS: string[] = [
  "/",
  "/about/",
  "/faq/",
  "/tools/",
  ...TOOL_PAGES.map((page) => page.path),
  "/guides/",
  ...GUIDES.map(guidePath),
  "/privacy/",
  "/terms/",
  "/accessibility/",
];

/** The sitemap, in order. */
export const PUBLIC_PAGES: PublicPage[] = PATHS.map((path) => {
  const dates = PAGE_DATES[path];
  if (!dates) throw new Error(`public-pages.ts: no lastmod for ${path}`);
  return { path, ...dates };
});

for (const path of Object.keys(PAGE_DATES)) {
  if (!PATHS.includes(path)) throw new Error(`public-pages.ts: ${path} is not a public page`);
}
