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
  "/": { lastmod: "2026-12-23", fingerprint: "a2885c697efcd327" },
  "/about/": { lastmod: "2026-12-25", fingerprint: "78d1402aa118e774" },
  "/faq/": { lastmod: "2026-12-22", fingerprint: "fd43991861bcc3b6" },
  "/privacy/": { lastmod: "2026-12-22", fingerprint: "65fa74561ef39ebc" },
  "/terms/": { lastmod: "2026-09-23", fingerprint: "0950162287a8a89a" },
  "/accessibility/": { lastmod: "2026-12-25", fingerprint: "9e864c47e3c6f6c5" },
  "/tools/": { lastmod: "2026-12-22", fingerprint: "49b5c92de3142634" },
  "/tools/combine-playlists/": { lastmod: "2026-12-09", fingerprint: "bb590cc5f5ce1af4" },
  "/tools/likes-to-playlist/": { lastmod: "2026-12-09", fingerprint: "eaddece7a0ba9b24" },
  "/tools/like-manager/": { lastmod: "2026-12-09", fingerprint: "974813ddd82dc208" },
  "/tools/following-manager/": { lastmod: "2026-12-09", fingerprint: "6422e20827cf363a" },
  "/tools/set-to-playlist/": { lastmod: "2026-12-09", fingerprint: "02a8a1fcefe60bb7" },
  "/tools/playlist-health-check/": { lastmod: "2026-12-22", fingerprint: "05ac8e04ceefb8fa" },
  "/tools/playlist-keyword-search/": { lastmod: "2026-12-22", fingerprint: "57bd469a6014e7c3" },
  "/tools/repost-manager/": { lastmod: "2026-12-22", fingerprint: "d86a5ef29c9b59c5" },
  "/tools/export/": { lastmod: "2026-12-22", fingerprint: "a075b96384d935d9" },
  "/tools/playlist-cloner/": { lastmod: "2026-12-22", fingerprint: "60bdf874d7954c9e" },
  "/guides/": { lastmod: "2026-12-09", fingerprint: "219bb48206a31bd6" },
  "/guides/soundcloud-500-track-playlist-limit/": { lastmod: "2026-12-09", fingerprint: "c7399764d765a08f" },
  "/guides/remove-unavailable-tracks-from-soundcloud-playlists/": { lastmod: "2026-12-22", fingerprint: "e39d9d8e1bfd1d99" },
  "/guides/1001tracklists-to-soundcloud-playlist/": { lastmod: "2026-12-09", fingerprint: "7b163f55869fe284" },
  "/guides/export-soundcloud-likes/": { lastmod: "2026-12-22", fingerprint: "67c788a65848cdf6" },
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
