# Search traffic plan (2026-12-09)

Status: sections 1 to 5 built on `feat/seo-tool-pages` (2026-12-09), at
Cole's request; section 6 and Measuring are Cole's. Each section below
carries its own status line.

## Recommendation

**Build public, indexable per-tool pages before any blog.** Start with five:
Combine, Likes → Playlist, Like Manager (bulk unlike), Following Manager
(who doesn't follow back) and Set → Playlist.

The reason: today the site has **six indexable pages** (`/`, `/about/`,
`/faq/`, `/privacy/`, `/terms/`, `/accessibility/`). Every tool page lives in
`(app)`, whose layout sets `noindex`, and sits behind sign-in. So when someone
searches "merge soundcloud playlists" or "bulk unlike soundcloud", there is no
page on this site that is about that and that Google may show. The home page
tries to rank for all of them at once. Those searches name a task the person
wants done now; a page that does the task (explains it, shows it, and has a
"Connect with SoundCloud" button that lands in the tool) fits that intent
better than an article about it. A blog adds pages that answer questions; it
does not fix the missing page for each thing the product does.

## What exists now (read 2026-12-09)

- Per-route metadata through `pageMetadata()` (`lib/seo.ts`): title,
  description, canonical, Open Graph and Twitter per public page. Good.
- `robots.txt` disallows only `/api/` and `/admin`; app pages are kept out by
  `noindex`, which crawlers can read. Correct, pinned by `e2e/seo.spec.ts`.
- `sitemap.xml` is hand-written, six URLs, `lastmod` by hand.
  `seo.spec.ts` fails if a sitemap URL is not in its `PUBLIC_PAGES` list, so a
  new public page has to be added in both.
- JSON-LD (`components/StructuredData.tsx`): Organization, SoftwareApplication
  (free offer), WebSite (no SearchAction, on purpose) on `/` and `/faq/`, plus
  FAQPage on `/faq/` built from `lib/faq.ts`.
- `public/llms.txt` summarises the product for AI assistants.
- `public/google9c64ef8f09c632fb.html` is a Search Console verification file,
  so Search Console is presumably set up. It is the measurement tool for all
  of this (see Measuring).
- Constraint: no third-party scripts or analytics
  (`tests/security-headers.test.js`). Nothing below needs one.

## Plan, in priority order

### 1. Per-tool public pages (the recommendation)

**Status: built.** Five pages at `/tools/<slug>/` (`combine-playlists`,
`likes-to-playlist`, `like-manager`, `following-manager`,
`set-to-playlist`) plus a `/tools/` index, from `lib/tool-pages.ts` (keyed
by the `NAV` href; the build fails if a name drifts from `NAV`) and one
`components/public/ToolPage.tsx`. Connect goes to `/login/?next=<tool>/`,
which the login page passes to `/api/auth/login` as `redirect_path`; no
server change. Screenshot slot is null on every page until Cole takes real
ones.

One static page per tool at a stable public path, for example
`/tools/combine-playlists/`, outside `(app)` so it is indexable. Each page:

- one `h1` naming the task in the words people search ("Merge SoundCloud
  playlists"), a two-line answer, then a "Connect with SoundCloud" button
  whose post-login path is the tool;
- how it works in three or four steps, with a real screenshot (the
  `HERO_SHOT` rule applies: no mock-ups passed off as the product);
- the limits that matter, stated plainly (500-track split, rate-limit pacing,
  what is never changed) — these are also what people search for;
- three to five questions from `lib/faq.ts` for that tool, reused, not
  rewritten (on-page only; see Structured data);
- links to the two or three related tool pages and to `/faq/`.

Metadata from `pageMetadata()`, an entry in `sitemap.xml` and in
`seo.spec.ts`'s `PUBLIC_PAGES`. Tool content can live next to `lib/nav.ts`
(one module mapping a nav `href` to its public slug and copy) so the sidebar,
dashboard and public pages cannot drift.

Candidate searches per page (volumes unverified; check them in Search
Console's queries report or a keyword tool before writing copy):

| Page | Searches it should answer |
|------|---------------------------|
| Combine | merge soundcloud playlists, combine soundcloud playlists, soundcloud playlist 500 track limit |
| Likes → Playlist | soundcloud likes to playlist, export soundcloud likes |
| Like Manager | bulk unlike soundcloud, unlike all songs soundcloud |
| Following Manager | soundcloud who doesn't follow back, mass unfollow soundcloud |
| Set → Playlist | 1001tracklists to soundcloud playlist, dj set tracklist playlist |

Second batch, built 2026-12-22 at Cole's request (before any impression
data): Health Check (`playlist-health-check`), Keyword Search
(`playlist-keyword-search`), Repost Manager (`repost-manager`), Export
(`export`) and Playlist Cloner (`playlist-cloner`). Their screenshot slots
are null until Cole takes them. Export and Playlist Cloner have no feature
card on the home page; the footer and `/tools/` link to them.

Cost: five pages of copy and screenshots, one shared page component, one
data module. No server change: Express already serves any route in `out/`.

### 2. Internal linking (small, do with 1)

**Status: built.** Home feature cards, tool pages to each other and to
`/faq/`, `/faq/` answers to the tool they are about (`subjectOf`), and a
shared footer (`components/public/SiteFooter.tsx`) with Tools and Guides
columns on the home page, `/faq/`, the tool pages and the guides.

- The home page's feature cards link to `/combine` and friends, which are
  `noindex` pages behind sign-in. Point them at the public tool pages instead;
  the public page's button then leads into the tool.
- Each tool page links to its neighbours and to `/faq/`; `/faq/` answers link
  to the matching tool page.
- Footer: a "Tools" column listing the public tool pages.

### 3. Guides, only for problem searches (after 1, and only a few)

**Status: built**, all four, without waiting for Search Console data (Cole
asked for the whole plan). Under `/guides/` with an index; registry in
`lib/guides.ts`.

Not a dated blog. A handful of evergreen guides under `/guides/` for searches
that describe a problem rather than a tool, each ending in the tool that
solves it:

- "SoundCloud's 500-track playlist limit, and how to get past it"
- "How to remove blocked or deleted tracks from SoundCloud playlists"
- "How to turn a 1001Tracklists set into a SoundCloud playlist"
- "How to back up or export your SoundCloud likes"

Write one only when Search Console shows impressions for that problem (on the
home page or a tool page) that no page answers well. A blog with a posting
cadence is a commitment that decays when it stops; four maintained guides
do not.

### 4. Structured data

**Status: built.** BreadcrumbList on the tool pages and guides (from the
same list as the visible trail). FAQPage on `/faq/` and SoftwareApplication
with its free Offer unchanged; no `aggregateRating`, no HowTo.

- Keep FAQPage on `/faq/`, but expect nothing from it in search results:
  since August 2023 Google shows FAQ rich results only for well-known
  government and health sites. It still costs nothing and other engines and
  assistants read it.
- Add `BreadcrumbList` to tool pages and guides (Home › Tools › Combine).
- Keep SoftwareApplication with the free Offer. Do **not** add
  `aggregateRating` without real, on-page reviews (the "no fabricated social
  proof" decision applies, and Google treats invented ratings as spam).
- HowTo markup is no longer shown by Google (2023); skip it.

### 5. Small fixes worth doing anyway

**Status: built.** `/faq/` description leads with the tools. `sitemap.xml`
is generated at build time (`app/sitemap.ts`) from `lib/public-pages.ts`,
whose `lastmod` dates sit beside a fingerprint of each page's text;
`e2e/seo.spec.ts` fails when the text changes and the entry does not.
`llms.txt` lists Set → Playlist, Repost Manager, the tool pages and guides.
The playlist footer is unchanged.

- `/faq/` meta description still leads with the rename. Lead with the tools
  and keep the old names (the decision allows them in this title and
  description).
- `sitemap.xml` `lastmod` is hand-edited and easy to forget; generate it at
  build time from the public routes, or add a test that each changed page's
  date moved.
- `llms.txt`: add Set → Playlist and Repost Manager to "Key tools", and list
  the tool pages once they exist.
- The playlist footer ("Created using Track Toolkit. Try it for free …") is
  already on every playlist the tools create; it is the site's widest
  referral source. Keep it.

### 6. Off-site (Cole, not code)

**Status: Cole's.**

Answer the recurring Reddit and forum threads about the 500-track limit,
bulk unliking and follow-back checking with a link to the matching tool page;
a tool page is a better link target than the home page. The README badges
already link the live site.

## Measuring, without analytics

**Status: Cole's.**

- **Google Search Console** (verification file is already in `public/`):
  impressions, clicks and queries per page. This is the scorecard for every
  step above. Bing Webmaster Tools is the same for Bing and is fed by
  IndexNow if wanted later.
- **App Service HTTP logs**: requests per public path and `Referer`, from the
  logs that already exist, with no script on the page.
- **Sign-ups**: `lifetimeUsers` from `/api/stats/public`, day by day.

Check four weeks after the tool pages ship: are they indexed (Search Console
→ Pages), which queries they show for, and whether their clicks exceed the
home page's for the same queries.
