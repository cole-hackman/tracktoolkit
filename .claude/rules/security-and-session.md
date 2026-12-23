---
paths:
  - "server/index.js"
  - "server/middleware/security.js"
  - "server/middleware/cors-policy.js"
  - "server/middleware/legacy-redirect.js"
  - "server/lib/session.js"
  - "server/lib/static-site.js"
  - "server/routes/auth.js"
  - "frontend-UI/public/robots.txt"
  - "frontend-UI/e2e/seo.spec.ts"
  - "tests/security-headers.test.js"
---

# Session, CSRF, CSP, static serving and redirects

Sign-in code stops for Cole before a merge (Ship policy). The reasons are
commented in the files named; these are the invariants.

- One origin: Express serves `/api` and `frontend-UI/out/`. The session cookie
  is host-only and `SameSite=Lax`, set explicitly by
  `SESSION_COOKIE_SAMESITE=lax` (the code default is still `none`, for a
  split-host deployment): `server/lib/session.js`.
- Session lifetime is enforced inside the signed payload (`iat` +
  `SESSION_TTL_MS`, 7 days), not by cookie `maxAge`. There is no server-side
  revocation list, by decision (2026-08-25): do not add a session table
  unless that trade-off is reopened.

- `SameSite=Lax` is the first line of defence but is not treated as the only
  one: the value is an environment variable, and the two layers below were
  built when it was `None`. Both stay:

  1. `rejectUntrustedOrigin` on `/api` refuses a mutating request whose
     `Origin` is present and not allowed. `POST /api/auth/disconnect` takes
     no body, so this is its whole guard.
  2. `express.json()` is the only body parser, so a cross-site form parses to
     an empty body and every validator fails closed. Do not add
     `express.urlencoded()` without revisiting `docs/SECURITY.md`.
  Ahead of both, `createCorsPolicy` answers 403 to any request with a foreign
  `Origin`. Tests: `tests/routes/origin.test.js`, `feedback-authz.test.js`,
  `cors-policy.test.js`.
- The post-login redirect is allowlisted: every read and write of the
  `app_url` cookie goes through `safeAppOrigin()` (exact match with `APP_URL`
  or an `APP_URLS` entry), and `post_login_path` through `safePostLoginPath`.
  `tests/routes/auth-callback.test.js` pins the callback branches.
- CSP: no third-party script, style or font source. `connect-src` holds only
  SoundCloud, its two download CDNs and PostHog ingestion
  (`tests/security-headers.test.js`). PostHog is imported only through
  `frontend-UI/src/lib/analytics.ts` (no remote code, no session recording);
  what it collects is listed on the privacy page, so a new event or property
  needs that page checked.
  `frame-src` and `media-src` are opened per document, for `/admin` and
  `/sort-likes` only.
- Static serving (`server/lib/static-site.js`): HTML is `no-cache`,
  `/_next/static/` immutable; one URL per page (`<route>/index.html` 301s to
  `<route>/`, the 404 page answers 404); every redirect built from the
  request path goes through `sameSitePath()`.
- Legacy hosts (`LEGACY_REDIRECT_HOSTS`) redirect to the apex, 301 for
  GET/HEAD and 308 otherwise, and a page path gains its trailing slash in the
  same hop.
- `robots.txt` disallows only `/api/` and `/admin`. Signed-in pages are kept
  out of the index by `noindex` alone: a `Disallow` would stop crawlers
  reading that tag (`frontend-UI/e2e/seo.spec.ts`).
- A secret link's `s-…` token goes to SoundCloud only as `secret_token`;
  never store it, log it or put it in a description.
