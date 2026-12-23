# Contract C5: the token endpoint

Status: proposed. This route is sign-in and token code, so the pull request
that builds it stops for Cole whatever else it contains.

## Why it exists

Workers call SoundCloud as a user, and a job outlives an access token. But
SoundCloud's refresh tokens are single-use, and this app is pinned to one
process because a second process refreshing the same user's token can leave a
live user's row on a spent token, which the revocation classifier then reads
as "revoked": tokens deleted, six-day deletion clock started
(`.claude/rules/token-lifecycle.md`).

Cole's decision (2026-12-22): **the web app stays the only process that reads
the `tokens` table and the only one that calls SoundCloud's token endpoint.**
Workers ask it for an access token.

## The route

```
POST /internal/jobs/token
```

Mounted on the existing Express app, outside `/api`, and not behind
`authenticateUser` (there is no session cookie): its authentication is the
signature below. Order: signature check, validator, limiter, handler. Nothing
it handles is ever logged: not the token, not the signature, not the body.

### Request

Headers:

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `X-TT-Key-Id` | Which signing key was used. Lets a key be rotated with two valid at once |
| `X-TT-Timestamp` | Unix seconds when the request was signed |
| `X-TT-Signature` | Hex HMAC-SHA-256, with that key, over `POST\n/internal/jobs/token\n<timestamp>\n<sha256 of the raw body, hex>` |

Body:

```json
{
  "jobId": "01JFZ3M2K8Q4W7X9Y0A1B2C3D4",
  "userId": "<jobs.user_id>",
  "fence": 7,
  "rejected": "<optional: first 16 hex characters of sha256 of an access token SoundCloud just answered 401 to>"
}
```

- `jobId`, `userId`: strings, checked whole (`.isString()` first, as on every
  route here).
- `fence`: the caller's fencing number for the job. A stale worker is refused.
- `rejected`: tells the web app that the token it last handed out was refused,
  without sending the token back. The web app refreshes only if the token it
  holds still has that fingerprint; if it has already rotated, it returns the
  newer one. This is what stops two workers, or a worker and the user's own
  page load, from each spending a refresh.

The signature is rejected when the timestamp is more than 60 seconds from the
server's clock, when the key id is unknown, or when the comparison (constant
time) fails. All three answer the same `401 { "code": "BAD_SIGNATURE" }`.

### Answers

`200`:

```json
{ "accessToken": "…", "expiresAt": "2027-01-05T12:00:00Z" }
```

`Cache-Control: no-store`. The worker keeps the token in memory for the life
of one slice and nowhere else.

Refusals are `409` with a fixed code, and each tells the worker what to do:

| Code | Meaning | The worker |
|---|---|---|
| `JOB_NOT_ACTIVE` | No such job for that user, or it is not in state `running`, or the fence is not the job's current fence | Stops the slice. It has lost its lease or the job ended |
| `ACCOUNT_DISCONNECTED` | The user has no token row (disconnected, or deleted) | Ends the job `cancelled` / `account_disconnected` |
| `REAUTH_REQUIRED` | The refresh failed in a way that needs the user to sign in again | Ends the job `failed` / `reauth_required` |
| `SESSION_ENDED` | **Session rule.** The job is session-bound and its browser has been gone longer than the grace | Ends the job `cancelled` / `session_ended` |

`429` with `Retry-After` when the limiter refuses. `503` while the web app is
starting or its database is unreachable: the worker backs off and the job
yields. Every deploy of the web app causes a short run of these; the fault
campaign measures how long jobs pause.

## Rules the implementation must keep

1. The handler runs inside `runWithTokenContext({ userId })` and reads and
   refreshes through the existing choke point (`refreshTokensAndPersist`) and
   the per-user token lane, so a refresh asked for by a worker takes its turn
   with refreshes caused by the user's own requests. No second refresh path.
2. It never returns, logs or stores the refresh token.
3. It refuses a disconnected user before anything else, so a worker that
   missed a cancellation cannot go on acting for an account that left.
4. It does not touch `lastLoginAt` or `disconnectedAt`. A worker fetching a
   token is not a login, and those two columns drive account deletion.
5. A failed refresh is classified by the existing code
   (`isInvalidGrantResponse`, `_resolveInvalidGrant`). The route adds no rule
   of its own about what counts as a revocation.
6. The limiter is per job and per key id, mounted after the signature check,
   so an unsigned request cannot spend a job's budget.

## The signing key

One secret in Key Vault, read by the web app through a Key Vault reference
(an App Service setting, so set by Cole and absent from Bicep until he adds
it; `infra/deploy.sh` removes hand-set settings). Workers read the same secret
through the cluster's Key Vault integration. Rotation: add the new key under a
new key id, deploy workers signing with it, then remove the old one.

## Decided, and set aside

- The route is protected by the signature only, with no network restriction
  (Cole, 2026-12-23). The app has no network restriction today. Limiting the
  route to the cluster's outbound address can be added later without changing
  this contract.
- The alternative he set aside for now: a rotation guard in the database so
  that Go can refresh. Recorded so it is not rediscovered as new.
