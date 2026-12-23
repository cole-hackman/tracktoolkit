# STATE (rewritten 2026-12-22; older entries in `docs/log/2026-12.md`)

## Now
- Last code merge is #129 (2026-12-22); `/health` names the live commit.
- CLAUDE.md is a 150-line brief with detail in `.claude/rules/` (#149).
- Flags and experiment 1 (`guided-first-run`) are merged and at 0%. The
  experiment has not started: nothing in its pre-registration has been run
  against production.
- PostHog code is merged (#129, at Cole's request) but **off**: the deploy
  build sets no `NEXT_PUBLIC_POSTHOG_KEY`, and the CSP allows no PostHog
  host. Turning it on reverses the no-analytics decision and makes the
  privacy page false until it is rewritten. That step is Cole's.

## Next
1. **Experiment 1 (Cole):** look at `/dashboard/?first-run=preview` at your
   own width; run the baseline query, choose the MDE and fill sections 8, 9
   and 16 of `docs/experiments/2026-11-activation-guided-first-run.md`; then
   set START / END / PERCENT (command in `.claude/rules/flags-experiments.md`).
2. **Write flows never run live** (they need Cole's account; steps in the
   log): the design-system pages (#110), a private-playlist clone (#103), a
   Set → Playlist create (#98, the 4,000-character description is a guess),
   a folder-mode download run, both Sort Likes players (then pick one), and
   removing a blocked track in Health Check (first live proof of the
   all-access read; then count `[playlist-rewrite] refused short read`).
3. **Node exit-137 kills:** cause unknown, quiet since #105 (2026-11-04), not
   proven fixed. Check App Service logs for `Killed`, not only Discord.
4. **Overdue, Cole only:** fill `GOVERNING_LAW_STATE` (the terms page shows
   `[STATE]`); Search Console change of address; decommission Neon (due end
   of October), DigitalOcean and Vercel; delete `keep-api-warm.yml`; rename
   the SoundCloud OAuth app and the extension listing.
5. Revisit the privacy line "the download queue … is never sent to us"
   before the download allowlist goes beyond briefed testers.
6. Code follow-ups, none started: log `PUT /api/playlists/:id` saves (the
   activation metric cannot see them); clone, compare and from-likes still
   answer 500 for SoundCloud errors; bulk-remove, bulk-add and search-tracks
   mount the limiter before the validator; comments in `soundcloud-client.js`
   and `tests/growth-ledger-restart.test.js` still say "see CLAUDE.md" for
   sections now in `.claude/rules/`.
7. Flaky e2e, not fixed: `mobile-nav.spec.ts:95`, `growth-genre.spec.ts:35`,
   `gate-usage-report.spec.ts:57` (causes in the log).
8. Strays kept on purpose: branches `codex-branding`, `feat/hypeddit-runner`
   (local only, never push: this repo is public), `feature/ai-library-chat`.
   Undecided: worktrees `feat-bulk-run` and `feat-home-stats-faq` (clean).

## Decisions
All settled decisions are in `docs/decisions.md` and are binding. Newest:
- CLAUDE.md stays the one brief, now 150 lines with detail in
  `.claude/rules/` (Cole, 2026-12-22).
- The landing page has a product loop with sample data (Cole, 2026-12-22).

## Landmines
Full list: `docs/internal/LANDMINES.md`. For the work above:
- Once the experiment runs, do not run `infra/deploy.sh` (it removes the
  flag settings) and do not edit the flag's key, variants or weights.
- A flag setting that is misread fails to off without an error; read the
  admin Experiments tab after every change.
- Run authenticated smoke tests with your own account only: refresh tokens
  are single-use, so a second stack or copy of the tokens table strands it.
- Cole's browser window is below `lg`; check UI at that width.
- Text in `docs/log/` is history: it says "not merged" about work that is.
