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

## Compare two shifts or gate a rollout

Capture the same set of mission checkpoints before and after a change.
Keep both captures. The CLI creates each file with mode 0600 and refuses
to replace it. For a custom staleness interval, put `--stale-ms 600000`
immediately after `capture` on both commands.

```sh
node examples/mission-fleet-diff.mjs capture before.json east.json west.json
# After the rollout or at the next shift
node examples/mission-fleet-diff.mjs capture after.json east.json west.json
node examples/mission-fleet-diff.mjs diff before.json after.json
node examples/mission-fleet-diff.mjs gate examples/mission-fleet-diff-policy.json before.json after.json
```

Capture prints a SHA-256 checksum. Save the first checksum separately in
trusted CI configuration and set `expectedHash` in the gate policy to pin
the baseline. The built-in checksums detect accidental edits. Someone who
can replace a file can also recompute its checksum. Keep snapshots private.
They include run IDs, task IDs for issues, timestamps and recorded costs.
They exclude prompts, answers, session IDs, paths and deployment names.

The comparison matches runs by ID across file renames. Each changed run
lists its earlier and current phases, opened and cleared signals, and
activity since the baseline. A task that fails while another recovers
still appears as a new failure. Missing runs are listed separately.
Only previously flagged runs that finish completed with no remaining
signals count as recovered. The report covers the two observed states.
It cannot reconstruct changes that occurred entirely between captures.

### Change thresholds

Supply at least one inclusive maximum in `thresholds` for the gate command.
A metric is checked only when listed. Newly added runs contribute their
currently visible signals. Issues already present on a matched run do
not count again. Keep the absolute fleet check for standing requirements.

| Metrics | What counts |
| --- | --- |
| added, missing | Run IDs present on only one side |
| newlyFlagged | Runs with at least one new signal, even if another signal was already present |
| newStale, newWaiting | Runs newly stale or with a new review request, including a different pending handoff |
| newFailed, newRejected, newWithheld, newBlocked | Task IDs newly observed in each state within a run |
| newPaused, newOverBudget | Runs newly paused by spending policy or above their individual limit |
| newRetries, newRevisions | Additional attempts and revision rounds for matched runs only |

`maxAgeMs` limits elapsed time between captures. `maxCurrentAgeMs` checks
the latest capture against the system clock and rejects future timestamps.
Neither checks the age of individual checkpoints. Use newStale or the
absolute stale threshold for that. The example policy allows 24 hours
between captures and requires the second capture to be at most five minutes old.

Spending deltas compare matched runs with spending data in both snapshots,
grouped by currency. An unavailable comparison is marked spendUnavailable.
A negative delta can reflect an updated estimate. These are recorded balance
changes, not verified provider charges. A currency change, backwards update
time or decreasing session, revision or retry counter invalidates the comparison.

Exit 0 indicates a successful comparison, exit 3 a policy violation and
exit 2 invalid input or verification failure. Both diff and gate emit JSON.

### SDK example

```js
import { captureMissionFleet, compareMissionFleet } from "@zyvor/sentra-agent/workflow";

export function checkRollout(before, paths, trustedHash) {
  const current = captureMissionFleet(paths, { staleAfterMs: before.staleAfterMs });
  return compareMissionFleet(before, current, {
    expectedHash: trustedHash,
    maxAgeMs: 86_400_000,
    maxCurrentAgeMs: 300_000,
    thresholds: { missing: 0, newFailed: 0, newBlocked: 0 },
  });
}
```
