# Resumable agent workflows

Use the Node.js workflow runner to coordinate deployed agents on one machine.
The runner saves progress to a local file. Sentra still executes each task in
a separate session and applies its normal admission, approval and budget rules.
Each admitted step can incur a charge.

## Run a review

Start with [team-workflow.json](examples/team-workflow.json). Set the revision
and agent names to deployments you control. Review plans like code. A plan
can launch agents and share their results using your runtime permissions.

From the installed SDK, set FABRIC_AGENT_URL and FABRIC_AGENT_TOKEN in the
environment. The default endpoint is http://127.0.0.1:9096. Use HTTPS for a
remote runtime. Keep the token out of plan files. From a checkout, substitute
`node src/cli.js` for `fabric-agent` in the commands below.

```sh
fabric-agent workflow validate examples/team-workflow.json
mkdir -m 700 review-run
fabric-agent workflow run examples/team-workflow.json review-run/state.json
```

Validation is offline. It prints dependency layers and limits and checks the
entire graph before any session starts. It cannot check whether a server has
the agents installed. The example runs the compatibility review and tests
together. Documentation review waits for the reviewer slot. The report needs
all three steps to succeed, but receives only the two reviews.

From another terminal, inspect progress without printing result data.

```sh
fabric-agent workflow status review-run/state.json
```

The status view is the last local observation. Session IDs let you inspect
live activity in Sentra. A completed session means the agent returned a result.
Use an agent that signals failure for a failing test suite if you want that
outcome to block downstream work.

## Check deployments and pin a run

Run `fabric-agent workflow preflight plan.json` before launching an expensive graph.
It reads each distinct deployment once, with up to four concurrent reads. It creates
no sessions or checkpoints. Exit code 0 means these checks passed, 2 means a
deployment or step needs attention, and 1 indicates a command or plan error.

The report lists affected steps in plan order. Each entry in `blocked` traces the
problem to its root step IDs, including dependencies used only for ordering.
For example, if two reviews depend on a missing reader, the final report lists
that reader step once. The report includes agent names and step IDs. It omits
inputs, user IDs, manifest contents and server error bodies.

Preflight checks deployment identity, optional digest pins, and configured
capacity. It conservatively flags steps missing an explicit user ID for a
per-user home, even if the token might supply one. Capacity warnings compare
the configured limit with an upper bound from the number of steps and local
concurrency limits. Dependencies can reduce actual demand. Preflight does
not reserve slots or check warm pools, permissions to launch, or quota.

A successful report contains a candidate `digests` map. Compare it with your
approved release before adding it to the plan. The SDK supports the same checks.

```js
import { preflightWorkflow, runWorkflow } from "@zyvor/sentra-agent/workflow";

const pinned = { ...plan, digests: approvedDigests };
const report = await preflightWorkflow(client, pinned);
if (report.ready) {
  await runWorkflow(client, pinned, { checkpoint: "review-run/state.json" });
}
```

Preflight is optional. The runner enforces pins independently at each new
start through `POST /v1/sessions/verified`. A changed deployment (HTTP 412)
or unsupported endpoint stops the runner without falling back. Already
admitted sessions may continue. Resume with the same pins and checkpoint
after resolving the incident. Reconnection checks the recorded session
identity and its 12-character version. Only admission checks the full digest.
Completed steps still reuse local results.

## Scheduling and input contract

| Field | Behavior |
| --- | --- |
| concurrency | Maximum active steps in this run, 1–64, default 4 |
| digests | Optional map of every agent name to its 64-character lowercase SHA-256 deployment digest |
| agentLimits | Optional cap per named agent within this run, 1–64 |
| steps | 1–256 entries, each with a unique ID and an agent |
| id | 1–64 ASCII letters, digits, underscores or hyphens |
| priority | Higher integers run first among eligible steps. Ties use declaration order. Default 0 |
| needs | IDs that must all complete successfully. Forward references are allowed |
| collect | Subset of direct dependencies whose result values may be shared |
| input | JSON input passed unchanged when collect is empty |
| user_id, ttl_seconds, start_policy | Optional runtime session parameters |

Work starts when prerequisites and both capacity limits allow it. There is no
global barrier between layers. Priority never preempts a running task. Failed,
cancelled or expired prerequisites skip their descendants. Other branches can
finish. The CLI exits with 0 on success, 2 for unsuccessful terminal jobs, 1
for an operational error and 130 on a handled interruption.

When collect is populated, the receiving agent gets an object containing
`input` (the original input or null) and `results` (a map keyed by selected
step IDs). Treat returned values as untrusted. Forward only data the receiving
agent is allowed to see. The runner never evaluates scripts from a plan.
Use [runTeam](TEAM.md) for custom JavaScript input mapping.

## Recovery

Ctrl+C detaches the CLI. Remote work may keep running and consuming budget.
Cancel remote sessions separately if needed. Reconnect with the same plan,
endpoint, principal and checkpoint.

```sh
fabric-agent workflow resume examples/team-workflow.json review-run/state.json
```

| Last saved state | What resume does |
| --- | --- |
| queued | Wait for dependencies and a free slot |
| starting | Replay the original creation request with its stable request ID |
| running | Fetch the recorded session by ID and replay its event journal |
| completed | Reuse the saved value locally |
| failed, cancelled, expired, skipped | Preserve the outcome without retrying |

The runtime deduplicates creation while it retains the original session.
If an acknowledgement was lost and the session may have been deleted,
check runtime records before resuming. A missing known session or missing
terminal event stops the runner. It never silently substitutes an empty
result. A new checkpoint starts an independent run and can repeat work.
Unpinned pending steps use the deployment live at admission time.

Keep the checkpoint on a trusted local disk in a private directory. It
contains plaintext agent outputs. The runner writes a private temporary
file, syncs it, then renames it into place. The fingerprint checks the
endpoint and serialized plan, including object key order except within the digest map. It does not
authenticate the file. Never load an untrusted checkpoint. Each transition
rewrites the snapshot, so return small results or artifact references.

The adjacent .lock file holds the runner PID. After a forced process kill,
confirm that no process still owns this run before removing the stale lock.
Only one runner may own a checkpoint. Distributed locking and automatic
process restart are outside the scope of this local runner.

## SDK usage

See [workflow.ts](examples/workflow.ts). Import runWorkflow, validateWorkflow
and workflowStatus from `@zyvor/sentra-agent/workflow`. Use an AbortSignal to
stop scheduling and detach event readers. The caller should also configure
timeouts for its own HTTP transport. Jobs are returned in declaration order.
The SDK exposes completed values, while workflowStatus omits them.

## Estimate runtime and review result sharing offline

Run `fabric-agent workflow analyze plan.json` to inspect a fresh run without
credentials, network access or a checkpoint. Add a JSON policy file as the
last argument to check a proposed change in CI. For a plan where step
`read` runs on `reader` and step `summarize` collects its result on `writer`,
a policy could look like this.

```json
{
  "durations": { "read": 4, "summarize": 2 },
  "maxElapsed": 6,
  "maxPeak": 2,
  "requirePins": true,
  "allowTransfers": [["reader", "writer"]]
}
```

```sh
fabric-agent workflow analyze plan.json policy.json > analysis.json
```

The command returns 0 on success, 2 for policy violations and 1 for invalid
input. The SDK exports `analyzeWorkflow(plan, policy)` from
`@zyvor/sentra-agent/workflow`. It returns the same report and throws on
invalid input. Treat step IDs and agent names as visible in CI logs. Reports
omit input payloads, user IDs and digest values.

- **Timing** uses positive integer units per step ID. Omitted durations default
  to one. The timeline assumes successful execution with no startup overhead,
  using priority, declaration order, global concurrency and per-agent slots.
  Equal finish times release all slots together. Each step's wait starts when
  all prerequisites finish. Per-agent wait sums those delays across jobs.
- **Capacity** compares simulated elapsed time with a lower bound from the
  longest dependency path, total work and each agent's work divided by slots.
  Peak counts concurrent sessions. Both policy maxima are inclusive.
- **Transfers** follow collected results across multiple steps. An ordering
  dependency alone carries no result. If a reader feeds an editor and the
  editor feeds a publisher, the policy must also allow reader to publisher.
  A pair within a single agent needs no permission. An empty list forbids
  every cross-agent flow. Omitting the list leaves all flows visible and allowed.
- **Pins** check that the plan declares a complete digest map. Use preflight
  separately to check the live deployments.

Analysis is a static estimate. It assumes every collected result can influence
the next output and cannot observe other channels such as shared storage.
Use the same policy at launch to check the exact plan that will execute.

## Enforce a policy when starting and resuming

Pass the policy explicitly on both commands. Keep it in a trusted location.

```sh
fabric-agent workflow run plan.json state.json --policy policy.json
fabric-agent workflow resume plan.json state.json --policy policy.json
```

The SDK accepts `runWorkflow(client, plan, { checkpoint, policy })`. Add
`resume: true` to reconnect. A policy violation raises `WorkflowPolicyError`
with the analysis in `error.report`. The CLI prints that report and exits 2.
Invalid settings and checkpoint mismatches exit 1. Policy rejection occurs
before a checkpoint lock, file write or session request.

Two optional settings control live dispatch and result collection.

| Setting | Behavior |
| --- | --- |
| `maxActive` | Integer from 1 to 64. Lower the runner's concurrency to this ceiling for both simulation and execution. |
| `requireSameUser` | Set to true to require matching explicit user IDs throughout each result collection chain, even within one agent. |

For example, add `"maxActive": 2` to the policy above to keep at most two
steps active in this runner. The cap applies to this workflow only.
`maxPeak` and `maxElapsed` check estimates at admission. They cannot guarantee
a real deadline or limit sessions started by other clients.

With `requireSameUser`, ordering alone needs no user ID. For steps that send
or collect results, the runner also checks the session owner returned on
creation and reconnection before reading events. An unexpected owner stops
the runner. Already admitted remote work may continue. Completed results
are reused from the trusted local checkpoint.

Analysis and guarded status output include `policyHash`. Checkpoints bind the
normalized policy, plan and endpoint. Reordering allowed pairs or spelling
out a default duration of one leaves the policy hash unchanged. A guarded
checkpoint rejects an omitted or changed policy. Resume older unguarded
runs without a policy. The hash checks consistency and cannot authenticate
the checkpoint or the policy author. These controls apply to this SDK runner.
Restrict direct runtime access separately.

## Recover a lost start response without creating another session

If the client disconnected during a start, the checkpoint may say
`starting` even though the host accepted the request. Stop the local runner
and use the original plan, endpoint, credentials and policy. Omit the policy
flag for an unguarded run.

```sh
fabric-agent workflow reconcile plan.json state.json --policy policy.json
fabric-agent workflow reconcile plan.json state.json --policy policy.json --apply
fabric-agent workflow resume plan.json state.json --policy policy.json
```

The first command previews matches. The second takes the runner lock, reads
fresh inventory and saves all new session IDs together. Neither command starts
sessions, reads event streams, cancels work or releases downstream tasks.
Resume reconnects to the saved IDs and can start queued steps.

| Action | Meaning |
| --- | --- |
| local | The checkpoint already records a terminal outcome. |
| queued | No start has been attempted and no visible session uses this key. |
| attach | One matching session can be recorded as running for event replay. |
| confirmed | The recorded ID still matches the visible session. |
| missing | No session was visible for an outstanding start. Check user scope and retention before retrying. |
| conflict | A key is ambiguous, unexpected or inconsistent with the checkpoint. Inspect the host before resuming. |

A missing match or conflict blocks all changes and returns exit code 2.
A successful check returns 0, including when there is nothing to repair.
File, policy mismatch and inventory retrieval errors return 1. The report
describes the snapshot before repair. `applied` indicates a checkpoint write.
An already finished remote session is saved as running until resume replays
its terminal event.

The SDK exports `reconcileWorkflow(client, plan, { checkpoint, policy, apply })`
from `@zyvor/sentra-agent/workflow`. Omit `apply` for a read-only preview.
The report includes step, agent and matching session identifiers. Keep them
private. Inventory may contain sensitive inputs even though the report omits
them. Matching checks the original request key, input, start policy, explicit
owner and lifetime, parentage and pinned version prefix when configured.
Inventory cannot verify the full deployment digest or prove that an absent
session never existed. A preview can become stale while another runner works.

## Retry failed branches in a separate run

Use `retry` after every step has reached a terminal state. For a lost
response or an interrupted run, first reconcile or resume the original
checkpoint. Keep the same plan, policy, endpoint and credentials.

Suppose a review has two independent checks. Tests failed, documentation
passed and the final summary was skipped. Preview the affected steps,
create a new private checkpoint, then resume it when ready.

```sh
fabric-agent workflow retry plan.json original.json --step tests
fabric-agent workflow retry plan.json original.json --step tests --out retry.json
fabric-agent workflow resume plan.json retry.json
```

For guarded runs add `--policy policy.json` to all three commands. Omit
`--step` to retry all failed and expired steps. Repeat `--step ID` to
select an explicit set instead. Cancelled steps require explicit selection.
Review possible side effects before resuming. Each selected task receives
a **new request ID** and may repeat external actions or incur charges.

| Action | Effect in the new checkpoint |
| --- | --- |
| `retry` | Queue a selected failure, expiration or cancellation. |
| `reuse` | Carry forward a completed session ID and saved result. |
| `unblock` | Queue a previously skipped step whose upstream failures are all selected. |
| `retain` | Keep an unselected terminal failure or cancellation. |
| `blocked` | Keep a skipped step and list the unresolved root causes. |

The preview returns 2 when there is no selected work. The session count
is an upper bound because another failure can skip descendants. A partial
retry can still finish with exit code 2 while retained failures remain.
Use the latest finished checkpoint as the source for a subsequent retry.

The SDK exports `retryWorkflow(client, plan, { checkpoint, policy, steps, destination })`.
Omit `destination` to preview. Both operations are local. Creating a retry
locks both paths and requires a fresh destination on a filesystem supporting
hard links. It preserves the original file and records its run ID as
`parentRunId`. Reports omit task payloads. The new checkpoint contains
plaintext reused results and needs the same protection as the original.
Reused results are historical. Unpinned new work can run on a later deployment.

## Review retry history offline

Supply one original checkpoint and the retry checkpoints you want to inspect.
Include every intermediate parent. Order does not matter. The command reads
local files only and accepts no runtime credentials.

```sh
fabric-agent workflow history original.json retry-a.json retry-b.json
fabric-agent workflow history original.json retry-a.json retry-b.json --limits limits.json
```

The SDK equivalent is `workflowHistory(paths, limits)` from
`@zyvor/sentra-agent/workflow`. The report groups work by run and agent.
For example, if both retries repeat the same failed review, each with a new
session, the report counts two retries and one overlap. If each also reuses
a successful test result, the original test counts as one session and two
reuses.

Use nonnegative integer maxima in the optional limits file. Omitted metrics
have no limit.

```json
{
  "sessions": 25,
  "retries": 5,
  "unconfirmed": 0,
  "branches": 2,
  "overlaps": 0
}
```

| Metric | What it counts |
| --- | --- |
| sessions | Distinct recorded sessions, including running sessions. |
| retries | New sessions for previously failed, cancelled or expired steps. A newly unblocked step is a first attempt. |
| unconfirmed | Starts without a saved session ID. Reconcile them before relying on the total. |
| branches | Leaf runs among the supplied files. A single chain has one leaf. |
| overlaps | Parent and step pairs with fresh sessions in multiple direct children. This does not imply simultaneous execution. |

`recovered` counts retries that completed. `failed` includes new failures,
expirations and cancellations. A retained failure is counted only when it
first occurred. Per-run `completed` includes reused results. A passing report
means the supplied limits held even if some steps failed. Exit codes are
0 for pass, 2 for exceeded limits and 1 for invalid settings or checkpoints.

Use trusted private files. The reader checks parent links, plan and policy
consistency, session ownership across steps and unchanged reused results.
These checks cannot authenticate files or discover omitted sibling runs.
Files are read individually, so a running workflow can advance during review.
The report includes run IDs, agent names and overlapping step IDs. It omits
session IDs, file paths, credentials, saved results and their hashes.

## Estimate model costs across workflow retries

Use the same plan and runtime endpoint as the original run. Supply the
original checkpoint and each retry you want to include, with all intermediate
parents. Set the runtime credentials as for resume. The command reads session
metadata and audit windows without starting sessions or streaming results.

```sh
fabric-agent workflow usage plan.json settings.json original.json retry.json
```

Example settings with illustrative rates per million tokens follow. Use your
own provider rates. For a guarded workflow include the original policy under
the additional top-level key `policy`.

```json
{
  "budget": 5,
  "priceFile": {
    "currency": "USD",
    "prices": {
      "example-model": { "input_per_mtok": 1, "output_per_mtok": 2 }
    }
  }
}
```

The SDK exports `workflowUsage(client, plan, { checkpoints, policy, priceFile, budget, signal })`.
The report counts each original session once, even when several branches
inherit its result. `retries` is the portion of `totals` spent repeating
failed, expired or cancelled steps. A newly unblocked step is a first attempt.
Run, agent and step groups cover recorded attempts, including unconfirmed
starts. Session rows omit session IDs, prompts, user IDs and results.

- `knownCost` estimates performed model calls with complete token counts and
  prices. It excludes infrastructure and other fees. A failed workflow step
  can still contain billable model calls.
- `partial` flags missing data such as unavailable sessions, missing rates,
  missing token counts, active sessions and empty or full 500-event audit
  windows. An empty set of attempts is also partial.
- `settled` means no supplied checkpoint has queued or in-flight work.
  An incomplete or unsettled report cannot establish that spending is below
  budget. Known spend at or above the limit still triggers `reached`.

Exit code 2 means partial data, unsettled work or a reached budget. Invalid
lineage, changed session identity, failed audit verification and command
errors return 1. Otherwise the command returns 0. This is a read-only
estimate for the supplied checkpoints. It cannot discover omitted branches
or stop additional spending.

## Check the budget before preparing a retry

Use `fund-retry` to combine the retry preview with audited spending. Put
the checkpoint you want to retry first, followed by its ancestors and any
other related branches you want counted. Include all intermediate parents.
For a first retry, the original checkpoint alone is sufficient.

```sh
fabric-agent workflow fund-retry plan.json funding.json original.json
fabric-agent workflow fund-retry plan.json funding.json original.json --out next.json
```

Example funding settings follow. Use rates from your provider. For a guarded
run, add the original `policy` alongside `spend`. Optional `steps` selects
specific failures using the same rules as the retry command.

```json
{
  "spend": {
    "limitMicros": 5000000,
    "reserveMicros": 250000,
    "agents": { "writer": 500000 },
    "priceFile": {
      "currency": "USD",
      "prices": {
        "example-model": { "input_per_mtok": 1, "output_per_mtok": 2 }
      }
    }
  }
}
```

Amounts ending in Micros are positive integers in millionths of the named
currency. The settings above allow USD 5 total, with USD 0.25 per newly
queued task and USD 0.50 for each writer task. The projection includes
newly unblocked descendants. Completed outputs incur no new reserve.
Each prior session's estimated cost rounds up to a whole micro-unit.

The SDK equivalent is `fundWorkflowRetry(client, plan, { checkpoint, history,
policy, spend, steps, destination })`. Omit the destination for a preview.
An exact fit passes. Negative remaining funds indicate a shortfall.
Incomplete audit coverage, failed model calls, sessions without a performed
call or cache hit, unsettled branches, no eligible work or insufficient
reserves block preparation. The CLI returns 2 when blocked and 1 on errors.

With a destination, the SDK checks all supplied checkpoint snapshots again
under locks before publishing a private file. It leaves execution to an
explicit resume. The check is optional and applies to this preparation only.
It cannot account for omitted branches, concurrent independent approvals,
or future usage above the estimates. It neither reserves provider funds nor
enforces a spending ceiling during execution.

### Apply agent limits and check a reviewed preview

Add `agentLimitsMicros` under `spend` to cap the projected total for
individual agents. For example, `"agentLimitsMicros": { "writer": 2000000 }`
allows USD 2 for the writer when the currency is USD. The projection adds
past charges from the supplied history to the reserve for new writer tasks.
A writer with USD 1.60 in past charges and a USD 0.50 reserve would exceed
this limit by USD 0.10 even if the workflow has enough money overall.
The report lists those calculations in `agentBudgets`. A negative balance
for any listed agent blocks preparation with `agent_limit`.

To make sure a reviewed preview still applies, retain the `reviewHash`
from a passing preview and supply it when preparing the checkpoint.

```sh
fabric-agent workflow fund-retry plan.json funding.json original.json > preview.json
# After reviewing the preview, keep that file unchanged.
fabric-agent workflow fund-retry plan.json funding.json original.json \
  --expect "$(jq -er '.reviewHash' preview.json)" --out next.json
fabric-agent workflow status next.json
```

The SDK equivalent is `expectedReviewHash`. Both paths repeat the audit
reads. A mismatch returns `review_changed` without creating the destination.
Review the new figures before proceeding. The hash covers the supplied
checkpoint contents, retry selection, spending settings and usage report.
Even reordering settings keys can change it. It checks consistency and
does not authenticate a reviewer or prevent multiple separate approvals.

A prepared checkpoint records the review hash, currency, past charges,
reserve and overall limit in `fundingReview`. This receipt describes the
decision at preparation time. Use `workflow usage` for subsequent spending.

## Compare a funded retry with its reserve

After resuming a funded retry, run the following read-only check against
its checkpoint. Supply the same plan, endpoint and credentials used for
execution. Only the funded child checkpoint is needed.

```sh
fabric-agent workflow settle plan.json settlement.json next.json
```

In `settlement.json`, put the original `spend.priceFile` under the top-level
key `priceFile`. Include the original top-level `policy` for guarded runs.
Keep the price file's key order unchanged. For example, the funding example
above uses these settings for an unguarded run.

```json
{
  "priceFile": {
    "currency": "USD",
    "prices": {
      "example-model": { "input_per_mtok": 1, "output_per_mtok": 2 }
    }
  }
}
```

The SDK exports `settleWorkflowRetry(client, plan, { checkpoint, policy, priceFile })`.
New funding receipts record each queued step's allocation, a price file hash
and any per-agent ceilings. Older receipts lack these details. Use
`workflow usage` with the full checkpoint history for those runs.

The report reads audit data only for the funded attempts. A skipped step
uses zero of its reserve. A failed step can still incur model charges.
An inherited result has no new charge. Each amount is in millionths of
the receipt currency, rounded up per session using the original rates.

- `knownMicros` sums attempts with complete audit evidence. Incomplete
  groups return null for actual cost, variance and remaining funds.
- `varianceMicros` is the retry cost minus its reserve. A positive value
  means an overrun. An agent overrun can fail the check even when another
  agent used less than its allocation.
- `remainingMicros` subtracts previously reviewed charges and retry costs
  from the limit. Agents without a separate ceiling have null remaining
  funds and prior charges.

Exit code 0 means the cost comparison is complete and within both reserves
and limits. Check workflow status separately for task success. Exit code 2
means an overrun or incomplete evidence. Invalid receipts, changed prices,
identity mismatches and command errors return 1. Use trusted local files.
This estimate cannot verify provider invoices, revise older charges or
account for work outside the receipt.

## Review a workflow change before merging

Compare two plans without connecting to a runtime or opening a checkpoint.
The first plan is the baseline. Supply a third file to set optional CI limits
and duration estimates.

```sh
fabric-agent workflow diff released.json proposed.json review.json
```

For example, reject a new cross-agent result path, loss of deployment pins,
or an increase of more than two time units in the simulated schedule.

```json
{
  "limits": {
    "newTransfers": 0,
    "lostPins": 0,
    "extraElapsed": 2
  }
}
```

The SDK equivalent is `compareWorkflows(baseline, candidate, options)` from
`@zyvor/sentra-agent/workflow`. The CLI returns 0 if all supplied limits
hold, 2 for exceeded limits and 1 for invalid plans or settings. Limits
are inclusive nonnegative integers. Unspecified metrics are informational.

| Metrics | Interpretation |
| --- | --- |
| `added`, `removed`, `modified` | Compare steps by ID. A rename counts as a removal and an addition. Modified fields include relative order among retained steps, effective agent capacity and deployment changes. |
| `affected` | Count added and modified steps and their descendants in the proposed graph. A join counts once and lists all upstream changes. |
| `lostPins`, `changedPins` | Count proposed agents losing pin coverage and retained agents switching digest. If a pinned plan becomes unpinned, replacement agents also count toward lost coverage. |
| `newTransfers` | Count new direct and indirect result paths between agents. Changing a route from indirect to direct changes the recorded path. Ordering alone does not transfer data. |
| `newUserBoundaries` | Count new source and target step pairs where collected results cross users or lack explicit matching user IDs, including within one agent. |
| `extraElapsed`, `extraPeak` | Count only increases in estimated elapsed time and peak concurrent sessions. |

Use `durations` in the options file to supply positive integer times by step
ID. Each ID must occur in at least one plan. Both schedules use the same
duration for a shared ID and default to one unit for any unspecified step.
The report includes both critical paths and effective agent slot changes.
Independent branches may contend for slots even without a dependency edge.

The report includes agent names, step IDs and changed field names. It omits
input values, user IDs and deployment digests. A passing comparison can
still contain an existing policy violation. Apply the full workflow policy
separately at launch.
