/**
 * The FAQ, one list. `/faq` renders every entry and emits all of them as
 * FAQPage JSON-LD; the landing page shows `LANDING_FAQS`, a few of the same
 * entries. Edit an answer here and both pages change.
 *
 * `answer` is plain text: it goes into the JSON-LD verbatim. `link` is shown
 * on the page under the answer and is not part of the structured data.
 *
 * Every statement here has to be true of the code. Before changing one,
 * check it against CLAUDE.md, the privacy page (`app/privacy/page.tsx`) and
 * the Account page, which say the same things in more detail.
 */

export interface FaqLink {
  href: string;
  label: string;
}

export interface FaqEntry {
  question: string;
  answer: string;
  link?: FaqLink;
}

const ACCOUNT_LINK: FaqLink = { href: "/account/", label: "Open the Account page" };
const PRIVACY_LINK: FaqLink = { href: "/privacy/", label: "Read the Privacy Policy" };

/** Always expanded on /faq#rebrand: the content people arrive looking for. */
export const REBRAND_FAQS: FaqEntry[] = [
  {
    question: "Is Track Toolkit the same as SC Toolkit / SoundCloud Toolkit?",
    answer:
      "Yes. It's the same product, the same tools, the same account, and the same data — there's nothing to set up again.",
  },
  {
    question: "Why did the name change?",
    answer:
      "SoundCloud's API Terms of Use don't allow “SoundCloud” or a derivation of it in an app's name or domain, and the product was called SoundCloud Toolkit. SoundCloud still shows up wherever it's factual — you connect with SoundCloud, and every tool acts on your SoundCloud account. Track Toolkit is not affiliated with SoundCloud.",
  },
  {
    question: "Do I need to log in again?",
    answer:
      "Once. Sessions were reset when the site moved on 2026-09-20, so you'll see the same “Continue with SoundCloud” button and approve access one more time.",
  },
  {
    question: "What happens to my soundcloudtoolkit.com links and bookmarks?",
    answer:
      "They redirect to the same page on tracktoolkit.com, path and query included — update bookmarks whenever it's convenient. A page that no longer exists shows a “That page isn't here” page with links back into the app.",
  },
  {
    question: "Did anything change about my data?",
    answer:
      "No. The Privacy Policy says exactly what's stored, and the Account page has your own data and the deletion options.",
    link: PRIVACY_LINK,
  },
];

export const ACCOUNT_FAQS: FaqEntry[] = [
  {
    question: "What's the difference between logging out, disconnecting and deleting my account?",
    answer:
      "Logging out only ends your session in this browser; your account stays and you can log back in any time. Disconnecting (on the Account page) signs you out, hands access back to SoundCloud and deletes your saved sign-in right away; the rest of your Track Toolkit data is kept for 6 days in case you sign back in, then deleted. Deleting your account removes everything stored with it immediately and cannot be undone. None of the three changes your SoundCloud account or your playlists.",
    link: ACCOUNT_LINK,
  },
  {
    question: "How do I disconnect Track Toolkit from my SoundCloud account?",
    answer:
      "Choose Disconnect on the Account page: it ends our access and deletes your saved sign-in at once. You can also revoke access in SoundCloud's own settings (Settings → Connected apps). That ends our access too, but SoundCloud doesn't tell us, so we only notice the next time you use Track Toolkit; until then your account stays, and an account with no sign-in for 24 months is deleted. To have your data deleted on a schedule you know, disconnect or delete from the Account page.",
    link: ACCOUNT_LINK,
  },
  {
    question: "How do I delete my Track Toolkit account?",
    answer:
      "Open the Account page and choose Delete account. It happens immediately and cannot be undone. It's separate from disconnecting on SoundCloud.",
    link: ACCOUNT_LINK,
  },
  {
    question: "What does deleting my account remove?",
    answer:
      "Everything stored with your account: your profile basics, saved sign-in tokens, operation history, Growth history and feedback. Public catalog entries about tracks and playlists aren't tied to your account and stay. Your SoundCloud account and playlists are not affected.",
    link: PRIVACY_LINK,
  },
  {
    question: "Can I download the data you hold about me?",
    answer:
      "Yes. On the Account page, choose Download my data: you get everything keyed to your account as a JSON file.",
    link: ACCOUNT_LINK,
  },
];

export const TOOL_FAQS: FaqEntry[] = [
  {
    question: "Is Track Toolkit free to use?",
    answer: "Yes. Every tool is free to use, with no paid plan and no ads.",
  },
  {
    question: "Do I need a SoundCloud Go+ or Pro subscription?",
    answer:
      "No. Track Toolkit works with every SoundCloud account, including free ones, and no feature needs a paid subscription.",
  },
  {
    question: "Is Track Toolkit affiliated with SoundCloud?",
    answer:
      "No. Track Toolkit is an independent project, not affiliated with or endorsed by SoundCloud. It works through SoundCloud's public API, and you sign in with SoundCloud's official login.",
  },
  {
    question: "How secure is my SoundCloud account?",
    answer:
      "You sign in with SoundCloud's official login (OAuth), so we never see or store your password. The sign-in tokens SoundCloud gives us are encrypted at rest with AES-256-GCM, and every SoundCloud request goes through our server, so the tokens never reach your browser. You can disconnect at any time from the Account page.",
  },
  {
    question: "Can I merge playlists with more than 500 tracks?",
    answer:
      "Yes. SoundCloud caps a playlist at 500 tracks, so when Combine produces more than that it splits the result into several playlists named “Your title (1/3)”, “(2/3)” and so on, and no track is dropped. Likes → Playlist splits the same way. When you merge into an existing playlist, it is filled up to 500 and the rest goes into new playlists named “(Part 2)”, “(Part 3)”; a playlist that already holds more than 500 tracks can't be a merge target.",
  },
  {
    question: "What happens to my original playlists?",
    answer:
      "By default nothing: Combine, Likes → Playlist, Set → Playlist and the Playlist Cloner make new playlists. A playlist you already have changes only when you ask for it — merging into an existing playlist, ticking “Delete source playlists after merge”, saving in the Playlist Modifier, or removing tracks in Health Check or Keyword Search. Before rewriting a playlist, Track Toolkit reads all of it and refuses to save if SoundCloud returned fewer tracks than the playlist holds, so a bad read can't drop tracks. Source playlists are only deleted when every one of their tracks made it into the merged playlist.",
  },
  {
    question: "What is Set → Playlist?",
    answer:
      "Paste a DJ set's tracklist and get it back as one SoundCloud playlist, in set order, with the tracklist in the description. It reads the text you copy from a 1001Tracklists page, plain “Artist - Title” lines, or SoundCloud track links, up to 150 different tracks at a time. Only confident, fully playable matches are picked for you; anything else waits for your choice, and every line that isn't added is listed with the reason.",
  },
  {
    question: "How do I remove a track or an artist from all my playlists at once?",
    answer:
      "Use Keyword Search. It looks through the track titles and artist names in your playlists (separate terms with commas to match any of them), shows every playlist each match is in, and lets you remove the matches in bulk or copy them into another playlist.",
  },
  {
    question: "Can I unlike, unfollow or remove reposts in bulk?",
    answer:
      "Yes. Like Manager, Following Manager and Repost Manager let you search, select many items at once and remove them together. Large runs take a few minutes, because requests are paced to stay within SoundCloud's rate limits.",
  },
  {
    question: "Can I see who doesn't follow me back?",
    answer:
      "Yes. The Following Manager compares your followers and following lists to show who doesn't follow you back. You can then bulk unfollow to clean up your social graph.",
  },
  {
    question: "Can I download tracks from SoundCloud?",
    answer:
      "Only what the artist offers. Downloads goes through your liked tracks or a playlist and labels each track: SoundCloud's own download (enabled by the artist), a free-download gate such as Hypeddit or ToneDen, a store page, a pre-order, or nothing. Tracks with SoundCloud's own download save in one click, and the file comes straight from SoundCloud to your browser without passing through our server. Track Toolkit never gets around a download the artist hasn't offered.",
  },
  {
    question: "Can I export my likes, playlists or followings?",
    answer:
      "Yes. The Export tool saves your likes, playlists, followings and reposts as text or CSV, for matching against a DJ library, pasting into an AI assistant, or opening in a spreadsheet.",
  },
  {
    question: "What is Activity → Playlist?",
    answer:
      "Activity → Playlist pulls the latest tracks from your SoundCloud activity feed — songs recently posted by artists you follow — and lets you save them as a playlist before they get buried in your feed.",
  },
  {
    question: "Does Track Toolkit work with private playlists?",
    answer:
      "Yes. The tools work with your public and private playlists alike, and a copy of a private playlist made with the Playlist Cloner is private too.",
  },
  {
    question: "Why does a new playlist's description mention Track Toolkit?",
    answer:
      "Playlists created by the tools end their description with one line saying they were made with Track Toolkit, with a link to the site. It's an ordinary description, so you can edit or remove it on SoundCloud.",
  },
  {
    question: "Does it work on my phone?",
    answer:
      "Yes. Track Toolkit runs in the browser on phones, tablets and computers, and there's nothing to install.",
  },
];

export const PRIVACY_FAQS: FaqEntry[] = [
  {
    question: "What does Track Toolkit store about me?",
    answer:
      "Your SoundCloud profile basics (ID, username, avatar), encrypted sign-in tokens, and a log of the operations you run. The Privacy Policy lists everything we keep, including cached copies of your library and your Growth history.",
    link: PRIVACY_LINK,
  },
  {
    question: "How long do you keep my data?",
    answer:
      "Your account and its operation history are kept while your account exists. Saved sign-in tokens are deleted when you disconnect or delete your account. Cached copies of your library last 7 days, Growth history 12 months and feedback 24 months. An account with no sign-in for 24 months is deleted with everything keyed to it, and after a disconnect the rest of your data is deleted 6 days later.",
    link: PRIVACY_LINK,
  },
  {
    question: "Do you use analytics cookies or trackers?",
    answer:
      "No cookies, no advertising and no session recording. We use one analytics service, PostHog, to see which pages and tools are used and where errors happen, and we keep a first-party log of which tools you run. Both are described in the Privacy Policy.",
  },
];

/**
 * Rendered by hand on /faq (they carry a mail link, which is not a page
 * href), but listed here so the JSON-LD is built from the same text.
 */
export const SUPPORT_FAQS: FaqEntry[] = [
  {
    question: "How do I report a bug or ask for a feature?",
    answer:
      "Use the feedback form to send a bug report or feature request — it's the fastest way to get it in front of Cole. You can also email support directly.",
  },
  {
    question: "How do I contact support?",
    answer:
      "Email support and include your SoundCloud username and the tool you were using so we can help faster. We usually respond within a few days.",
  },
];

/** Everything /faq shows, in page order: the FAQPage JSON-LD. */
export const ALL_FAQS: FaqEntry[] = [
  ...REBRAND_FAQS,
  ...ACCOUNT_FAQS,
  ...TOOL_FAQS,
  ...PRIVACY_FAQS,
  ...SUPPORT_FAQS,
];

function pick(list: FaqEntry[], question: string): FaqEntry {
  const entry = list.find((candidate) => candidate.question === question);
  if (!entry) throw new Error(`No FAQ entry: ${question}`);
  return entry;
}

/** The landing page's teaser, in the order it shows them. */
export const LANDING_FAQS: FaqEntry[] = [
  { ...pick(REBRAND_FAQS, "Is Track Toolkit the same as SC Toolkit / SoundCloud Toolkit?"), link: { href: "/faq/#rebrand", label: "Read the rebrand FAQ" } },
  pick(TOOL_FAQS, "Is Track Toolkit free to use?"),
  pick(TOOL_FAQS, "Is Track Toolkit affiliated with SoundCloud?"),
  pick(TOOL_FAQS, "How secure is my SoundCloud account?"),
  pick(TOOL_FAQS, "Can I merge playlists with more than 500 tracks?"),
  pick(TOOL_FAQS, "What happens to my original playlists?"),
];
