# Experiment N: <name>

Pre-registration. Written <date>, before any data from this experiment exists.
Commit it before the flag moves. Everything under "Fixed before launch" is
decided now; `[ BLANK: … ]` values are filled once by the owner, before the
percent is raised, and not changed after.

Copy this file to `docs/experiments/YYYY-MM-<key>.md`. The worked example is
`docs/experiments/2026-11-activation-guided-first-run.md`.

**Check the code first.** The flag system today enrols only new accounts with
no successful write, within 7 days of first login (`resolveExposure` in
`server/lib/experiments.js`), and the readout scores only 7-day activation. An
experiment with a different moment of exposure or a different metric needs
code and its tests before this document can be true.

- Flag key: `<key>` (`server/lib/flags.js`)
- Status:
- Readout:

## 1. Hypothesis

What is true today, what changes, and why it should move the metric.

- H0:
- H1: (two-sided)

## 2. Variants

| Arm | Weight | What the user sees |
|---|---:|---|
| `control` | 50 | |
| `<treatment>` | 50 | |

Screenshots of each arm, and how to preview the treatment without enrolling.

## 3. Unit of assignment

The SoundCloud account (or say what, and how it stays stable).

## 4. Eligibility and exposure

Numbered conditions, all of which must hold. The exact moment an exposure is
recorded, and what happens if it cannot be written. Both arms are recorded at
the same moment.

## 5. Primary metric

One metric. Its numerator, denominator, window, the actions and statuses that
count, and which accounts are left out. Definitions in
`docs/plans/growth/metrics.md`.

## 6. Guardrails

| Guardrail | Shown as | Tested as |
|---|---|---|
| | | |

State the threshold for "breached", and that the sample is sized for the
primary metric only, so an untripped guardrail is not evidence of no harm.

## 7. Exploratory metrics

Listed before launch and **exploratory**: reported with intervals, never used
to decide, never described as a result. A surprising one is a hypothesis for
a later experiment.

| Metric | Definition | Why it is watched |
|---|---|---|
| | | |

## 8. Fixed before launch

| | |
|---|---|
| Test | Two-proportion z-test, two-sided, pooled standard error |
| Alpha / power | 0.05 / 0.80 |
| Split | 50 / 50 |
| Rollout percent during the run | |
| Looks at the primary metric | One, at the analysis date |

| | Value | Source |
|---|---|---|
| Baseline (p1) | `[ BLANK: baseline ]` | section 9 |
| Smallest effect worth acting on, absolute | `[ BLANK: mde ]` | owner: what it would be worth |
| Per arm (n) | `[ BLANK: n per arm ]` | section 10 |
| Eligible per day | `[ BLANK: arrivals per day ]` | section 9 |
| Longest acceptable enrolment, days | `[ BLANK: limit ]` | owner |
| Enrolment days | `[ BLANK: duration ]` | section 10 |
| Result or pilot | `[ BLANK: verdict ]` | section 10 |
| Expected enrolments per week | `[ BLANK: per week ]` | eligible per day × 7 × rollout |
| Start | `[ BLANK: start ]` | |
| End | `[ BLANK: end ]` | start + enrolment days |
| Analysis date | `[ BLANK: analysis date ]` | end + outcome window |

## 9. Baseline query

A read-only, named `sql` block giving p1 and eligible arrivals per day, with
its cohort window, and what the number is not.

## 10. Sample size and duration

```bash
node docs/plans/growth/power.js --baseline P1 --effect MDE --arrivals A --limit-days L
```

Whole weeks, at least 14 days. If it says **pilot**: either choose a larger
smallest effect now, in writing, or run it as a pilot. A pilot checks that
exposure logging works and reports an estimate with its interval; it never
says anything worked.

## 11. Stop rule

Fixed horizon, one look. Stop early only for harm or a bug (name how:
`FLAGS_KILL=<key>`); a stopped run is reported as stopped, not as a result.
`END` may move once, using enrolment counts only. Percent, split and key do
not change during the run.

## 12. Readout query

One row per arm: enrolled, enrolled ever, windows complete, outcome,
guardrails. A read-only, named `sql` block.

## 13. Analysis query

Run once, on the analysis date: rates, difference, 95% interval, p-value, and
the count of windows still open (must be 0).

## 14. Validity checks

Before reading the result:

1. Sample ratio: chi-square against the planned split; p below 0.001 means do
   not compare.
2. Assignment audit: recompute each arm from the id and compare.
3. Deleted accounts per arm (enrolled ever minus enrolled), and the
   conservative rate if they differ.
4. Settings held: the `[flags]` boot lines, and no infrastructure deploy.

## 15. Enrolment check during the run

Looks at **counts only**, never outcomes.

| Day | Expected enrolled (both arms) | Actual | Note |
|---|---:|---:|---|
| 3 | | | Is exposure being written at all? Both arms? |
| 7 | | | |
| 14 | | | |

If actual is under half of expected at day 7, find out why (eligibility,
logging, traffic) and record it here. The remedy is the one extension of
section 11, or calling it a pilot; not a smaller n.

## 16. Decision rule

| Result | Decision |
|---|---|
| p < 0.05, better, no guardrail breached | |
| p < 0.05, better, a guardrail breached | |
| p < 0.05, worse | |
| p ≥ 0.05 | Report the estimate and interval. Not "no effect" |
| Under n per arm after the one extension | Inconclusive |

## 17. Known limits

## 18. Other product changes during the run

Every change shipped while the experiment enrols or matures, whether or not it
looks related. Add the line the day it ships.

| Date | Commit or setting | What changed | Which arms see it | Could it move the metric? |
|---|---|---|---|---|
| | | | | |

## 19. Launch checklist

1. Schema (if any) applied by the owner before the merge.
2. Deployed; the console shows the flag at 0%.
3. Both arms looked at, at the owner's window width and on a phone.
4. Baseline query run; blanks filled; this file committed.
5. Start, end and exclusions set; then the percent.
6. Console shows the settings and no warnings.

## 20. Write-up

Whatever the result: baseline, smallest effect and n; enrolled and outcome
counts per arm; difference with interval; p-value; guardrails; exploratory
metrics, labelled; validity checks; section 18; and the decision in the
owner's words.
