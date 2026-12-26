# SEO audit

Tool: SEOmator CLI 8.1.0 (https://github.com/seo-skills/seo-audit-skill).
Site: https://tracktoolkit.com at commit `ae128bc`, 2026-12-25. There was no
earlier audit report in the repo.

```bash
npm i -g @seomator/seo-audit
seomator audit https://tracktoolkit.com --crawl -m 60 --concurrency 4 --format json --no-save -o audit.json
```

## Result

40 pages crawled: the 22 pages in the sitemap, and 18 `noindex` ones (the
login page once plain and ten times with a `?next=`, and 7 tool screens).

| | Failing results | On the 22 indexable pages | Score |
|---|---|---|---|
| Production, before | 304 | 64 | 94 |
| `main`, built and served locally | 294 | 64 | - |
| This branch, built and served locally | 242 | 41 | - |

Production cannot be audited "after" until this is deployed. The two local
runs are the fair comparison: same machine, same server, same 40 pages. They
leave out the 8 rules that fail only because the address is
`http://localhost` (HTTPS, certificate, sitemap host and similar). The local
`main` run is 10 lower than production because `crawl-canonical-to-noindex`
cannot fire there. Re-run the command above after the deploy.

Core Web Vitals on production, median of 5 loads each, Chromium, 390px wide,
no throttling, from one Mac:

| Page | TTFB | FCP | LCP | CLS |
|---|---|---|---|---|
| `/` | 201 ms | 752 ms | 752 ms | 0.000 |
| `/tools/` | 195 ms | 528 ms | 528 ms | 0.000 |
| `/tools/combine-playlists/` | 191 ms | 812 ms | 844 ms | 0.000 |
| `/tools/playlist-health-check/` | 187 ms | 472 ms | 480 ms | 0.000 |
| `/guides/soundcloud-500-track-playlist-limit/` | 425 ms | 1096 ms | 1096 ms | 0.000 |

All inside Google's "good" limits (LCP 2.5 s, CLS 0.1). An earlier run with
the audit tool's own browser reported 5 LCP and 5 FCP failures at about
6.5 s; the machine was overloaded and it covered only 26 of the 40 pages, so
those figures are not used. INP needs real visitors and was not measured.

## Every failing rule

"Noindex" means these 18 pages: `/login/`, `/login/?next=…` for ten tools
(`/combine/`, `/export/`, `/following-manager/`, `/like-manager/`,
`/likes-to-playlist/`, `/playlist-cloner/`, `/playlist-health-check/`,
`/playlist-keyword-search/`, `/repost-manager/`, `/set-to-playlist/`), and the
7 tool screens `/account/`, `/activity-to-playlist/`, `/downloads/`,
`/feedback/`, `/link-resolver/`, `/playlist-compare/`, `/playlist-modifier/`.
All addresses are under https://tracktoolkit.com.

### Fixed in this change

| Rule | Count | Pages | File | Fix |
|---|---|---|---|---|
| `content-description-pixel-width` | 25 | `/`, `/about/`, `/faq/`, `/tools/`, all ten `/tools/<slug>/`, `/guides/`, three of the four guides (not export-soundcloud-likes), and the 7 tool screens | `app/layout.tsx`, `app/(home)/layout.tsx`, `app/about/layout.tsx`, `app/faq/layout.tsx`, `app/tools/page.tsx`, `app/guides/page.tsx`, `lib/tool-pages.ts`, `lib/guides.ts` | shortened to 132 characters or fewer |
| `content-title-pixel-width` | 2 | `/tools/playlist-health-check/`, `/tools/playlist-keyword-search/` | `lib/tool-pages.ts` | shortened; eight other long titles too |
| `schema-present` | 4 of 22 | `/about/`, `/terms/`, `/privacy/`, `/accessibility/` | each page's `layout.tsx` | BreadcrumbList added; `/faq/` too |
| `social-og-url`, `social-og-url-canonical` | 11 + 11 of 29 | `/login/` and `/login/?next=…` | `app/login/layout.tsx` | own share tags instead of the home page's |

Paths are under `frontend-UI/src/`. `e2e/seo.spec.ts` now fails on a title
over 62 or a description over 132 characters, or a missing breadcrumb.

### Not changed, with the reason

| Rule | Count | Pages | File | Why |
|---|---|---|---|---|
| `security-csp-xss` | 40 | all | `server/middleware/security.js` | Next's static export needs inline scripts. A fix means hashing every inline script at build time. |
| `content-text-html-ratio` | 35 | `/`, `/tools/` and its ten pages, `/guides/` and its four, 18 noindex | the Next.js export | The page's data is repeated in the HTML for the router. Not a ranking factor. One more page fails after the change (36). |
| `a11y-video-captions` | 1 | `/` | `components/HeroLoop.tsx` | The video is silent and has a text label. |
| `core-h1-present`, `core-h1-single`, `a11y-main-landmark`, `content-word-count`, `content-heading-hierarchy`, `geo-semantic-html`, `geo-content-structure`, `schema-present` | 18 each | noindex | `components/AppLayout.tsx`, `app/login/page.tsx` | These show a spinner until the sign-in check returns, and are kept out of search on purpose. |
| `core-canonical-present`, `social-og-url` | 7 each | the 7 tool screens | `app/(app)/layout.tsx` | `noindex`, so neither is read. |
| `crawl-canonical-to-noindex` | 10 | `/login/?next=…` | `app/login/layout.tsx` | Correct: ten addresses, one page, none indexed. |
| `technical-www-redirect` | 7 | the 7 tool screens | - | False alarm: `www` answers 301 to the main address (checked with curl). |

## Warnings also fixed

- Guides: Article has an `image`, and its page is a declared entity
  (`components/StructuredData.tsx`). This cleared `schema-entity-dangling` on
  all 40 pages. WebSite and SoftwareApplication have an `@id` and a publisher.
- `Permissions-Policy` header on every response (`server/middleware/security.js`).
- Tool screenshots: alt text under 125 characters, and `fetchpriority="high"`.
- "Read more" links now name the tool.

Robots and the sitemap had no failures. The sitemap dates of changed pages
were updated in `lib/public-pages.ts`.

Left alone: share buttons, social profiles, postal address, ratings and
AGENTS.md (nothing true to add), and `core-nosnippet` (false alarm:
`max-snippet:-1` means no limit).

## Needs Cole

1. **Search Console:** the change of address from soundcloudtoolkit.com is
   still open. After the deploy, resubmit `sitemap.xml`.
2. **Terms page:** `GOVERNING_LAW_STATE` in `app/terms/page.tsx` still shows
   `[STATE]` to visitors and to Google.
3. **Screenshots:** five tool pages have none: Health Check, Keyword Search,
   Repost Manager, Export, Playlist Cloner.
4. **Copy to read:** the new titles and descriptions.
5. **HSTS preload** (DNS-level and hard to undo): optional, no ranking effect.
6. **CSP:** decide whether hashed inline scripts are worth the build step.

The branch was rebased after these counts were taken, onto a `main` that
adds the site footer to `/about/`, `/privacy/`, `/terms/` and
`/accessibility/`. Nothing in the fixes changed, but the totals may move by a
few when you re-run.
