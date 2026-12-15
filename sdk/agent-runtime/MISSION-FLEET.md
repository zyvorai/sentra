# Inspect a fleet of missions

Use the fleet report to find work that needs an operator across multiple
[mission checkpoints](MISSIONS.md). It reads one snapshot per file locally.
It never contacts the agent runtime, submits work or changes a checkpoint.
Checkpoints can advance between reads.

## Triage a shift

From sdk/agent-runtime, supply 1–500 distinct checkpoint paths explicitly.
Use mission checkpoints with dashboard metadata. Leave out lock files,
decision journals and copies of runs already included.

```sh
node examples/mission-fleet.mjs inspect "$HOME/east.json" "$HOME/west.json"
node examples/mission-fleet.mjs export "$HOME/shift.html" "$HOME/east.json" "$HOME/west.json"
```

The JSON report lists flagged missions first, oldest update first. Look up
the run ID in the individual dashboard to inspect its task graph. The
printable HTML needs no scripts or network access. Export creates a new
file with mode 0600 and refuses to replace an existing file. Both outputs
omit paths, session IDs, instructions, answers and feedback. Keep the reports
private because they include run, task and deployment identifiers.

- **Approval queues.** A plan, delivery or pending handoff counts once per
  mission. JSON lists each waiting handoff by task ID. A needs_review
  outcome represents finished work with issues, not an open approval prompt.
- **Staleness.** A planning, running or approval phase with no update for
  15 minutes is flagged by default. A quiet session or slow human review
  can trigger this flag. Check the runtime before restarting work. Future
  timestamps receive a separate clock_skew flag.
- **Blocked work.** Each failed, rejected or withheld source lists blocked
  descendants. A task reached along two paths from one source appears once.
  Two separate sources may both affect the same task. Use the fleet total
  when counting unique blocked tasks.
- **Deployment health.** Session totals are grouped by deployment and role.
  Starting and running sessions are unresolved. A failed attempt followed
  by a successful retry still counts as a failed session. Task failure
  counts reflect the final task state. A completed review session can reject
  the worker's answer.
- **Spending.** Each currency has separate recorded costs, reservations and
  combined limits. JSON amounts are integer millionths of the currency unit.
  Missions without recorded spending are counted separately. The report
  never converts currencies or pools unused allowances. Use mission-usage
  for a fresh runtime audit.

## Check thresholds in CI

```sh
node examples/mission-fleet.mjs check examples/mission-fleet-policy.json "$HOME/east.json" "$HOME/west.json"
```

The policy file takes a nonempty thresholds object and optional positive
staleAfterMs. Thresholds are inclusive nonnegative integer maxima across
the supplied files. Omit metrics that should never fail the check.

| Metrics | Unit |
| --- | --- |
| incomplete | Missions in any phase other than completed |
| stale, waiting | Missions without recent updates or awaiting approval, respectively |
| paused, overBudget | Missions paused for spending or with recorded cost above their individual limit |
| blocked, failed, rejected, withheld | Tasks in each state |
| retries, revisions | Replacement session attempts and additional worker rounds |

Exit 0 means all configured thresholds passed. Exit 3 prints the report
with every violation. Exit 2 indicates invalid policy, unreadable data or
duplicate runs. Use trusted checkpoints. Local validation cannot prove that
a checkpoint reflects the current runtime state.

## Embed in Node

```js
import { missionFleet, renderMissionFleet } from "@zyvor/sentra-agent/workflow";

export function shiftReport(paths) {
  const options = { staleAfterMs: 30 * 60_000, thresholds: { blocked: 0, retries: 5 } };
  const report = missionFleet(paths, options);
  return { report, ok: report.violations.length === 0 };
}
```

Call renderMissionFleet(paths, options) to read the files and return HTML.
For reproducible tests, the SDK also accepts now as Unix milliseconds.
The CLI always uses the current clock.
