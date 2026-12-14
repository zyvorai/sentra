# Agent rollout review

Administrators can open Runs → Review feedback → Review rollout. Choose
an agent, a start window and distinct baseline and candidate versions.
The default excludes child runs so that one orchestration with many
children has less influence. Swap versions to reverse the comparison.

## Reading the comparison

- Completion divides completed runs by completed, failed and expired runs.
- Coverage divides rated completions by all completions.
- The issue rate divides completed runs with at least one downvote by rated
  completions. A disputed completion counts once. The latest votes returned
  for each run apply even if a reviewer voted after the start window ended.
- The Wilson interval describes uncertainty under independent binomial
  sampling. Repeated workloads and selective feedback can violate those
  assumptions. The sensitivity range shows the extremes if all missing
  ratings were favorable or all were unfavorable.

For example, 3 downvoted runs among 20 rated completions gives a 15% issue
rate. If 80 other completions have no votes, the rate across all completions
could range from 3% to 83%. Look at the unrated queue before drawing conclusions.

## Decision and follow-up

The editable starting thresholds require 20 rated completions and 25%
coverage per version. A rise in issue rate or decline in completion greater
than five percentage points triggers review. Exact equality is allowed.
Missing evidence takes priority and any observed regressions remain visible.
Use the candidate queues to inspect disputed runs, suggested corrections,
missing ratings and execution failures. The page cannot promote or roll back
an agent. Refresh resets controls and requests both lists again.

Reports cover only the sessions and current votes returned by two separate
gateway reads. They may change between reads. The JSON download includes
counts, fractional rates, percentage-point changes, review settings and
snapshot time. It omits run IDs, version labels, agent names and vote text.
Keep small-group results internal.

## Local checks

Run npm test, npm run typecheck and npm run build in web. Set
PUPPETEER_EXECUTABLE_PATH to Chromium and run node rollout-review-smoke.mjs
for the desktop and phone checks against mock gateway responses.
