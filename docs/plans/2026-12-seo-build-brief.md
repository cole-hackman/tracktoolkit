# Brief: build the search traffic plan (2026-12-09)

Written for an Opus 5.5 cloud session. Cole asked for the whole of
`docs/plans/2026-12-seo-plan.md` to be built; that plan is the spec and
this brief is how to carry it out here.

<context>
Track Toolkit (tracktoolkit.com) has six indexable pages. Every tool page
sits in `frontend-UI/src/app/(app)`, behind sign-in and `noindex`, so
nothing on the site can rank for "merge soundcloud playlists" or "bulk
unlike soundcloud". The plan fixes that with public per-tool pages first,
then linking, a few guides, structured data and small fixes.

Read these before writing code, in this order:
1. `docs/plans/2026-12-seo-plan.md`: the spec. Its sections 1 to 5 are
   the work.
2. `CLAUDE.md` at the repo root: architecture, the full check, the UI
   primitives, the e2e harness and the no-third-party-scripts rule.
3. `docs/internal/STATE.md`, the Decisions section. Settled decisions are
   load-bearing; the ones this work touches are listed under constraints.
4. `docs/internal/DESIGN-SYSTEM.md` for page structure.
5. The code the plan names: `frontend-UI/src/lib/seo.ts` (`pageMetadata`),
   `lib/nav.ts`, `lib/faq.ts`, `components/StructuredData.tsx`,
   `app/(home)/page.tsx`, `app/faq/page.tsx`, `public/sitemap.xml`,
   `public/llms.txt`, `e2e/seo.spec.ts`, and the login flow's
   `post_login_path` handling in `server/routes/auth.js`
   (`safePostLoginPath`).

PR #136 (the plan, the `lib/faq.ts` single source and the landing-page
changes this work builds on) was merged to `main` on 2026-12-09. This
brief was committed after that merge, on `feat/home-stats-faq` only.
</context>

<task>
Build plan sections 1 to 5 on a new branch `feat/seo-tool-pages`, cut from
`origin/main`, and open one PR against `main`. Make its first commit this
brief, taken from the old branch
(`git checkout origin/feat/home-stats-faq -- docs/plans/2026-12-seo-build-brief.md`),
so the brief lands on `main` with the work.

1. **Five public tool pages** (plan section 1): Combine, Likes →
   Playlist, Like Manager, Following Manager, Set → Playlist. One shared
   page component and one data module keyed by the `lib/nav.ts` href, so
   the sidebar, dashboard and public pages cannot drift. Each page has
   one `h1` in the words people search, a short answer, a "Connect with
   SoundCloud" button that lands in the tool after login, how it works,
   the limits that matter, three to five questions taken from
   `lib/faq.ts` (reused, not rewritten), and links to related tool pages
   and `/faq/`. Metadata through `pageMetadata()`, each page in
   `sitemap.xml` and in `seo.spec.ts`'s `PUBLIC_PAGES`. Pick the URL
   shape (the plan suggests `/tools/<slug>/`) and keep it stable.
2. **Internal linking** (section 2): the home page's feature cards point
   at the public tool pages where one exists, tool pages link to each
   other and to `/faq/`, matching `/faq/` answers link to their tool
   page, and the footer gets a Tools column.
3. **Guides** (section 3): the four evergreen guides under `/guides/`,
   each ending in the tool that solves the problem. The plan gated these
   on Search Console data; Cole has asked for the whole plan, so write
   them now and keep each one short and factual.
4. **Structured data** (section 4): `BreadcrumbList` on tool pages and
   guides. Keep FAQPage on `/faq/` and SoftwareApplication with its free
   offer as they are.
5. **Small fixes** (section 5): the `/faq/` meta description leads with
   the tools; `sitemap.xml` `lastmod` is generated at build time from the
   public routes, or a test fails when a page changes without its date
   moving (your choice, say which and why); `llms.txt` gains Set →
   Playlist, Repost Manager and the new pages.

Section 6 (off-site) and Measuring are Cole's to do. List them for him in
the PR description as a short checklist, and add to it the Search Console
steps that follow from this PR (submit the sitemap, request indexing of
the new URLs).
</task>

<constraints>
- **Every claim on a page must match the code.** Limits, counts, what is
  changed and what is never changed: read the route or lib before you
  write the sentence, and reuse `lib/faq.ts` wording where it already
  says it. Search volumes are unverified; do not state any.
- **No fabricated social proof or mock-ups** (STATE.md Decisions,
  2026-07-09): no invented testimonials, ratings, user names or usage
  figures, and no `aggregateRating`. The plan wants a real screenshot per
  tool page, which needs a signed-in SoundCloud account this session does
  not have. Give the page component an optional screenshot slot that is
  null by default, like `HERO_SHOT` in `app/(home)/page.tsx`, and list in
  the PR description the exact screenshot each page needs so Cole can
  take it.
- **No third-party scripts, styles, fonts or analytics.** The CSP and
  `tests/security-headers.test.js` enforce this; nothing here needs one.
- **Public numbers come from `lib/public-stats.ts`** and round down, as
  the landing page does. Do not add a second definition.
- Settled naming: nav "Get started" → landing "Connect with SoundCloud"
  → login "Continue with SoundCloud". The old name "SoundCloud Toolkit"
  may appear only where the rebrand FAQ and the FAQ title already allow
  it.
- Build controls from the primitives in CLAUDE.md (Field, Dialog,
  IconButton, PageContainer/PageHeader) and colours from the HSL tokens.
  Keep `robots.txt` and the `noindex` on `(app)` as they are; the new
  pages live outside `(app)`.
- Scope is plan sections 1 to 5. No server changes unless the
  post-login path to a tool needs one, and if it does, say why in the PR.
</constraints>

<environment>
- The shell may export `NODE_ENV=development`, `DATABASE_URL`, `APP_URL`
  or `APP_URLS`. Run the build as `NODE_ENV=production npm run build`,
  and the root suite with those four unset
  (`env -u DATABASE_URL -u NODE_ENV -u APP_URL -u APP_URLS npm test`);
  the test guard refuses a hosted database by design.
- `next/font/google` fetches fonts at build time and Playwright needs its
  browsers. If the environment's network blocks either, say so in the
  report as the blocker and label that check not done. Do not swap fonts
  or skip specs to get green.
- Set `E2E_PORT` to a free port before `npm run test:e2e`.
</environment>

<done>
1. The full check from CLAUDE.md passes: root `npm test`, then in
   `frontend-UI` `npm run lint`, `npm run build`, `npm run contrast`,
   `npm run test:e2e`, with new e2e coverage for the new pages (indexable,
   canonical and `og:url` correct, listed in the sitemap, BreadcrumbList
   present, the Connect button's target, no horizontal overflow, zero
   serious or critical axe violations at all four widths).
2. Every new or changed page captured with Playwright at 1280 and 390 and
   looked at: hierarchy, wrapping, spacing and dark mode. Fix what looks
   wrong, then re-capture.
3. `docs/plans/2026-12-seo-plan.md` gains a status line per section
   (built, Cole's, or not done with the reason).
4. Commits and the PR are written as Cole: Conventional Commits, subject
   at most 50 characters, imperative, lowercase, no period, one logical
   change per commit. No mention of Claude, AI or any tool, no
   Co-Authored-By, no "Generated with" line, no emoji. PR description
   under about ten lines plus Cole's checklist.
5. Stop at the open PR. Do not merge it and do not push to `main`:
   merging to `main` deploys, and the project has no ship policy on
   `main` yet.

Report back with the PR link first, then each result labelled verified,
local only, or not done, the screenshots Cole needs to take, and any
fact you could not confirm from the code.
</done>

<how_turns_end>
This runs unattended. A message with no tool call ends your turn and
stops the work. While items above are still open, keep going: put a
status note in the same message as your next tool call, carry on with
whatever does not depend on an open question, and record questions for
Cole in the PR description instead of stopping to ask. Stop only when the
PR is open and the report is written, or when nothing can move without
Cole. This does not change the rule against merging or pushing to `main`.
</how_turns_end>
