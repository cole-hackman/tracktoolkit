# Review rules

- In this repo, failure looks like: a SoundCloud write the user did not ask for;
  a playlist rewritten shorter than it was; a user disconnected or deleted by
  mistake; tokens or another user's data leaving the server; a deploy that will
  not boot; a result reported as done when it was not.
- Every finding cites a file and line and a concrete way it fails.
- At most 3 nits. Skip lockfiles, `docs/api.json`,
  `server/lib/genre-taxonomy.json` and `components/brand/Logo.tsx` (generated).
- Flag every instance of a bug class, not only the first.
- Start with a count of findings. If there are none, say so.
- Check the diff against "Rules that hold everywhere" in `CLAUDE.md` and the
  matching file in `.claude/rules/`. Do not re-raise a choice settled in
  `docs/decisions.md`.
- Always escalate to Cole: SQL and `docs/sql/`, `prisma/schema.prisma`, App
  Service settings and Bicep, `server/lib/retention.js`, sign-in and token code
  (`routes/auth.js`, `middleware/auth.js`, the refresh path in
  `lib/soundcloud-client.js`), secrets, `.github/workflows/`,
  `.claude/settings.json`.
