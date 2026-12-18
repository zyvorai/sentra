# Coordinate agent tasks with independent review

A mission turns an objective into reviewed text outputs. Use a planner to
propose a task graph or supply fixed tasks for repeatable work. The operator
chooses deployments, capabilities and limits. A separate reviewer evaluates
every answer before dependent tasks can see it.

## Try a migration readiness memo

Start in sdk/agent-runtime with the SDK dependencies installed. Preview the
fixed plan without sending requests or starting a session.

```sh
node examples/mission.mjs preview examples/mission-fixed.json
```

Risk assessment and rollback planning can run together. The memo waits for
both reviews and receives the accepted findings. At most 12 sessions are
needed for three tasks with one revision each. Without revisions it takes six.

The three example packs use placeholder model sockets. Configure a real
endpoint, model and host credential reference for each deployment. Preview
the packs before following the [deployment guide](../../docs/merion/PACKS.md).

```sh
for role in planner worker reviewer; do
  node src/cli.js pack deploy "../../examples/merion-agents/mission-$role" --dry-run
done
```

Set SENTRA_AGENT_URL and SENTRA_AGENT_TOKEN for the deployed runtime. Choose
a separate private checkpoint path per mission. To use model planning, run
the following example in an interactive terminal.

```sh
node examples/mission.mjs run examples/mission.json "$HOME/readiness.json"
node examples/mission.mjs status "$HOME/readiness.json"
```

A dynamic plan starts one potentially billable planner session immediately.
The planner receives the objective, available capability names and task cap.
Inspect all assignments, dependencies and shared data before typing yes.
The second prompt displays the task outcomes before printing them to stdout.
Progress and review prompts go to stderr. Treat both streams as sensitive.

## Route tasks

Each worker has a unique deployed agent name, one or more capabilities and a
slot count (default one). To spread planning work across two deployments use
these entries in the workers list, adjusting capability coverage for your plan.

```json
[
  { "agent": "ops-generalist", "capabilities": ["risk", "planning", "synthesis"], "slots": 2 },
  { "agent": "ops-specialist", "capabilities": ["planning"], "slots": 1 }
]
```

For each task in declaration order, the SDK selects an eligible worker with
the lowest assigned task count divided by slots. A tie goes to the first
registered worker. Assignment is deterministic and independent of live host
load. Higher priority starts first among eligible tasks when slots permit.
The default schedule waits for each dependency layer to finish.

- Each task specifies an id, capability and instruction. The planner cannot
  override a deployment, request ID, user identity or reviewer.
- Use needs to impose dependencies. Only collect shares answers, and only
  from up to eight direct dependencies. The reviewer sees the same selected
  dependencies as the worker. Every task receives the objective.
- The worker returns a nonempty string of up to 6,000 UTF-16 code units.
  The reviewer returns a boolean passed field and, for rejection, a feedback
  string of up to 1,500 code units. A revision receives the previous answer
  and feedback. A rejected answer never passes to a dependent task.
- When revisions run out, the task is rejected, descendants are blocked,
  and independent work continues. The final status is needs_review.
  Invalid output or transport errors stop scheduling and release the lock
  after active tasks settle. Revisions may repeat a worker's actions.
  Use text-only or idempotent agents and retain runtime approval policies.

## Compare schedules before dispatch

Run an offline simulation with the included migration example. It needs no
runtime, credentials or checkpoint.

```sh
node examples/mission.mjs analyze examples/mission-scheduling.json
```

Choose a `schedule` in the operator configuration. The dashboard shows the
selected policy. Its stages always represent graph depth, even when tasks
from multiple stages run together.

| Schedule | When a task can start | Example elapsed units |
| --- | --- | ---: |
| layered (default) | All earlier stages have finished | 11 |
| ready | Its own dependencies have finished | 10 |
| critical | Same as ready, favoring the longest remaining chain for equal priorities | 9 |

All modes require accepted prerequisites for dispatch. A rejection blocks
descendants. Explicit priority wins over chain length. Remaining ties follow
declaration order. A task holds one worker slot and one global concurrency
slot across all reviews and revisions. Running work is never preempted.
Keep layered scheduling if independent branches must wait for a stage boundary.

Set `durations` to relative whole time units per registered capability, from
1 to 86400. Unspecified capabilities use one unit. Include expected review
and revision time in each estimate. These hints affect critical scheduling
and simulation only. They do not impose timeouts. Keep both scheduling
settings unchanged on resume.

The report shows the longest dependency chain, each worker's assigned work
and an optimistic lower bound combining the chain, global concurrency and
worker slots. The three timelines assume every task passes and takes exactly
its estimated duration. They exclude planning, human decisions and runtime
queue delays. Real completion order can change the schedule. No policy is
guaranteed to be fastest.

In Node, call `analyzeMission(config)` for fixed tasks or
`analyzeMission(config, candidateTasks)` for a proposed dynamic plan. Both
use the same validation and session budget as preview. The report includes
deployment and task names but omits prompts and instructions.

## Recover from worker and reviewer failures

By default a session error stops the mission. For text-only or idempotent
agents, add these fields to the fixed migration example to allow one
replacement per worker and reviewer in each round.

```json
{
  "maxRetries": 1,
  "failurePolicy": "isolate",
  "maxSessions": 24
}
```

Inspect the policy and worst-case session count during plan approval.
Enabling retries authorizes automatic replacements. A failed session may
already have performed actions or incurred charges. The SDK checks the
retained session identity and status before starting a new attempt with
the same input and a distinct request ID.

| Runtime outcome | Behavior |
| --- | --- |
| Confirmed failed | Retry that role up to maxRetries times. A reviewer retry reuses the candidate. |
| Cancelled or expired | Never replace the session automatically. |
| Exhausted or non-retryable terminal failure | Stop by default. With isolate, record a failed task, block descendants and finish independent work. |
| Negative review | Use the revision allowance to request an improved answer. |
| Unknown status, identity mismatch, invalid output or planner error | Stop scheduling. No automatic replacement. |

An isolated failure produces a needs_review mission. The delivery decision
shows the affected role, reason, round count and attempts in the failed
round. No failed candidate reaches a dependent task. The operator can
still withhold all results. Dashboard session history distinguishes rounds
from attempts. Progress callbacks count both from zero, while reports and
outcomes count from one. Resume checks retained failures again and reuses
existing replacements. Leave the policy and retry limit unchanged.

## Limits and recovery

The upper bound includes the optional planner and both roles in every round.

`plannerCount + 2 * tasks * (1 + maxRevisions) * (1 + maxRetries)`

A fixed plan over budget fails before dispatch. A dynamic plan is checked
after the planner returns. Session counts do not cap tokens, elapsed time
or provider charges.

| Setting | Default | Range |
| --- | ---: | ---: |
| maxTasks | 8 | 1–32 |
| maxRevisions | 1 | 0–3 |
| maxRetries | 0 | 0–3 |
| maxSessions | 33 | 2–257 |
| concurrency | 4 | 1–16 |
| slots per worker | 1 | 1–16 |

Global concurrency counts active tasks. Each holds its worker slot during
review and revision. Review sessions can run concurrently up to the global
limit. Different deployment names do not guarantee different underlying models.

```sh
node examples/mission.mjs resume examples/mission.json "$HOME/readiness.json"
```

Resume with the same runtime, configuration, authenticated principal and
retained sessions. The checkpoint stores task IDs, deployments, session
references and hashes, omitting raw prompts, outputs and approval decisions.
The SDK re-reads retained results and requests both decisions again. A lost
create response reuses the original request ID. Deduplication depends on
runtime retention. Remote sessions continue after local cancellation.
A session that failed remotely may require a new mission. After a process
crash, confirm the original writer is gone before removing a stale .lock file.

## Embed in Node

```js
import { runMission, workflowStatus } from "@zyvor/sentra-agent/workflow";

export async function coordinate(client, config, checkpoint, review, signal) {
  const result = await runMission(client, config, {
    checkpoint, signal,
    onProgress: event => console.log(event.taskId, event.event, event.sessions),
    approve: request => review(request),
  });
  return { result, status: workflowStatus(checkpoint) };
}
```

Supply a synchronous progress listener and a trusted review interface that
returns literal true to proceed. Declining either gate withholds task output
from the returned result. A decline does not erase runtime records.
The example packs draft text only. They have no direct infrastructure access.

## Watch a mission and export a report

Once the checkpoint exists, open a second terminal in sdk/agent-runtime.
Use the same checkpoint path as the running mission.

```sh
node examples/mission-dashboard.mjs serve "$HOME/readiness.json"
```

Open the printed loopback URL locally and keep it private. The page refreshes
every three seconds during active phases. Pause refresh to explore dependency
links or expand session history. Make approvals in the original terminal.
Ctrl+C in the dashboard terminal stops only the viewer.

A task can wait for a dependency without reading its answer. Check **Reads
from** for the permitted inputs and **Blocked by** for failed prerequisites.
A completed reviewer session can still reject a task. The session budget
counts reserved attempts, including unconfirmed starts. It does not estimate
token use or charges.

For a one-time JSON view or a printable, self-contained HTML file, run:

```sh
node examples/mission-dashboard.mjs inspect "$HOME/readiness.json"
node examples/mission-dashboard.mjs export "$HOME/readiness.json" "$HOME/readiness-report.html"
```

Export requires a new filename. Keep reports private. They contain task,
deployment, capability and session identifiers, but omit prompts, answers
and reviewer feedback. Node integrations can import `missionSnapshot(path)`
and `renderMissionDashboard(path)` from `@zyvor/sentra-agent/workflow`.

The viewer reads the last saved checkpoint and never contacts the runtime.
Check the timestamp if a writer stops unexpectedly. Remote work can continue.
Resuming a mission rebuilds its task view as results replay and keeps existing
session records. Older checkpoints gain monitoring on resume. Inspection
alone never upgrades a checkpoint.

## Attribute model usage and check a budget

Use the same configuration, runtime URL and credentials as the mission.
Copy examples/mission-prices.json and replace the illustrative model ID
and rates with your own prices per million input and output tokens.
Run the following from sdk/agent-runtime.

```sh
node examples/mission-usage.mjs examples/mission.json "$HOME/readiness.json" "$HOME/prices.json" 2.50
```

The last two arguments are optional. Without a price file you still get
token counts, but calls without a price make the cost estimate partial.
The budget is in the price file's currency. This check reads a snapshot
of recorded activity. It cannot stop a running mission or enforce spending.

| Exit | Meaning |
| ---: | --- |
| 0 | Complete report, below budget if supplied |
| 2 | Invalid inputs, failed verification or runtime error |
| 3 | Known cost reached or exceeded the budget, even with partial data |
| 4 | Incomplete report with no confirmed budget breach |

For Node integrations import `missionUsage` from `@zyvor/sentra-agent/workflow`
and call `await missionUsage(client, config, { checkpoint, priceFile, budget })`
with the parsed price file. The report groups recorded model activity by
deployment, task, role, model and session. The planner has no task ID.
The initial, revisions and retries counters partition total usage. A retry
during a revision belongs only to retries. Group totals describe different
views of the same calls and should never be added together.

The SDK reads session metadata and up to 500 recent audit events per
confirmed session. It checks session identity and the runtime's audit chain
flag. An unverified chain or mismatched session aborts the report. A full
window, missing audit or token data, unknown price, unconfirmed start,
active session or unsettled checkpoint makes the estimate partial. Older
checkpoints may lack an order-independent input digest. If their original
hash cannot be matched, the session is marked legacy_input_unverified.
A partial estimate never reports remaining funds. Inspect the session
issues and settled flag before relying on a total.

Known cost covers priced model calls with token data. It excludes hosting
and other fees. Reports omit prompts, responses, credentials and raw audit
payloads. Keep task, model, deployment and session identifiers private.

## Pause new sessions on a spending limit

Add a top-level `spend` field to a mission before starting it. This example
allows USD 2.50 in estimated model charges and reserves USD 0.10 before
each session. Replace the example model ID and rates with the actual prices
per million input and output tokens. Use the same three-letter currency
throughout the price file.

```json
{
  "spend": {
    "limitMicros": 2500000,
    "reserveMicros": 100000,
    "priceFile": {
      "currency": "USD",
      "prices": {
        "example-model": { "input_per_mtok": 2, "output_per_mtok": 4 }
      }
    }
  }
}
```

Both amounts are positive integers in millionths of the currency unit.
Use `node examples/mission.mjs analyze config.json` before starting a fixed
mission. The spend section shows the maximum simultaneous reservations
under the initial balance and concurrency limit. It also checks whether
the worst-case session count fits if every session costs its reservation.
The scheduling timelines still assume unconstrained funding.

1. The SDK reserves funds before starting a planner, worker, reviewer,
   revision or retry. Parallel tasks wait while active sessions hold funds.
2. A completed or confirmed failed session is checked against its scoped
   runtime audit. The SDK replaces the reservation with estimated charges
   rounded up to a whole micro-unit per session. Unused funds become available.
3. If the next reservation cannot fit, the SDK stops dispatch. Missing prices,
   incomplete evidence, failed model calls or no recorded call or cache hit
   also pause admission. An invalid audit chain or identity mismatch aborts
   the run. The local dashboard shows recorded and reserved spending.
4. Catch `MissionBudgetError` in Node or check exit code 3 from mission.mjs.
   Inspect the checkpoint and runtime audit. Resume with unchanged configuration
   after missing evidence becomes available. A restart checks past sessions
   again and retains reservations for unresolved starts. For a funding
   shortfall, follow the limit review procedure below.

This is a session admission check. An active session can exceed its reservation
and remote work can continue after local cancellation. Choose a conservative
reservation and set runtime or provider limits for stronger controls. Charges
outside recorded model calls are excluded. The usage reporter defaults to
the configured price file for guarded runs. Omitting spend preserves the
original behavior and requires no additional audit access.

## Increase a paused mission's spending limit

Use this procedure for `limit_reached` or `insufficient_reserve`. An incomplete
audit needs investigation before a limit change. The funding command reads
the recorded session charges and never starts an agent.

Keep the original configuration. Copy it to a separate file and increase
only `spend.limitMicros`. Preserve key order. For example, changing 2500000
to 3000000 raises a USD 2.50 limit to USD 3.00. Use the same runtime and
authenticated principal as the original mission.

```sh
node examples/mission-funding.mjs preview current.json higher.json "$HOME/readiness.json"
node examples/mission-funding.mjs apply current.json higher.json "$HOME/readiness.json"
node examples/mission.mjs resume higher.json "$HOME/readiness.json"
```

1. Preview compares the proposed total with audited spending plus one
   reservation. Check `minimumMicros`, `shortfallMicros` and
   `availableReservations`. A single reservation may cover only the worker.
   Allow for reviewers, revisions and retries too. Preview exits with code 3
   if the higher limit is still insufficient.
2. Apply takes the writer lock and requires an interactive terminal. Enter
   the proposed **total** in micro-units to confirm. A different answer
   declines the change and exits with code 1. Errors exit with code 2.
   The SDK rechecks the balance and checkpoint after confirmation.
   Active, missing or unverified sessions prevent approval.
3. Approval atomically binds the checkpoint to the higher configuration.
   Keep that file for subsequent resumes and usage reports. The dashboard
   shows the approved amounts, time and session count. The history is local
   checkpoint metadata. It does not authorize later increases.
4. Resume separately. The run keeps its request IDs and rechecks retained
   results. Plan and delivery decisions are still required. Approval alone
   never dispatches work or transfers money.

For Node integrations, import `reviewMissionFunding` from
`@zyvor/sentra-agent/workflow`. Call it with `client, current, proposed,
{ checkpoint }` for preview. To apply, supply an `approve` callback in the
options that displays the proposed total and returns literal true only
after an operator confirms. The callback receives a copy of the proposal.
Declines, cancellation and stale reviews leave the configuration binding
unchanged. Reopen a live dashboard after a pause to restart refresh.

## Review answers before sharing them with another task

Use the optional `handoffs` list to control which capabilities can share
answers. Inspect the included migration example offline before starting it.

```sh
node examples/mission.mjs preview examples/mission-handoffs.json
node examples/mission.mjs analyze examples/mission-handoffs.json
```

A risk assessment feeds an internal summary. The customer update reads only
the summary, which could still contain the original findings. These rules
require an operator to review the summary before it reaches the update task.

```json
{
  "handoffs": [
    { "from": "risk", "to": "planning", "action": "allow" },
    { "from": "planning", "to": "synthesis", "action": "allow" },
    { "from": "risk", "to": "synthesis", "action": "review" }
  ]
}
```

| Setting | Effect |
| --- | --- |
| Field omitted | Existing missions continue to share answers through collect. |
| Empty list | Tasks may wait for dependencies but cannot collect answers. |
| allow | Permit this source and destination capability pair. |
| review | Require explicit approval before releasing inputs to the destination worker and its reviewer. |
| Pair omitted from a configured list | Reject the plan before any worker starts, including for indirect sources. |

List each pair once, including any transfers between tasks with the same
capability. Only collect carries source information. An ordering dependency
in needs alone does not. The SDK follows every collected input through the
graph, even when an intermediate answer appears to omit the original text.
A dynamic planner cannot set these rules. Its planning session can still
incur charges before the SDK checks the proposed graph.

Preview and analysis list each destination's possible source task IDs in
`origins` and the subset requiring approval in `review`. The dashboard
links these IDs without exposing answers. The interactive CLI displays
the direct answers, destination instruction, worker and reviewer. Treat
this text as untrusted and keep the terminal private.

For Node integrations, supply `approveHandoff(request)` in the runMission
options whenever a rule specifies review. The callback receives a copy of
the direct answers in `request.dependencies`. Show them to the operator
alongside the destination and source IDs. Only literal true permits sharing.
The SDK serializes these prompts across parallel branches. One decision
covers the destination task's reviews, revisions and retries in this run.

Declining marks that task withheld. Its descendants are blocked, independent
work continues and the final status is needs_review. Callback errors or
cancellation interrupt the mission. Resume requires unchanged rules and
asks again. A later refusal cannot retract inputs already sent to a prior
session. Plan and delivery approvals still apply.

These controls cover collected task answers. Every task still receives
the shared objective. The normal reviewer sees worker candidates. Use
separate runtime permissions for tools, shared storage and external access.

## Check deployments before starting a mission

After deploying the packs, set SENTRA_AGENT_URL and SENTRA_AGENT_TOKEN
for an operator with access to the agent records. Run either command
from sdk/agent-runtime to inspect deployments without starting sessions.

```sh
node examples/mission.mjs preflight examples/mission-fixed.json
node examples/mission.mjs preflight examples/mission.json
```

A fixed plan checks the assigned workers and reviewer. A dynamic plan
checks the planner, every candidate worker and the reviewer before a
planner session can incur charges. The dynamic maximum is the configured
session cap. The final plan can use fewer sessions.

The CLI returns 0 when no deployment has blocking errors, 4 for failed
readiness checks and 2 for invalid configuration or other errors. Inspect
each deployment's errors and warnings. The report includes deployment
names, versions, SHA-256 digests, capacity and model configuration status.
It omits model endpoints, credential names, sandbox IDs and task inputs.

### Enforce checks during execution

Add this field to the mission configuration before the first run. The
example packs use model sockets, so this example requires a configured
endpoint for every checked deployment.

```json
{
  "readiness": {
    "startPolicy": "prefer-warm",
    "requireModel": true
  }
}
```

| Start policy | Admission behavior |
| --- | --- |
| prefer-warm | Empty or inaccessible pools generate warnings. The runtime may cold-start. |
| require-warm | Every checked deployment needs an enabled pool with at least one ready sandbox. Each session requests warm admission. |
| cold-only | Skip pool reads and request a fresh cold sandbox for every session. |

A pool reporting the wrong deployment or version blocks either warm mode.
Capacity warnings compare the configured session ceiling and current
warm count with an upper bound on simultaneous demand. Dependencies may
reduce demand. A ready sandbox is single-use. Preflight reserves no slots,
so a later warm request can still fail. Strict checks run again on resume,
including for deployments with retained sessions.

For a per-user home, supply an explicit user_id in the configuration.
Preflight cannot infer a token's user identity. Model checks validate
endpoint presence only. They never send an inference request or verify
provider credentials, runtime quotas or network reachability.

For an operator-approved deployment set, add a digests object inside
readiness. Map every configured deployment name, including idle workers,
to its trusted lowercase 64-character SHA-256 digest. Compare the values
with your release records before approving. Fixed plans only fetch
deployments they use.

By default, the SDK records checked digests in the checkpoint, compares them on
resume and fetches the active deployment again before each create request.
It verifies the returned session version and start policy before consuming
results. The runtime selects the live version when it receives the request.
A deployment can change between the final read and creation. The SDK
then rejects the mismatched response, but a remote session may already
have started. Coordinate rollouts with mission execution when this matters.

### Use from Node

Import preflightMission and MissionReadinessError from
`@zyvor/sentra-agent/workflow`. Call `await preflightMission(client, config)`
to get the report. With readiness configured, runMission performs its
own checks, exposes the report in the plan approval and throws
MissionReadinessError with a report if the initial checks fail. Omit
readiness to retain the original dispatch behavior without deployment
reads. Standalone preflight remains available either way.

### Require server-side deployment verification

Upgrade the runtime before enabling this optional check. Add the following
to your configuration before starting the mission.

```json
{
  "readiness": {
    "verifiedStart": true,
    "requireModel": true,
    "startPolicy": "prefer-warm"
  }
}
```

The planner, workers, reviewers, retries and revisions all use
`POST /v1/sessions/verified`. Each request carries the full deployment
digest from preflight. The runtime checks it against the record used to
choose and provision the sandbox. An intervening promotion either leaves
the selected record in use or produces HTTP 412 before provisioning.
The runtime never switches the request to the newly promoted version.

Use readiness.digests as well to require specific operator-approved releases.
Without explicit digests, verifiedStart binds the run to the deployment
observed during preflight. The standalone preflight is read-only and cannot
establish support for the new POST route. An unsupported endpoint fails
without retrying on the ordinary route. Resolve the deployment mismatch
before resuming. Keep the original configuration and request IDs.

Outside missions, use the same check directly.

```js
const session = await client.sessions.createVerified(
  { agent: "mission-worker", input, request_id: requestId },
  approvedDigest,
);
```
