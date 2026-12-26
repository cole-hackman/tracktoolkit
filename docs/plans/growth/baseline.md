# Baseline

**Nothing here has been measured.** No query has been run against production.
Every blank is filled from the dated output of a query, never from memory.
Definitions and exclusions: `metrics.md`.

## Who runs what

The owner runs the commands below and keeps the output outside this
repository. Whoever then fills the tables copies aggregates only: no
username, id or row about one account, no referring host with under 5
requests, and no `ref` tag outside the labels in `metrics.md`.

## Commands

All read-only. Run them in one zsh shell, in order, from the repository root.

```bash
OUT="$HOME/Developer/tracktoolkit-notes/growth"; mkdir -p "$OUT"
read -rs "AZURE_PROD?Azure Postgres connection string: "; echo
ADMIN_IDS=$(az webapp config appsettings list -n tracktoolkit -g rg-tracktoolkit --query "[?name=='ADMIN_IDS'].value | [0]" -o tsv)
echo "admin ids found: ${ADMIN_IDS:+yes}"   # stop here if this does not say yes

PGOPTIONS="-c default_transaction_read_only=on" psql "$AZURE_PROD" -v ON_ERROR_STOP=1 --csv \
  -v admin_ids="$ADMIN_IDS" -f docs/plans/growth/baseline.sql > "$OUT/growth-baseline.csv"
PGOPTIONS="-c default_transaction_read_only=on" psql "$AZURE_PROD" -v ON_ERROR_STOP=1 --csv \
  -f docs/sql/analysis-job-baseline.sql > "$OUT/job-baseline.csv"
unset AZURE_PROD

az monitor log-analytics workspace show -g rg-tracktoolkit -n tracktoolkit-logs --query retentionInDays -o tsv
WS=$(az monitor log-analytics workspace show -g rg-tracktoolkit -n tracktoolkit-logs --query customerId -o tsv)
for q in coverage requests-per-path-per-day requests-by-referrer-host visits-by-source-label ref-tags sign-in-starts-per-day old-domain-requests-per-day; do
  az monitor log-analytics query -w "$WS" -o json \
    --analytics-query "$(awk -v n="// name: $q" '$0==n{p=1} p&&/^$/{exit} p' docs/plans/growth/traffic.kql)" \
    > "$OUT/traffic-$q.json"
done
ls -l "$OUT"
```

`job-baseline.csv` is project 1's waiting query, run in the same sitting; it
fills `docs/plans/job-platform/baseline.md`, not this file.

## The table

Query names are blocks of `baseline.sql` (SQL) or `traffic.kql` (KQL).

| Measure | Value | Window | As of | Filled by | Query or source |
|---|---|---|---|---|---|
| Accounts in the table now | | | | agent, from the owner's output | SQL `account-totals` |
| Lifetime registered accounts | | | | agent | SQL `account-totals` |
| Accounts deleted since counting began (difference) | | | | agent | SQL `account-totals` |
| Oldest operation row (how far back activity goes) | | | | agent | SQL `account-totals` |
| New accounts per day, November 2026 | | | | agent | SQL `arrival-windows` |
| New accounts per day, 12-01 to 12-08 | | | | agent | SQL `arrival-windows` |
| New accounts per day, 12-09 to 12-22 | | | | agent | SQL `arrival-windows` |
| New accounts per day, last 14 days | | | | agent | SQL `arrival-windows` |
| New accounts per day, last 56 days | | | | agent | SQL `arrival-windows` |
| Did the rise after 2026-12-09 hold? | | | | agent | SQL `new-accounts-daily`, `new-accounts-weekly` |
| New accounts per week, lowest and highest of 26 | | | | agent | SQL `new-accounts-weekly` |
| 7-day activation (experiment 1's p1) | | | | agent | SQL `activation-baseline-56d`, ALL |
| Arrivals per day in that cohort (experiment 1) | | | | agent | SQL `activation-baseline-56d`, ALL |
| 7-day activation by signup week, lowest and highest | | | | agent | SQL `activation-by-week` |
| First write tool, shares | | | | agent | SQL `first-write-tool-by-week`, ALL |
| Second tool within 14 days, all first writers | | | | agent | SQL `second-tool-14d`, ALL |
| Second tool within 14 days, after Combine or Likes → Playlist | | | | agent | SQL `second-tool-14d` |
| The same, counting a Health Check report | | | | agent | SQL `second-tool-14d` |
| Accounts a month eligible for experiment 2 | | | | agent | SQL `second-tool-14d`, `per_30_days` |
| Writes on 2 or more days within 30 | | | | agent | SQL `return-30d`, ALL |
| Writes on 4 or more days within 30 | | | | agent | SQL `return-30d`, ALL |
| Weekly accounts with a write, latest week | | | | agent | SQL `weekly-writers` |
| Weekly accounts with a write, 26-week range | | | | agent | SQL `weekly-writers` |
| Tool error rate | | | | agent | SQL `weekly-guardrails` |
| Bug reports per week | | | | agent | SQL `weekly-guardrails` |
| Share of runs that hit a SoundCloud limit | | | | agent | SQL `weekly-guardrails` |
| HTTP log: first and last record | | | | agent | KQL `coverage` |
| Public page loads per day | | | | agent | KQL `requests-per-path-per-day` |
| Top referring hosts | | | | agent | KQL `requests-by-referrer-host` |
| Page loads by source label | | | | agent | KQL `visits-by-source-label` |
| Sign-in starts per day | | | | agent | KQL `sign-in-starts-per-day` |
| Old-domain requests per day | | | | agent | KQL `old-domain-requests-per-day` |
| New accounts by source | cannot be measured: no referrer or tag is stored with an account | | 2026-12-24 | | none (`metrics.md`, Source labels) |
| Search impressions, clicks and queries, last 3 months | | | | owner | Search Console export |

## Power, from measured figures

Not computed yet. For each row, with the measured baseline and eligible
arrivals per day:

```bash
node docs/plans/growth/power.js --baseline P --effect E --arrivals A --limit-days L
```

`L` is the longest enrolment the owner will run. Enrolment is in whole weeks
and at least 14 days, so a duration can be longer than 2n divided by
arrivals.

| Experiment | Baseline | Smallest lift | Per arm | Eligible per day | Enrolment days | Result or pilot |
|---|---|---|---|---|---|---|
| 1, guided first run | | 5 points | | | | |
| 1, guided first run | | 7.5 points | | | | |
| 1, guided first run | | 10 points | | | | |
| 2, next job suggestion | | 5 points | | | | |
| 2, next job suggestion | | 8 points | | | | |
| 2, next job suggestion | | 10 points | | | | |
| 3, call to action on tool pages | | 10% relative | | | | |
| 4, retention (4 or more days) | | 2 points | | | | |
| 4, retention (4 or more days) | | 3 points | | | | |

## Go or no-go for experiment 1

Not written: it needs the baseline and arrival rows above.
