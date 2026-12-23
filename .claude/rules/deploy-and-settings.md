---
paths:
  - "infra/**"
  - ".github/workflows/**"
  - ".env.example"
  - "server/lib/schema-preflight.js"
  - "docs/sql/**"
---

# Deployment, infrastructure and settings

Bicep files, App Service settings, SQL and secrets stop for Cole (Ship
policy), and the commands that change them are denied to agents in
`.claude/settings.json`. Prepare the change and give Cole the exact commands.
`infra/README.md` is the operator reference; `docs/internal/MIGRATION.md` is
the record of the 2026-09-20 cutover.

- Resources: App Service `tracktoolkit` (Linux B1, Node 22, one worker
  pinned), PostgreSQL Flexible Server `tracktoolkit-pg` (PG 17, B1ms), Key
  Vault `tracktoolkit-kv` (the app reads secrets by reference), all in
  `westus3`. `infra/main.cutover.bicepparam` is the live parameter set.
- CLAUDE.md used to say the plan's 1.75 GB is shared with `unfollowr-api`
  (resource group `rg-unfollowr`). Nothing in this repo confirms it; check
  the portal before sizing anything on it.
- The deploy workflow builds on Linux so the Prisma engine matches (an arm64
  Docker build ships the wrong one), authenticates by OIDC through the
  `azure` environment (the three `AZURE_*` values are repository variables,
  not secrets), and redeploys an older commit of `main` through
  `workflow_dispatch` with `ref`.
- `ENCRYPTION_KEY` and `SESSION_SECRET` are never regenerated: stored tokens
  and sessions depend on them byte for byte.
- Required at boot (`validateEnv` in `server/middleware/security.js`):
  `SOUNDCLOUD_CLIENT_ID`, `SOUNDCLOUD_CLIENT_SECRET`,
  `SOUNDCLOUD_REDIRECT_URI`, `ENCRYPTION_KEY`, `SESSION_SECRET`,
  `DATABASE_URL`. `APP_URL` and `APP_URLS` have localhost defaults. Locally
  the server reads `.env` from the directory it is started in (the repo
  root), `.env.example` lists the names, and agents never read a `.env`.
- Each variable is documented where it is read: flags in
  `server/lib/flags.js`, retention in `server/lib/retention.js`, the cookie
  in `server/lib/session.js`, `ADMIN_IDS` (empty means nobody) and
  `DOWNLOAD_ALLOWLIST` in `adminAuth.js` and `download-access.js`.
- Production values that the code does not show: `DATABASE_URL` carries
  `?sslmode=require&connection_limit=10&pool_timeout=30`;
  `GROWTH_AUTOCHECK=false`, so the daily follow-back scheduler is off; the
  scheduler and the retention job start only under `NODE_ENV=production`.
- Hand-set settings (`FLAG_*`, `FLAGS_KILL`, `EXPERIMENT_EXCLUDE_IDS`,
  `RETENTION_DRY_RUN`, `CHROME_EXTENSION_IDS`) are removed by any
  `infra/deploy.sh` run, because Bicep declares the complete list. Key Vault
  references re-resolve on a settings change, not on a restart.
- Five hostnames are bound with managed certificates; the four legacy ones
  redirect to the apex from Express (no Front Door, no stub app).
- Retired and out of the serving path: DigitalOcean, Vercel, Neon (left as
  rollback until decommissioned). Their configs: `git show b05ec2f:vercel.json`,
  `git show b05ec2f:.do/app.yaml`.
- `.github/workflows/keep-api-warm.yml` is redundant (App Service has
  `alwaysOn`; `tools/uptime-worker/` is the monitor) and `docs/internal/STATE.md` marks it
  for deletion.
