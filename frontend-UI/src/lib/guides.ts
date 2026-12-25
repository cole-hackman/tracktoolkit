/**
 * The guides under /guides/: a few evergreen pages for searches that
 * describe a problem rather than a tool, each ending in the tool that solves
 * it. Not a blog: no dates on the page, no posting cadence.
 *
 * Each guide's body is its own page in `app/guides/<slug>/page.tsx`; this
 * list is what the index, the footer, the sitemap and `llms.txt` read.
 * Every statement in a guide has to be true of the code, like the tool
 * pages (`lib/tool-pages.ts`).
 */

export interface Guide {
  /** The public URL segment: /guides/<slug>/. Keep it stable once shipped. */
  slug: string;
  /** The page's one `h1`. */
  heading: string;
  /** `<title>`. */
  title: string;
  /** Meta description, and the summary on the /guides/ index. */
  description: string;
  /** The `NAV` href of the tool the guide ends in. */
  tool: string;
  /** YYYY-MM-DD the page first shipped, for its Article JSON-LD. */
  published: string;
}

export const GUIDES: Guide[] = [
  {
    slug: "soundcloud-500-track-playlist-limit",
    heading: "SoundCloud’s 500-track playlist limit, and how to get past it",
    title: "SoundCloud’s 500-Track Playlist Limit, and How to Get Past It · Track Toolkit",
    description:
      "A SoundCloud playlist holds at most 500 tracks. How to keep a bigger collection together: split it into numbered playlists automatically when you merge or save likes.",
    tool: "/combine",
    published: "2026-12-09",
  },
  {
    slug: "remove-unavailable-tracks-from-soundcloud-playlists",
    heading: "How to remove blocked or deleted tracks from SoundCloud playlists",
    title: "Remove Blocked or Deleted Tracks from SoundCloud Playlists · Track Toolkit",
    description:
      "Find the tracks in a SoundCloud playlist that are blocked, preview-only or no longer streamable, and remove them in one pass. What to do about tracks SoundCloud no longer returns.",
    tool: "/playlist-health-check",
    published: "2026-12-09",
  },
  {
    slug: "1001tracklists-to-soundcloud-playlist",
    heading: "How to turn a 1001Tracklists set into a SoundCloud playlist",
    title: "Turn a 1001Tracklists Set into a SoundCloud Playlist · Track Toolkit",
    description:
      "Copy a DJ set’s tracklist from 1001Tracklists, paste it, check the matches, and get one SoundCloud playlist in set order with the tracklist in its description.",
    tool: "/set-to-playlist",
    published: "2026-12-09",
  },
  {
    slug: "export-soundcloud-likes",
    heading: "How to back up or export your SoundCloud likes",
    title: "Back Up or Export Your SoundCloud Likes · Track Toolkit",
    description:
      "Two ways to keep a copy of your SoundCloud likes: download them as a text or CSV file, or save them as playlists on your SoundCloud account.",
    tool: "/export",
    published: "2026-12-09",
  },
];

export function guidePath(guide: Guide): string {
  return `/guides/${guide.slug}/`;
}

export function guideBySlug(slug: string): Guide {
  const guide = GUIDES.find((candidate) => candidate.slug === slug);
  if (!guide) throw new Error(`No guide: ${slug}`);
  return guide;
}
