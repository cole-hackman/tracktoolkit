---
paths:
  - "server/routes/feedback.js"
  - "frontend-UI/src/app/**/feedback/**"
  - "tests/routes/feedback*"
---

# Feedback form and the closed rebrand vote

Both live in `server/routes/feedback.js`; its comments carry the reasons.

- The live form is login-required and stored in Postgres only: no email, no
  webhook, no widget. Login is what lets a honeypot and a per-user limiter
  stand in for a captcha.
- Order is load-bearing and tested: `authenticateUser, validateFeedback,
  feedbackHourlyLimiter, feedbackDailyLimiter, handler`.
- The honeypot answers 202; `message` and `email` never reach a log line.
- In `validateFeedback`, `checkFalsy` (an empty string means absent),
  strip-before-length and the leading `.isString()` are each deliberate.
- The name vote is closed in code (`REBRAND_VOTE_CONCLUDED`; Track Toolkit
  won 48/165): the POST answers 410, but `validateRebrandVote` stays ahead of
  that gate, because `tests/routes/feedback-authz.test.js` uses this POST to
  prove a cross-site form body fails closed. Rows are kept.
- In the admin API, `/feedback/*` is the retired SongSwipe beta survey
  (`BetaSignup`) and `/feedback-items*` is this form (`Feedback`). Only the
  spelling keeps them apart; do not tidy one into the other.
