# Metrics

What each number means, the query that produces it, what it leaves out, and
how a source would be attached to a new account. Queries are the named blocks
of `baseline.sql` and `traffic.kql`; figures go in `baseline.md`.

## Rules for every metric

- **Write:** an `operation_logs` row whose action is in `WRITE_ACTIONS`
  (`server/lib/experiments.js`) with status `success`, `split` or `partial`.
- `view:*` (page opens), `read:*` (probes, run markers) and `auth-*` are not
  activity.
- **Admins** (`ADMIN_IDS`) and test accounts are excluded, by the
  `admin_ids` value passed to `baseline.sql`.
- Days and weeks are UTC; a week starts on Monday.
- **As of:** a figure is written with its window and the day the query ran.
  A cohort is counted only once every member's window has closed.
- **Deleted accounts are gone.** Account deletion and the disconnect and
  dormancy sweeps remove the account and its operations, so a past figure can
  fall when re-run. Keep the dated output of each run.
- Signup weeks older than the oldest operation row (`account-totals`) show
  too little activity and are not read.
- Bulk jobs write one row per chunk. Count accounts or runs, never rows,
  except where a metric says operations.
- Saves through `PUT /api/playlists/:id` (Playlist Modifier, Health Check)
  log nothing and count nowhere.

## The metric tree

| Metric | Definition | Query | Also excluded |
|---|---|---|---|
| **Weekly accounts that completed a write** (the one number) | Distinct accounts with at least one write in the UTC week | `weekly-writers` | |
| **New accounts per week, by source** | `users."createdAt"` in the week, split by source label | `new-accounts-weekly` | Source cannot be assigned today: every account is `unknown` |
| **Activation** | Share of new accounts with a write in `[createdAt, createdAt + 7 days)`. The pre-registration's definition, unchanged | `activation-by-week`; `activation-baseline-56d` for experiment 1 | Weeks with an open window |
| **Depth** (defined here, before first reading) | Of accounts with a first write ever, the share with a write by a **different tool** in `[first write, first write + 14 days)`. Also split by whether the first tool was Combine or Likes → Playlist | `second-tool-14d` | Windows still open |
| **Return** | Share of new accounts with writes on 2 or more different UTC days in `[createdAt, createdAt + 30 days)` | `return-30d` | Weeks with an open window |
| **Guardrail: tool error rate** | Rows with status `error` / all rows, `view:*`, `read:*`, `auth-*` left out (the console's definition; a bulk job counts once per chunk) | `weekly-guardrails`, `error_rate` | |
| **Guardrail: bug feedback** | In-app feedback of type `bug`, and the accounts behind it | `weekly-guardrails`, `bug_reports` | Status `spam` |
| **Guardrail: runs that hit a SoundCloud limit** | Share of runs marked rate limited or with a request re-sent after a 429. A run is the rows sharing a run id, else one row | `weekly-guardrails`, `rate_limited_share` | A lower bound for rows written before run instrumentation (`runs_instrumented`) |

Notes on the definitions:

- **Tool** is the second half of each pair in `write_tools` in `baseline.sql`.
  Apply and undo of one tool (Sort Likes, Growth) are one tool, and so are
  the two actions of Playlist Cloner and of Following Library.
- The write list includes the follow tool's two actions, because the
  activation definition does. No metric here is about that tool, and it is
  never a growth target.
- `split-by-genre` is not in `WRITE_ACTIONS` although it creates playlists.
  It is admin-only, so it changes no figure today; it has to be added before
  the tool opens to users (a code change, not made here).
- A Health Check run is logged as `library-audit`, which is not a write.
  Experiment 2 must say before launch whether it counts it;
  `second-tool-14d` reports both.

## Also measured

| Measure | Definition | Query |
|---|---|---|
| New accounts per day | Accounts by `createdAt` day | `new-accounts-daily`, `arrival-windows` |
| First write tool | Tool of the first write within 7 days, `none` if no write | `first-write-tool-by-week` |
| Public page loads per day | GET of a public path answered 200 or 304, bots dropped by user agent | `requests-per-path-per-day` |
| Referring host | Host of `Referer` on those loads | `requests-by-referrer-host` |
| Sign-in starts | GET `/api/auth/login` answered 302 | `sign-in-starts-per-day` |

A page load is not a person, so sign-in starts divided by page loads is only
a rough ratio. It is not the visit-to-sign-in rate experiment 3 would need.

## Source labels

The closed list is: **search, forum tag, playlist footer, direct, unknown**.

The rule, applied to the first page a person lands on, in this order:

| Label | Rule | Visits today (HTTP logs) | New accounts today |
|---|---|---|---|
| forum tag | The landing URL has `?ref=forum-<community>` (convention set here; use it on every link you post) | Yes, once such links exist | No |
| playlist footer | The landing URL has `?ref=playlist` | **No.** The footer is the bare text `tracktoolkit.com` with no tag; its clicks arrive as soundcloud.com, gate.sc or nothing | No |
| search | Referring host is a search engine | Yes | No |
| direct | No referring host and no `ref` tag | Yes, but it also holds typed addresses, bookmarks, apps, stripped referrers and untagged footer clicks | No |
| unknown | Anything else, including soundcloud.com and gate.sc | Yes | **Every account** |

**Why no account can be labelled today:** nothing stores a referrer or a
`ref` tag with an account. The HTTP logs are not joined to accounts, and must
not be (that would mean matching IP addresses).

What capture would have to do (it needs a schema or PostHog decision,
SQL and sign-in code, so none of it is built):

- Read the source **in the browser on the first page**, and carry it to
  sign-in. The server cannot do it at sign-in: the site sends
  `Referrer-Policy: no-referrer` (Helmet's default), so `/api/auth/login`
  arrives with no `Referer`, and `document.referrer` is empty after the first
  in-site navigation.
- Carry a `ref` tag the same way: a tool page's Connect button does not pass
  the query string on.
- PostHog is built in and off. Whether it would capture the source was not
  checked here.
