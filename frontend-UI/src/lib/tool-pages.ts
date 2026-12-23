/**
 * The public, indexable page for a tool: what /tools/<slug>/ says about it.
 *
 * Keyed by the tool's `NAV` href, and each `name` must equal that tool's
 * `NAV` label: `assertToolPagesMatchNav` runs in the /tools/ routes, so a
 * renamed tool fails the build until this file follows, and the sidebar,
 * the dashboard and these pages cannot call a tool two different things.
 * (This module does not import `lib/nav.ts` itself: the e2e specs import it,
 * and `nav.ts` pulls in the icon library, which they cannot load.) A tool with no entry here has no public page; the home
 * page's feature cards and the footer link here only where one exists.
 *
 * Every sentence is a claim about the code. Before changing one, read the
 * route or page it describes (named beside each entry). The questions are
 * taken from `lib/faq.ts` by their exact text, so an answer is written once.
 * Never state a search volume, a usage figure or anything not in the code;
 * public figures come from `lib/public-stats.ts` only.
 */

import { ALL_FAQS, type FaqEntry } from "@/lib/faq";

export interface ToolPageScreenshot {
  /** A file in /public, e.g. "/tools/combine.png". */
  src: string;
  alt: string;
  width: number;
  height: number;
}

interface ToolPageSource {
  /** The tool's href in `NAV`, and where the Connect button lands. */
  href: string;
  /** The tool's `NAV` label, exactly (checked by `assertToolPagesMatchNav`). */
  name: string;
  /** The public URL segment: /tools/<slug>/. Keep it stable once shipped. */
  slug: string;
  /** The page's one `h1`, in the words people search. */
  heading: string;
  /** `<title>`. */
  title: string;
  /** Meta description: what the tool does, in about 155 characters. */
  description: string;
  /** The short answer under the heading. */
  answer: string;
  /** How it works, three or four steps, naming the tool's real controls. */
  steps: string[];
  /** The limits that matter, stated plainly. */
  limits: string[];
  /** Questions from `lib/faq.ts`, by their exact text, in page order. */
  questions: string[];
  /**
   * The subset of `questions` that is about this tool, so its answer on
   * /faq/ links here. A general question ("Is it free?") is on the page but
   * not in this list.
   */
  subjectOf: string[];
  /** Other tool pages, by `NAV` href. */
  related: string[];
  /**
   * A real screenshot of the tool. Null until one is taken: no mock-ups
   * passed off as the product (the `HERO_SHOT` rule on the landing page).
   */
  screenshot: ToolPageScreenshot | null;
}

export interface ToolPage extends ToolPageSource {
  /** "/tools/<slug>/". */
  path: string;
  faqs: FaqEntry[];
}

const SOURCES: ToolPageSource[] = [
  {
    // server/routes/api.js POST /playlists/merge; app/(app)/combine/page.tsx
    href: "/combine",
    name: "Combine Playlists",
    slug: "combine-playlists",
    heading: "Merge SoundCloud playlists",
    title: "Merge SoundCloud Playlists, Past the 500-Track Limit · Track Toolkit",
    description:
      "Combine two or more SoundCloud playlists into one, with duplicates removed. Past 500 tracks the result is split into numbered playlists, so no track is dropped.",
    answer:
      "Pick two or more of your playlists and Combine writes their tracks into one playlist, each track once. SoundCloud caps a playlist at 500 tracks, so a bigger result is split into numbered playlists instead of being cut short.",
    steps: [
      "Connect with SoundCloud and open Combine Playlists.",
      "Tick the playlists to merge. Search narrows the list when you have many.",
      "Under Merge into, choose New playlist and give it a name, or Existing playlist to add the tracks to one you already have.",
      "Run the merge. The tracks are written to your SoundCloud account straight away.",
    ],
    limits: [
      "Each track is added once, in the order of the playlists you picked.",
      "Past 500 tracks, a new playlist is split into “Your title (1/3)”, “(2/3)” and so on. Merging into an existing playlist fills it up to 500 and puts the rest into new playlists named “(Part 2)”, “(Part 3)”. A playlist that already holds more than 500 tracks can’t be the target.",
      "Blocked and unplayable tracks in the source playlists are left out of the merge.",
      "Your source playlists are kept unless you tick “Delete source playlists after merge”. Even then nothing is deleted unless every track of every source made it into the result.",
      "New playlists are public on SoundCloud, and their description ends with one line saying they were made with Track Toolkit. You can change both on SoundCloud.",
      "Large merges take a while, because writes are paced to stay within SoundCloud’s rate limits.",
    ],
    questions: [
      "Can I merge playlists with more than 500 tracks?",
      "What happens to my original playlists?",
      "Does Track Toolkit work with private playlists?",
      "Why does a new playlist's description mention Track Toolkit?",
      "Is Track Toolkit free to use?",
    ],
    subjectOf: ["Can I merge playlists with more than 500 tracks?"],
    related: ["/likes-to-playlist", "/set-to-playlist"],
    screenshot: {
      src: "/tools/combine-playlists.png",
      alt: "Combine Playlists in Track Toolkit: two playlists ticked in the list, with the total track count and the new playlist name beside it",
      width: 1600,
      height: 1000,
    },
  },
  {
    // server/routes/api.js POST /playlists/from-likes; app/(app)/likes-to-playlist/page.tsx
    href: "/likes-to-playlist",
    name: "Likes → Playlist",
    slug: "likes-to-playlist",
    heading: "Turn your SoundCloud likes into a playlist",
    title: "SoundCloud Likes to Playlist · Track Toolkit",
    description:
      "Save your SoundCloud likes as a playlist: pick tracks or select them all, name the playlist, and it is created on your account. Past 500 tracks it splits into numbered playlists.",
    answer:
      "Likes → Playlist lists your liked tracks, lets you pick some or all of them, and saves them as a new playlist or adds them to one you already have. Your likes stay as they are.",
    steps: [
      "Connect with SoundCloud and open Likes → Playlist.",
      "Select the tracks to keep. Search by title or artist, or select everything shown.",
      "Choose New playlist and name it, or Existing playlist to add the tracks to one you have.",
      "Create the playlist. It appears on your SoundCloud account straight away.",
    ],
    limits: [
      "One run takes up to 5,000 tracks. For more, select fewer and run it again.",
      "Past 500 tracks, a new playlist is split into “Your title (1/3)”, “(2/3)” and so on. Adding to an existing playlist fills it up to 500 and puts the rest into new playlists named “(overflow 1)”, “(overflow 2)”. A playlist that already holds more than 500 tracks can’t be the target.",
      "A track that is already in the target playlist is not added a second time.",
      "Nothing is unliked: your likes are read, never changed.",
      "New playlists are public on SoundCloud, and their description ends with one line saying they were made with Track Toolkit. You can change both on SoundCloud.",
    ],
    questions: [
      "Can I merge playlists with more than 500 tracks?",
      "What happens to my original playlists?",
      "Can I export my likes, playlists or followings?",
      "Why does a new playlist's description mention Track Toolkit?",
      "Is Track Toolkit free to use?",
    ],
    subjectOf: [],
    related: ["/combine", "/like-manager"],
    screenshot: {
      src: "/tools/likes-to-playlist.png",
      alt: "Likes to Playlist in Track Toolkit: liked tracks filtered by a search, eleven ticked, with the new playlist name beside the list",
      width: 1600,
      height: 1000,
    },
  },
  {
    // server/routes/api.js POST /likes/tracks/bulk-unlike; app/(app)/like-manager/page.tsx
    href: "/like-manager",
    name: "Like Manager",
    slug: "like-manager",
    heading: "Bulk unlike tracks on SoundCloud",
    title: "Bulk Unlike SoundCloud Tracks · Like Manager · Track Toolkit",
    description:
      "Unlike SoundCloud tracks in bulk: search and filter your likes, select many at once and unlike them together, after a review step. Free, with the official SoundCloud login.",
    answer:
      "SoundCloud has you unlike tracks one at a time. Like Manager lists your likes, lets you search, sort and filter them, and unlikes everything you select in one run.",
    steps: [
      "Connect with SoundCloud and open Like Manager.",
      "Search your likes, sort them by Most Recent, Oldest First or A → Z, and filter by genre or length.",
      "Select the tracks to unlike. Shift-click selects a range.",
      "Choose Unlike Selected, check the list in the review step and confirm.",
    ],
    limits: [
      "An unlike can’t be undone from Track Toolkit, and SoundCloud has no bulk undo. The review step lets you save the selection as a CSV file first.",
      "Tracks are unliked in batches of 100, paced to stay within SoundCloud’s rate limits, so large runs take a few minutes.",
      "If SoundCloud starts limiting your account, the run stops, says how many tracks were unliked, and leaves the rest selected so you can try again later.",
      "One unlike run at a time per account: a second one, from another tab say, is refused until the first finishes.",
      "Only your likes change. Playlists that contain those tracks are not touched.",
    ],
    questions: [
      "Can I unlike, unfollow or remove reposts in bulk?",
      "Can I export my likes, playlists or followings?",
      "How secure is my SoundCloud account?",
      "Do I need a SoundCloud Go+ or Pro subscription?",
      "Is Track Toolkit free to use?",
    ],
    subjectOf: ["Can I unlike, unfollow or remove reposts in bulk?"],
    related: ["/likes-to-playlist", "/following-manager"],
    screenshot: {
      src: "/tools/like-manager.png",
      alt: "Like Manager in Track Toolkit: a list of liked tracks with six ticked and the Unlike Selected button below",
      width: 1600,
      height: 1000,
    },
  },
  {
    // server/routes/api.js POST /followings/bulk-unfollow; app/(app)/following-manager/page.tsx
    href: "/following-manager",
    name: "Following Manager",
    slug: "following-manager",
    heading: "See who doesn’t follow you back on SoundCloud",
    title: "Who Doesn’t Follow You Back on SoundCloud · Following Manager · Track Toolkit",
    description:
      "See which SoundCloud accounts you follow don’t follow you back, then unfollow them in bulk after a review step. Free, with the official SoundCloud login.",
    answer:
      "Following Manager loads who you follow and who follows you, and its Not Following Back filter shows the accounts that don’t follow you back. Select any of them, or anyone else you follow, and unfollow them together.",
    steps: [
      "Connect with SoundCloud and open Following Manager.",
      "When your followers have loaded, switch the filter to Not Following Back.",
      "Search, or sort by A → Z, Most Followers, Most Tracks, Most Reposts or Recently Active, and select the accounts to unfollow.",
      "Choose Unfollow Selected, check the list in the review step and confirm.",
    ],
    limits: [
      "The Not Following Back filter turns on only once your whole followers list has loaded, so it can’t list someone who does follow you.",
      "An unfollow can’t be undone in bulk. The review step lets you save the selection first.",
      "Unfollows are paced to stay within SoundCloud’s rate limits, so large runs take a few minutes. If SoundCloud starts limiting your account, the run stops and leaves the rest selected.",
      "One unfollow run at a time per account.",
      "Only who you follow changes. Track Toolkit never removes your followers.",
    ],
    questions: [
      "Can I see who doesn't follow me back?",
      "Can I unlike, unfollow or remove reposts in bulk?",
      "How secure is my SoundCloud account?",
      "Is Track Toolkit free to use?",
    ],
    subjectOf: [
      "Can I see who doesn't follow me back?",
      "Can I unlike, unfollow or remove reposts in bulk?",
    ],
    related: ["/like-manager", "/likes-to-playlist"],
    screenshot: {
      src: "/tools/following-manager.png",
      alt: "Following Manager in Track Toolkit: a list of followed accounts with five ticked and the Unfollow Selected button below; account names and pictures are blurred",
      width: 1600,
      height: 1000,
    },
  },
  {
    // server/routes/api.js POST /setlists/match and /setlists/playlist;
    // app/(app)/set-to-playlist/page.tsx (MAX_SEARCHES); lib/setlist.ts
    href: "/set-to-playlist",
    name: "Set → Playlist",
    slug: "set-to-playlist",
    heading: "Turn a DJ set’s tracklist into a SoundCloud playlist",
    title: "1001Tracklists Set to SoundCloud Playlist · Track Toolkit",
    description:
      "Paste a DJ set’s tracklist from 1001Tracklists, or Artist - Title lines, and get one SoundCloud playlist in set order with the tracklist in its description. You check every match first.",
    answer:
      "Paste the tracklist of a DJ set and Set → Playlist finds each track on SoundCloud, lets you check the matches, and creates one playlist in set order with the tracklist as its description.",
    steps: [
      "Connect with SoundCloud and open Set → Playlist.",
      "Paste the tracklist: the text you copy from a 1001Tracklists page, plain “Artist - Title” lines, or SoundCloud track links. You can add the set’s 1001Tracklists link for the name and description; Track Toolkit never opens it.",
      "Choose Find on SoundCloud and review the matches. Pick another candidate or choose Don’t add for any line. Nothing is created until you review the matches.",
      "Name the playlist (up to 100 characters) and create it.",
    ],
    limits: [
      "Up to 150 different tracks per set.",
      "Only confident, fully playable matches are picked for you. A preview or another version of a track waits for your choice.",
      "Every line that isn’t added is listed with its reason: unidentified (ID) on the tracklist, no match found, left out at review, already earlier in the set, or no longer playable on SoundCloud.",
      "A track that plays twice in the set is added once, where it first plays.",
      "Track Toolkit never fetches 1001Tracklists itself. It reads only the text you paste.",
      "A very long tracklist is shortened in the description, by whole lines, ending “…and N more”.",
      "The new playlist is public on SoundCloud. You can make it private there.",
    ],
    questions: [
      "What is Set → Playlist?",
      "What happens to my original playlists?",
      "Why does a new playlist's description mention Track Toolkit?",
      "Does it work on my phone?",
      "Is Track Toolkit free to use?",
    ],
    subjectOf: ["What is Set → Playlist?"],
    related: ["/combine", "/likes-to-playlist"],
    screenshot: {
      src: "/tools/set-to-playlist.png",
      alt: "Set to Playlist in Track Toolkit: a pasted DJ set tracklist, a playlist name and the Find on SoundCloud button",
      width: 1600,
      height: 1000,
    },
  },
];

function faqByQuestion(question: string): FaqEntry {
  const entry = ALL_FAQS.find((candidate) => candidate.question === question);
  if (!entry) throw new Error(`No FAQ entry: ${question}`);
  return entry;
}

/** Every public tool page, in the order the /tools/ index lists them. */
export const TOOL_PAGES: ToolPage[] = SOURCES.map((source) => {
  for (const question of source.subjectOf) {
    if (!source.questions.includes(question)) {
      throw new Error(`${source.href}: "${question}" is in subjectOf but not on the page`);
    }
  }
  return {
    ...source,
    path: `/tools/${source.slug}/`,
    faqs: source.questions.map(faqByQuestion),
  };
});

for (const page of TOOL_PAGES) {
  for (const href of page.related) {
    if (!SOURCES.some((source) => source.href === href)) {
      throw new Error(`${page.href}: related ${href} has no public page`);
    }
  }
}

/**
 * Throws unless every tool page names a `NAV` tool by its href and label.
 * Called with `NAV_LINKS` by the /tools/ routes, so it runs in every build.
 */
export function assertToolPagesMatchNav(links: ReadonlyArray<{ href: string; label: string }>): void {
  for (const page of TOOL_PAGES) {
    const link = links.find((candidate) => candidate.href === page.href);
    if (!link) throw new Error(`tool-pages.ts: ${page.href} is not a NAV tool`);
    if (link.label !== page.name) {
      throw new Error(`tool-pages.ts: ${page.href} is "${page.name}" here but "${link.label}" in NAV`);
    }
  }
}

export function toolPageBySlug(slug: string): ToolPage | undefined {
  return TOOL_PAGES.find((page) => page.slug === slug);
}

/** The public page for a `NAV` href (with or without a trailing slash). */
export function toolPageForHref(href: string): ToolPage | undefined {
  const bare = href.length > 1 ? href.replace(/\/+$/, "") : href;
  return TOOL_PAGES.find((page) => page.href === bare);
}

/** The tool pages whose subject a /faq/ question is. */
export function toolPagesForQuestion(question: string): ToolPage[] {
  return TOOL_PAGES.filter((page) => page.subjectOf.includes(question));
}

/**
 * Where "Connect with SoundCloud" goes: the login page, told which tool to
 * open afterwards. The login page passes it to `/api/auth/login` as
 * `redirect_path`, which the server re-checks (`safePostLoginPath`).
 */
export function connectHref(href: string): string {
  return `/login/?next=${encodeURIComponent(`${href}/`)}`;
}
