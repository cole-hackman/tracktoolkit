# Review prompt: `sweep/perf-page-weight`

Review the diff of this branch against `origin/main` (`git diff origin/main...HEAD`).

## Goal of the change

Five changes to how public pages load. Each is meant to be invisible once
the page has settled: same text, same look, same behavior, same stored keys.
Any other change in behavior is a finding.

1. PostHog (`frontend-UI/src/lib/analytics.ts`) is not downloaded unless a
   key and host are set at build time; when they are, it loads after the page
   and calls made earlier are replayed.
2. The rebrand banner is in the static HTML and hidden before first paint
   for a browser that dismissed it, so it no longer shifts the page.
3. Tool screenshots and hero posters are WebP; the tool screenshot loads
   eagerly with high priority.
4. The list export preview is built from a slice of the list.
5. The landing background grid stops redrawing while off screen or hidden.

## What to look for

Report every finding, each with a file and line and a concrete way it fails.

- **Analytics.** With a key set: is any call lost, reordered, sent twice or
  sent with the wrong identity compared with the old static import? Walk
  `AuthContext.tsx` (sign-in, sign-out, a returning visitor whose stored
  identity differs), `global-error.tsx`, the feedback form and the tool
  pages. What does `get_property` answer before the module loads, and can
  that cause a wrong `reset` or a missing `identify`? Events captured before
  load: timestamps, and what happens if the module fails to load. Is
  anything still imported from `posthog-js` in a way that puts it back in
  the first-load bundle, or that could load a remote script or the session
  recorder? Are the `init` options unchanged? With no key: can any path
  trigger the dynamic import?
- **Banner.** Hydration: does the first client render match the static HTML
  in both states? A visitor who dismissed it: any flash? One who has not:
  any shift, and do the two fixed headers (`app/(home)/page.tsx`,
  `AppShell.tsx`) sit below it before hydration? `--announcement-h` after
  dismissal, after acknowledging the rebrand modal (another component, via
  `REBRAND_STATE_EVENT`), on resize, with JavaScript disabled, with
  `localStorage` blocked. Does a bump of `REBRAND_ANNOUNCEMENT_VERSION`
  still re-announce? Is the inline script safe under the CSP in
  `server/middleware/security.js`, and does it stay outside `<main>` so page
  fingerprints (`scripts/page-fingerprint.cjs`) do not move?
- **Images.** Every reference to a removed `.png` or `.jpg` is updated
  (source, e2e specs, docs, sitemap, structured data, Open Graph tags). The
  Following Manager screenshot must be the same blurred pixels, converted,
  not retaken. `alt`, `width` and `height` unchanged.
- **Export preview.** For each format, is the preview text identical to
  before for lists shorter and longer than the slice, including formats
  with a header line?
- **Grid.** Does the animation resume after scrolling back and after the tab
  becomes visible again? Is the loop ever left running twice or the observer
  leaked on unmount? Reduced motion unchanged?
- `CLAUDE.md` "Rules that hold everywhere", `.claude/rules/frontend-ui.md`
  and `docs/decisions.md` (PostHog bundled with no session recording; three
  landing animation components; storage key names).

Start with a count of findings. If there are none, say so. At most three nits.
