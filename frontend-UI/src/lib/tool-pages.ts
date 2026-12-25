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
  /** A file in /public, e.g. "/tools/combine.webp". */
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
      src: "/tools/combine-playlists.webp",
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
      src: "/tools/likes-to-playlist.webp",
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
      src: "/tools/like-manager.webp",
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
      src: "/tools/following-manager.webp",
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
      src: "/tools/set-to-playlist.webp",
      alt: "Set to Playlist in Track Toolkit: a pasted DJ set tracklist, a playlist name and the Find on SoundCloud button",
      width: 1600,
      height: 1000,
    },
  },
  {
    // app/(app)/playlist-health-check/page.tsx (isHealthy, verdict,
    // removeDeadTracks); server/routes/api.js PUT /playlists/:id
    href: "/playlist-health-check",
    name: "Health Check",
    slug: "playlist-health-check",
    heading: "Check a SoundCloud playlist for blocked and unavailable tracks",
    title: "Find Blocked and Unavailable Tracks in a SoundCloud Playlist · Health Check · Track Toolkit",
    description:
      "Scan a SoundCloud playlist for blocked, preview-only and unavailable tracks, see how much of it still plays, and remove the dead tracks in one step after a review.",
    answer:
      "Health Check scans one of your playlists and marks every track Playable, Preview Only or Blocked. One button then removes every track that isn’t fully playable, after a review step.",
    steps: [
      "Connect with SoundCloud and open Health Check.",
      "Pick the playlist to scan. Search narrows the list when you have many.",
      "Read the report: how many tracks are healthy, a percentage, and a verdict of Healthy, Needs attention or Unhealthy. The All, Healthy and Issues filters show each group.",
      "Choose Remove Dead Tracks, check the list in the review step and confirm.",
    ],
    limits: [
      "A track counts as healthy only when it is fully playable. Preview-only tracks count as issues and are removed together with the blocked ones.",
      "The button removes every track with an issue. There is no per-track choice, so if you want to keep a preview-only track, edit the playlist another way.",
      "It never empties a playlist: when no track is healthy nothing is removed, and you delete the playlist on SoundCloud instead.",
      "When SoundCloud returns fewer tracks than the playlist counts (deleted or private entries), removing is turned off for that playlist, so a partial read can’t drop tracks.",
      "A removal can’t be undone from Track Toolkit. The review step lets you save the list of removed tracks as a CSV file first.",
      "Only the playlist changes. The tracks stay on SoundCloud and in your likes.",
      "One playlist per scan.",
    ],
    questions: [
      "What happens to my original playlists?",
      "Does Track Toolkit work with private playlists?",
      "How secure is my SoundCloud account?",
      "Is Track Toolkit free to use?",
    ],
    subjectOf: [],
    related: ["/playlist-keyword-search", "/combine"],
    screenshot: null,
  },
  {
    // app/(app)/playlist-keyword-search/page.tsx (PAGE_SIZE, MAX_*);
    // server/lib/playlist-search.js; server/routes/api.js GET
    // /playlists/search-tracks, POST /playlists/tracks/bulk-remove and bulk-add
    href: "/playlist-keyword-search",
    name: "Keyword Search",
    slug: "playlist-keyword-search",
    heading: "Remove a track or an artist from all your SoundCloud playlists",
    title: "Remove a Track or Artist From Every SoundCloud Playlist · Keyword Search · Track Toolkit",
    description:
      "Search the track titles and artist names in all your SoundCloud playlists, see every playlist a match is in, then remove the matches in bulk or copy them into another playlist.",
    answer:
      "Keyword Search looks through the track titles and artist names in your playlists and lists every playlist each match is in. Select the matches and remove them in bulk, or copy them into another playlist.",
    steps: [
      "Connect with SoundCloud and open Keyword Search.",
      "Enter a keyword of at least 2 characters. Separate terms with commas to match any of them.",
      "Under Where to search, choose All playlists or one playlist, then Search. All playlists are searched 20 at a time; Next moves on to the following 20.",
      "Select the matches, or Select all. Choose Remove and confirm, or pick a playlist under Copy selected tracks to and choose Copy.",
    ],
    limits: [
      "A keyword matches when a track’s title or its uploader’s name contains it.",
      "One removal takes up to 200 tracks across 20 playlists, and one copy up to 200 different tracks. For more, deselect some and repeat.",
      "A search shows up to 2,000 matches and says so when there are more.",
      "When a playlist holds the same track twice, both copies are removed together, and the row says so.",
      "Removing takes the tracks out of those playlists only. They stay on SoundCloud and in your likes. It can’t be undone from Track Toolkit.",
      "A playlist that can’t be read in full is not rewritten: it is reported, and its matches stay listed and selected.",
      "Copying skips tracks the target playlist already has and stops when it reaches 500 tracks.",
    ],
    questions: [
      "How do I remove a track or an artist from all my playlists at once?",
      "What happens to my original playlists?",
      "Does Track Toolkit work with private playlists?",
      "Is Track Toolkit free to use?",
    ],
    subjectOf: ["How do I remove a track or an artist from all my playlists at once?"],
    related: ["/playlist-health-check", "/combine"],
    screenshot: null,
  },
  {
    // app/(app)/repost-manager/page.tsx (CHUNK, keep-list);
    // server/routes/api.js bulk repost removal
    href: "/repost-manager",
    name: "Repost Manager",
    slug: "repost-manager",
    heading: "Remove SoundCloud reposts in bulk",
    title: "Remove SoundCloud Reposts in Bulk · Repost Manager · Track Toolkit",
    description:
      "Remove SoundCloud reposts in bulk: search and sort your reposted tracks and playlists, select many at once or keep only chosen artists, and remove the rest after a review step.",
    answer:
      "Repost Manager lists the tracks and playlists you have reposted, lets you search and sort them, and removes everything you select in one run.",
    steps: [
      "Connect with SoundCloud and open Repost Manager.",
      "Search your reposts by title or artist, and sort them by Most Recent, Oldest First or A → Z.",
      "Select the reposts to remove. Or open Auto-select and list the artists or titles to keep, one per line: everything else in the current view is selected, up to a limit if you set one.",
      "Choose Remove Reposts, check the list in the review step and confirm.",
    ],
    limits: [
      "A removed repost can’t be put back from Track Toolkit. The review step lets you save the selection first.",
      "Reposts are removed in batches of 100. If SoundCloud starts limiting your account, the run stops and says how many were removed, so you can finish later.",
      "Auto-select only selects. Nothing is removed until you confirm.",
      "Only your reposts change: they leave your profile. The tracks and playlists themselves, and your likes, are not touched.",
    ],
    questions: [
      "Can I unlike, unfollow or remove reposts in bulk?",
      "Can I export my likes, playlists or followings?",
      "How secure is my SoundCloud account?",
      "Is Track Toolkit free to use?",
    ],
    subjectOf: ["Can I unlike, unfollow or remove reposts in bulk?"],
    related: ["/like-manager", "/following-manager"],
    screenshot: null,
  },
  {
    // app/(app)/export/ (hub and four pages); lib/export.ts (formats, CSV
    // headers); lib/export-config.ts
    href: "/export",
    name: "Export",
    slug: "export",
    heading: "Export your SoundCloud likes, playlists, followings and reposts",
    title: "Export SoundCloud Likes, Playlists and Followings to Text or CSV · Track Toolkit",
    description:
      "Save your SoundCloud likes, a playlist, the accounts you follow or your reposts as a text file or CSV, for DJ library matching, spreadsheets or an AI assistant.",
    answer:
      "Export saves your likes, a playlist, the accounts you follow or your reposts as a text file or a CSV, for matching against a DJ library, opening in a spreadsheet or pasting into an AI assistant.",
    steps: [
      "Connect with SoundCloud and open Export.",
      "Choose Export Likes, Export Playlist, Export Followings or Export Reposts. For a playlist, pick which one.",
      "Load the list and choose a format. Tracks come as Title - Artist lines, the same with each track’s URL, URLs only, or CSV.",
      "Check the preview and choose Download.",
    ],
    limits: [
      "It exports lists, not audio. For files an artist offers, use Downloads.",
      "A track CSV has four columns: title, artist, permalink_url and track_id.",
      "A followings CSV has username, display_name, permalink_url, followers_count, track_count and user_id.",
      "A reposts CSV has type, title, artist, permalink_url, created_at and id.",
      "One playlist per export.",
      "Nothing on your SoundCloud account is changed: Export only reads.",
    ],
    questions: [
      "Can I export my likes, playlists or followings?",
      "Can I download tracks from SoundCloud?",
      "Can I download the data you hold about me?",
      "Is Track Toolkit free to use?",
    ],
    subjectOf: ["Can I export my likes, playlists or followings?"],
    related: ["/likes-to-playlist", "/like-manager"],
    screenshot: null,
  },
  {
    // app/(app)/playlist-cloner/page.tsx; server/routes/api.js POST
    // /playlists/clone (writeClonePlaylists) and POST /users/likes/clone
    href: "/playlist-cloner",
    name: "Playlist Cloner",
    slug: "playlist-cloner",
    heading: "Copy a SoundCloud playlist to your account",
    title: "Copy a SoundCloud Playlist to Your Account · Playlist Cloner · Track Toolkit",
    description:
      "Paste the link to a SoundCloud playlist and get your own copy of it. Playlist Cloner can also copy the public likes of someone you follow into playlists on your account.",
    answer:
      "Paste the link to a SoundCloud playlist and Playlist Cloner makes a copy of it on your account. It can also copy every public like of someone you follow into playlists of your own.",
    steps: [
      "Connect with SoundCloud and open Playlist Cloner.",
      "Paste the playlist’s link: a public playlist, one of your own private playlists, or a private playlist’s secret link.",
      "Name the copy if you like. Left blank, it is called “Clone of” and the original’s name.",
      "Choose Clone Playlist. To copy someone’s likes instead, paste their profile link in the second form and choose Clone Likes.",
    ],
    limits: [
      "Blocked and unplayable tracks are left out, and the result says how many of the original’s tracks were copied.",
      "Past 500 tracks the copy is split into “Your title (1/2)”, “(2/2)” and so on.",
      "A copy of a private playlist is private too. That includes one cloned from a secret link.",
      "Private tracks by other accounts in a shared playlist may be refused by SoundCloud. The result counts them.",
      "Cloning likes works for someone you follow, or your own profile, and copies public likes only.",
      "The original is never changed, and later changes to it don’t reach your copy.",
      "The copy’s description says where it was cloned from. You can edit it on SoundCloud.",
    ],
    questions: [
      "Does Track Toolkit work with private playlists?",
      "What happens to my original playlists?",
      "Can I merge playlists with more than 500 tracks?",
      "Is Track Toolkit free to use?",
    ],
    subjectOf: ["Does Track Toolkit work with private playlists?"],
    related: ["/combine", "/playlist-health-check"],
    screenshot: null,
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
