# Design note: skeleton

This is a list of headings and the questions each section has to answer. It
is not the design note. Cole writes that, in his own words, and a section is
done when he can answer its questions without the plan open.

Sources to write from: this folder's [README](README.md), the
[contracts](contracts/README.md), [baseline.md](baseline.md) once it has
numbers, and the code the README names.

## 1. What is wrong today

- What happens, step by step, to a 2,000-track unlike when the app is
  deployed halfway through?
- Which of today's failures are the app's and which are SoundCloud's
  allowance? How do you know, from which rows?
- What does a "run" in the statistics count, and why is that not a job?
- What could not be measured before phase one, and what can now?

## 2. What the platform promises, and what it does not

- State the promise in one sentence a user would recognise.
- What can no queue change about SoundCloud's allowance? Give the worked
  example with the measured tier.
- What does "fixing Bulk Like" mean once that is said? Which two numbers are
  compared, before and after?
- What is out of scope, and why (Sort Likes, the playlist editor, the Growth
  tools)?

## 3. Why the job tables are the truth and the queue only wakes

- What does a queue message contain? What happens if one is delivered twice,
  late, or never?
- Why does the web app write an outbox row instead of publishing?
- What would be harder if the queue carried the work itself?

## 4. Lease and fence

- Draw it: two workers, one job, one of them paused past its lease.
- Which writes can be fenced and which cannot? What bounds the one that
  cannot?
- What does a worker do when a fenced write changes zero rows?
- What would you change about this design, and what would it cost?

## 5. Items and idempotency

- For each kind of item (set membership, whole-list write, create): what does
  "do it again" do, and why is that safe or not?
- Why is a timeout on a write "unknown" and not "failed"?
- How is a lost create response reconciled, and when does the platform give
  up and tell the user?
- Define lost, applied twice and redundant. Which of them is a correctness
  failure?
- Which of today's playlist guards carry over, and how is "same behaviour"
  checked across two languages?

## 6. The rate budget

- Why one authority, asked before every call, instead of a limiter in each
  worker?
- Why does it fail closed? What does that cost when it is down?
- How does it learn the real allowance, and what does it do with a header
  that says -1?
- How does the web app's own traffic get counted without the web app
  depending on the cluster?

## 7. Fairness

- Draw the policy: round robin, one job per user, the share cap, the reserve.
- A 10-item job arrives behind a 2,000-item job. When does it finish, with
  and without the policy?
- What are the four parameters, what are their values, and where did each
  value come from?
- What is the measure of fairness you would publish?

## 8. Tokens

- Why can a worker not refresh a token itself? What exactly happens to the
  user if two processes do?
- What does the worker send to prove who it is and that it still holds the
  job?
- What happens to running jobs during a deploy of the web app?
- What is the alternative you set aside, and when would you take it up?

## 9. Session-bound jobs

- Which kinds may continue with the page closed and which may not? Whose
  decision is that, and what is it waiting on?
- How does a worker know the page is still open?
- What does the user see when a like job meets an empty allowance?

## 10. The objective

- State it with its N and M. Where did each number come from?
- What is a valid job? What is a good one? Why are jobs delayed by the
  allowance kept in, and held to which time?
- Why no burn-rate paging at this volume, and what is used instead?

## 11. What was measured, and how far to trust it

- The baseline table, with sample counts and dates.
- What is the simulator's fidelity, and how was it checked?
- For each replay figure: the mode, the multiple, the hardware, and the
  sentence that labels it as replay.
- What can replay not reproduce?

## 12. Faults

- Which faults were injected, how many trials each, and how many fired?
- How do you know the checker can fail? What are the two broken workers?
- Recovery time per fault type, as a distribution.

## 13. Cutover and rollback

- The stages for one kind, and what moved each one forward.
- What halts a rollout? Who acts, and how fast?
- What happens to a job already on the platform when the flag goes to 0?
- Who outside this repository depended on the old routes?

## 14. What broke, and what you would do differently

- Each incident: what happened, how it was found, what changed.
- The decision you would reverse with what you know now.
- The part of this design that is more than the workload needs, and why it
  was built anyway.
