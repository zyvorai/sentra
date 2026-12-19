# Agent-to-agent swarms

A Sentra swarm is a conversation between 2–16 named deployments. A Python process delivers messages using the verified session API. The leader receives the initial task. Each agent chooses its next recipients and message text. All recipients in a round can run in parallel. At the round boundary the router collects results, checks every route and groups messages by recipient. Only the leader can finish the conversation.

## Build and check a team before running it

Open **Runs → Swarms → Build a swarm team** in the console and load deployments. Choose the cutover or canary preset to use the example agents below, or select 2–16 compatible deployments yourself. The builder keeps the draft in the open view. Closing it discards the draft.

1. Choose the leader. Select **Leader and peers only** for a hub or **All peer pairs** for a full mesh. Edit individual sender-to-recipient permissions in the matrix. The builder requires two-way routes between every participant and the leader. It never changes deployment permissions. A blocked route must be removed or the team changed.
2. For voting, select at least two reviewers. Set the minimum support count and any mandatory reviewers. A membership or leader change resets the quorum to unanimity. Positive revision limits require all reviewer routes. Use the sizing button to fill in the worst-case rounds, sessions and messages. This leaves concurrency and timeout unchanged.
3. Inspect the full deployment digests against approved builds. **Recheck and download team.json** reads the visible inventory again. Missing agents, changed pins and newly blocked routes prevent export. Refresh and review any changes. The downloaded file contains names, digests, routes, limits and optional voting rules. Store it separately from credentials and task data.
4. Install the current Python client and set SENTRA_AGENT_URL and SENTRA_AGENT_TOKEN for the intended runtime. Check the saved configuration against that runtime.

```sh
sentra-swarm team.json --check
```

The check requires no user ID or task. It reads the deployment inventory without listing or starting sessions. It does not prove the agents implement the protocol or have capacity. The normal launch repeats deployment checks before each round.

| Check exit | Meaning |
| --- | --- |
| 0 | Pins, declared routes and limits passed preflight |
| 1 | Deployment inventory unavailable, inconsistent or blocked by policy |
| 2 | Invalid arguments, configuration or runtime environment |
| 4 | An agent cannot receive the leader's work or lacks a direct return route |

A normal swarm can intentionally include a one-way participant. Check mode flags that configuration for review. Indirect delivery cannot bypass the leader's route restrictions because the leader remains an origin of the task. For programmatic use, call `client.check_swarm(**team)` and inspect the returned unreachable and no_reply lists. Council checks also return worst_case resource counts.

## Try the three-agent cutover review

The example needs no model, credentials inside the guests or guest network access. Its decision concerns timing only. It makes no infrastructure changes.

| Round | Agents | Messages |
| --- | --- | --- |
| 1 | swarm-lead | Sends remaining data and throughput to swarm-copy, and the downtime budget and overhead to swarm-gate |
| 2 | swarm-copy and swarm-gate | Compute the transfer time and send the estimates directly to each other |
| 3 | swarm-copy and swarm-gate | Check the estimate against the budget and independently reply to swarm-lead |
| 4 | swarm-lead | Checks both answers and returns a decision |

For a local test without a running Sentra installation, use Python 3.10+ and Node 22.18+ from the repository checkout. The test executes the example agents with the JS SDK and a loopback HTTP/SSE runtime stub. It also checks that replay creates no extra sessions.

```sh
cd sdk/agent-runtime-python
python -m unittest -v test_swarm.GuestIntegration
```

For a configured runtime, install the Python client and deploy the three packs from the repository root. Configure the normal Merion deployment environment, including signing where required. Set SENTRA_AGENT_URL and SENTRA_AGENT_TOKEN for the Python client to the same runtime. Use HTTPS for remote access.

```sh
python -m pip install ./sdk/agent-runtime-python
./scripts/merionctl deploy examples/merion-agents/swarm-lead
./scripts/merionctl deploy examples/merion-agents/swarm-copy
./scripts/merionctl deploy examples/merion-agents/swarm-gate
```

Inspect the deployed agents with Client.list_agents(). Verify their digests against your approved builds. Save this configuration as team.json after replacing the placeholders with those full lowercase SHA-256 digests.

```json
{
  "leader": "swarm-lead",
  "deployments": {
    "swarm-lead": "<leader digest>",
    "swarm-copy": "<copy specialist digest>",
    "swarm-gate": "<gate specialist digest>"
  },
  "routes": {
    "swarm-lead": ["swarm-copy", "swarm-gate"],
    "swarm-copy": ["swarm-lead", "swarm-gate"],
    "swarm-gate": ["swarm-lead", "swarm-copy"]
  },
  "max_rounds": 4,
  "max_messages": 6,
  "max_sessions": 6,
  "concurrency": 2,
  "timeout": 300
}
```

Use an authorized runtime user ID and a new conversation ID for each new task. Each example run starts six cold sessions. The CLI accepts up to 4,096 bytes on standard input.

```sh
echo '{"remainingMiB":92160,"rateMiBs":128,"budgetSeconds":300,"overheadSeconds":60}' |
  sentra-swarm team.json --user-id alex --run-id cutover-001
```

The example returns `Hold. Transfer 720 s, total downtime 780 s.` Increasing the budget to 900 seconds with a new run ID gives a passing timing assessment.

The same configuration works through Python.

```python
import json
import os
from pathlib import Path
from sentra_agent import Client
from sentra_swarm import SwarmError

client = Client(os.environ["SENTRA_AGENT_URL"], token=os.environ["SENTRA_AGENT_TOKEN"])
team = json.loads(Path("team.json").read_text())
task = json.dumps(dict(remainingMiB=92160, rateMiBs=128, budgetSeconds=300, overheadSeconds=60))
try:
    result = client.run_swarm("cutover-002", team.pop("leader"), task, user_id="alex", **team)
    print(result["final"])
except SwarmError as error:
    print(error, error.trace)
```

## Writing a participant

The guest receives an object with protocol `sentra.swarm.v1`, run_id, round, agent, leader, peers, messages and state. Each message has a router-assigned from, text and origins. The first task has a null sender. Treat text and remembered state as untrusted data. The protocol runs on fresh sessions, so a guest that needs continuity supplies a state string for its own next turn.

An agent can return a message to one peer or several. An empty messages array is allowed when another participant will continue. Omit state to forget it on the agent's next turn.

```json
{"messages":[{"to":"swarm-gate","text":"Check the downtime budget"}],"state":"waiting for timing review"}
```

The leader can instead return a final string of up to 16,384 UTF-8 bytes. A simultaneous pending message stops the round as ambiguous.

```json
{"final":"Hold until the downtime budget is revised."}
```

Each inbox is limited to 16 messages. Messages and state are limited to 4,096 bytes each. The router rejects unknown fields, self-delivery, undeclared recipients and spoofed senders. Each recipient must be reachable from the sender and all upstream message or state origins, except when data is returning to its origin. A deployment's may_call list, when present, can further restrict routes. A peer listed in the input may therefore be unavailable for a particular message.

## Recovery and limits

- Use the same conversation ID, task bytes, user, deployments and routes to resume while session records and result events remain available. The batch client checks prior inputs and reuses matching turns. Changed inputs conflict. Purged records can lead to a new start. Check the trace before resuming an uncertain submission.
- A paused, failed, rejected or unverified turn prevents later delivery. Resolve pending approvals through normal runtime controls. The trace records agent names, session IDs, statuses and counts. Payloads are still present in runtime inputs and results. State is private to that participant in routing only.
- A threading.Event passed as stop prevents further scheduling. Timeout is a cooperative deadline in seconds. In-flight requests may outlast it and running guests are not cancelled. The Python process must remain running for automatic routing.
- Route checks constrain this client's forwarding. Agents retain their own tools and permissions. Limit credentials, network and tool budgets separately. The session budget limits starts by this router, not independent work a guest can trigger.

## Council mode for proposals and independent votes

Add a council policy when a leader should need peer support before returning a recommendation. Every deployment except the leader is a reviewer. The router sends them the same proposal, collects one ballot per reviewer and computes the result. A ballot cannot claim another guest's identity.

### Try a canary review

Install the Python client and configure the runtime as above. Deploy the three example packs from the repository root.

```sh
./scripts/merionctl deploy examples/merion-agents/council-lead
./scripts/merionctl deploy examples/merion-agents/council-capacity
./scripts/merionctl deploy examples/merion-agents/council-risk
```

Save the following as council.json and replace the deployment placeholders with approved digests.

```json
{
  "leader": "council-lead",
  "deployments": {
    "council-lead": "<leader digest>",
    "council-capacity": "<capacity reviewer digest>",
    "council-risk": "<risk reviewer digest>"
  },
  "routes": {
    "council-lead": ["council-capacity", "council-risk"],
    "council-capacity": ["council-lead", "council-risk"],
    "council-risk": ["council-lead", "council-capacity"]
  },
  "council": {
    "quorum": 2,
    "must_support": ["council-risk"],
    "revisions": 1
  },
  "max_rounds": 4,
  "max_sessions": 6,
  "max_messages": 6
}
```

```sh
echo '{"replicas":100,"spare":15,"canary":20,"limit":10}' |
  sentra-swarm council.json --user-id alex --run-id rollout-001
```

Here the capacity reviewer permits at most 15 replicas and the risk reviewer permits 10% of the fleet. Both challenge the initial 20. The leader proposes 10 and both support the revision. With zero spare replicas and a new run ID, the case ends in human review. These deterministic examples reason about supplied assumptions. They do not deploy a canary or check live inventory.

### Configure the decision rule

- Use at least two reviewers. Quorum is an absolute count above half the full panel and defaults to unanimity. Abstentions do not reduce the denominator. Every reviewer in must_support has to support the proposal even if the numerical threshold is met.
- The default revision limit is zero. Enable up to five revisions. The router checks the worst-case round, session and message budgets before admission. For R reviewers and C proposal cycles including the original, reserve 2C rounds, C × (R + 1) sessions and R × (2C − 1) routed messages. Terminal ballots are counted locally.
- Each reviewer needs a route to and from the leader. With revisions enabled, all reviewers must allow each other because feedback may flow through the revised proposal. The roster, deployment pins and voting rule are included in turn inputs. Treat these as shared panel metadata.
- A proposal receives independent votes in separate turns. Reviewers do not receive their peers' ballots in that voting round. Separate deployments do not guarantee independent models or independent evidence.

### Write compatible guests

The usual swarm envelope gains a council object containing phase, zero-based revision, policy and deployments. In the propose phase the leader returns exactly one proposal string of up to 4,096 UTF-8 bytes. On revision the previous proposal is in state and messages contain the prior ballots as JSON text. Repeating an identical proposal stops the run.

In the vote phase each reviewer receives a single message with the proposal. Return an object such as `{"vote":"challenge","reason":"The rollback window is too short."}`. Allowed votes are support, challenge and abstain. A reason is required and can use up to 2,048 UTF-8 bytes within the encoded message limit. Missing or malformed results stop the run. They never count as abstentions.

### Read the result

The Python method accepts the same council configuration. The CLI returns exit code 0 for a supported recommendation, 3 for human_review, 1 for a stopped swarm and 2 for invalid configuration. For human_review the final field is null. The caller must arrange any human follow-up. The router never grants permission to act or contacts a reviewer outside the configured panel.

The full JSON includes proposals, votes, reasons and session IDs. Use --counts-only to omit those details from CLI output. Runtime records still contain the original inputs and results. In **Runs → Swarms**, select a council and inspect each completed vote round. The console checks the proposal against the leader's result and requires the complete roster before displaying counts. The router result remains authoritative.

## Recover a stopped coordinator

Use this workflow when a coordinator exited between rounds. Stop any other
coordinator for the run first. Use the original runtime, credentials, pinned
team, owner, run ID and exact stdin bytes, including any trailing newline.

```sh
umask 077
sentra-swarm team.json --run-id cutover --user-id alex --inspect < task.json > plan.json
```

Check the exit status before using the file. Compare the session IDs and round
count with any prior trace or admission log. Inspection reads deployment and
session inventories, individual sessions and recorded result events. It
reconstructs inboxes, private state, origin checks and council votes locally.
It never submits sessions. Keep the plan private. It contains identifiers,
deployment pins, routes, limits and optional voting rules. Task text, messages,
state, proposals, votes and answers are omitted.

| Inspection result | Action |
| --- | --- |
| Exit 0, ready | Review next_agents and confirm the last recorded round was the last admitted round. |
| Exit 0, complete | Resume with the snapshot to retrieve the original result without new sessions. |
| Exit 1 | Check stderr for a reason and available trace. Resolve waiting turns or investigate missing, inconsistent or unavailable history, then inspect again. |
| Exit 2 | Check arguments, configuration, task encoding and runtime environment. |

After reviewing a successful snapshot, run the following command.

```sh
sentra-swarm team.json --run-id cutover --user-id alex --resume-from plan.json < task.json
```

The SDK exposes the same two operations. Keep the original team dictionary
separate from the returned plan.

```python
plan = client.run_swarm("cutover", task=task, user_id="alex", inspect=True, **team)
# Review the plan before continuing.
result = client.run_swarm("cutover", task=task, user_id="alex", resume_from=plan, **team)
```

Resume checks the live snapshot against the supplied one before proceeding.
It reads recorded rounds directly and rechecks the completed history before
each new batch. A partial round, duplicate key, changed task, replaced session,
unfinished turn or changed budget blocks continuation. Recovery uses the
original session, message and round limits across the whole run. Timeout
starts afresh and includes replay. A council can use --counts-only on resume.

**Retention and concurrency matter.** A whole trailing round purged before
inspection looks like a round that never started. If retention or an uncertain
submission could explain missing work, reconcile with independent records
before resuming. The snapshot assumes immutable recorded results and complete
visibility. It provides no distributed lock or atomic guarantee across reads
and admissions. Preserve the snapshot until reconciliation finishes. A plain
launch with the same ID can submit missing turns without these recovery checks.

## Dispatch one task to a specialist

Use dispatch when several workers can handle a task and you want one to do
the work. The router compares integer quotes against a cost ceiling and a
time estimate. It chooses the lowest preferred metric, breaks ties with the
other metric, then uses ascending agent name. Completion order has no effect.

The example compares two hypothetical transfer plans. Both workers see the
size. Only the selected worker receives the maintenance window. The agents
perform calculations locally and never move data.

```sh
./scripts/merionctl deploy examples/merion-agents/dispatch-lead
./scripts/merionctl deploy examples/merion-agents/dispatch-economy
./scripts/merionctl deploy examples/merion-agents/dispatch-express
```

Save this as dispatch.json after replacing the three digest placeholders with
verified deployment pins.

```json
{
  "leader": "dispatch-lead",
  "deployments": {
    "dispatch-lead": "<leader digest>",
    "dispatch-economy": "<economy digest>",
    "dispatch-express": "<express digest>"
  },
  "routes": {
    "dispatch-lead": ["dispatch-economy", "dispatch-express"],
    "dispatch-economy": ["dispatch-lead", "dispatch-express"],
    "dispatch-express": ["dispatch-lead", "dispatch-economy"]
  },
  "dispatch": {
    "max_cost": 300,
    "max_seconds": 900,
    "min_offers": 2,
    "prefer": "seconds"
  }
}
```

```sh
sentra-swarm dispatch.json --check
printf '%s' '{"sizeGiB":100,"windowSeconds":300}' |
  sentra-swarm dispatch.json --run-id transfer-1 --user-id alex
```

Express quotes 300 units and 200 seconds. Economy quotes 100 units and 800
seconds. With this policy the final answer is “dispatch-express estimates
200 s. Fits window.” Change prefer to cost and use a fresh run ID to select
economy and see a hold. Set max_cost to 200 with min_offers still at 2 to
exercise human review. The CLI exits 3 with a null final and no assignment.

### Participant contract

Every input includes dispatch.phase, policy, deployments and selected under
the dispatch object. The selected name is null until the award. Use the usual
messages and state fields. The router supplies recipients and sender identity.

| Phase | Who runs | Exact response |
| --- | --- | --- |
| brief | Leader | `{"brief":"public requirements","state":"private assignment data"}` |
| quote | All workers | `{"quote":{"cost":20,"seconds":60}}` or `{"decline":true}` |
| award | Leader | `{"assignment":"instructions for the selected worker"}` |
| work | Selected worker | `{"result":"work product"}` |
| review | Leader | `{"final":"reviewed answer"}` |

The leader receives each normalized offer as JSON text at award, alongside
its saved state. At review it receives only the work result. Brief, state,
assignment and result each allow 4096 UTF-8 bytes. The final allows 16384.
The decision includes selected, status and offers with eligible, declined,
over_budget or too_slow classifications. A malformed response stops the run.
A failed winner never triggers automatic reassignment.

Use a shared cost unit and integers from 0 to 1,000,000,000. Seconds range
from 1 to 86,400. Both maxima are required and inclusive. The default preference
is cost and the default minimum is one eligible offer. Quotes are self-reported
estimates. They do not meter spending or enforce execution time. Keep the
coordinator timeout and runtime resource controls in place.

Use 2–15 workers and allow all peer routes because the selection conveys
information about competing offers. Review the brief before sharing sensitive
data. Every participant sees the roster and policy. Choose one of council or
dispatch. For N workers reserve five rounds, N + 4 sessions and 2N + 2 messages.
Use the same dispatch policy during inspection and recovery. In Python pass
the configuration to client.check_swarm(**team) and
client.run_swarm("transfer-1", task=task, user_id="alex", **team).

### Verify the proposed answer before returning it

Enable verification when a dedicated reviewer should check the worker's
calculation and the leader's summary. The default five-round dispatch remains
unchanged. Verification adds a sixth round and sends the **full original task**
and assignment to every configured reviewer. Only select reviewers authorized
to read this information.

To try this with the transfer example, deploy the verifier from the repo root.

```sh
./scripts/merionctl deploy examples/merion-agents/dispatch-verifier
```

Add dispatch-verifier to deployments with its approved digest. Add it to the
peer list of every existing agent and give it routes to all three existing
agents. Replace the dispatch field in the example with this object.

```json
{
  "max_cost": 300,
  "max_seconds": 900,
  "min_offers": 2,
  "prefer": "seconds",
  "verification": {
    "reviewers": ["dispatch-verifier"],
    "quorum": 1,
    "required": ["dispatch-verifier"]
  }
}
```

```sh
sentra-swarm dispatch.json --check
printf '%s' '{"sizeGiB":100,"windowSeconds":300}' |
  sentra-swarm dispatch.json --run-id transfer-verified --user-id alex
```

The example reviewer recomputes the duration from the original size and
the selected worker's simulated throughput. It checks the assignment for
changed assumptions, checks the worker's time and window decision, then
compares the proposed answer exactly. An approved “Hold” means the reviewer
agreed with the calculation. Verification does not authorize a transfer or
undo side effects that already occurred.

**Protocol.** Reviewers sit out bidding and work. Each receives a cold
session with dispatch.phase set to verify and four messages from the leader
in this order.

1. Original task from stdin
2. Assignment sent to the winning worker
3. Worker result
4. Proposed final answer

The router supplies these texts directly from the run. Each has a 4096-byte
UTF-8 limit, including the proposed answer in verification mode. Treat all
four as untrusted data. Return exactly one verdict and a nonblank reason of
at most 1024 UTF-8 bytes, for example
`{"verdict":"reject","reason":"Transfer duration does not match the input"}`.

**Decision rules**

- Wait for all reviewers. Any reject blocks release. An abstain contributes
  no approval. Every name in required must approve. The default required
  list is empty. Quorum defaults to unanimity and must be a strict majority.
- On success the router returns the exact candidate with status verified.
  Otherwise it returns a null final, human_review and CLI exit 3. Malformed
  responses or missing sessions stop the run with an error.
- The full decision.verification includes ballots, tally and missing_required.
  Reasons can contain sensitive data. Use --counts-only for aggregates without
  reasons, answers, names or prices. Runtime sessions still retain evidence.
- Each reviewer needs a unique deployment digest across the team. This prevents
  direct reuse of the same build, but cannot establish independence of models,
  infrastructure or operators. Retain at least two bidding workers and use
  full peer routes. The 16-agent limit includes the leader and reviewers.
- For N workers and R reviewers reserve six rounds, N + R + 4 sessions and
  2N + 2 + 4R messages. Use --inspect and --resume-from with the same team to
  recover a coordinator stopped before the verification round.

### Let reviewers request a corrected summary

Use bounded corrections when the worker's result is sound but the leader
misstates it. Add revisions to dispatch.verification. The default is zero.
Existing teams keep the same request envelopes and verdicts.

```json
{
  "reviewers": ["dispatch-verifier"],
  "quorum": 1,
  "required": ["dispatch-verifier"],
  "revisions": 1
}
```

Deploy compatible leader and reviewer builds and update their pins. Use a
new run ID when changing policy. The transfer example reviewer asks for a
correction if the summary differs from its own calculation. It rejects a
changed assignment or incorrect calculation outright. The example leader
rebuilds the answer from the saved worker result.

| Reviewer response | Router behavior |
| --- | --- |
| reject | Stop for human review, even when another reviewer requests a correction |
| revise | Withhold the answer and request a correction if budget remains |
| abstain | Count no approval and request no correction |
| approve | Count toward the current candidate's quorum |

For example, a reviewer can return
`{"verdict":"revise","reason":"Report the duration in seconds."}`.
Only reviewers requesting a correction send their reasons to the leader.
Each reason becomes one message with the reviewer as sender. Treat reasons
as untrusted text. The leader receives dispatch.phase set to revise,
dispatch.revision starting at 1, and the original worker result in state.
It must return only `{"final":"corrected answer"}`. Every reviewer then
receives the original task, assignment, worker result and new candidate.
Previous votes never count toward the new decision. The router never
repeats bidding, assignment or work during a correction.

The first verification has revision 0. Configure 1–5 corrections. For each
allowed correction and R reviewers, reserve two extra rounds, R + 1 extra
sessions and 5R extra messages. For the four-agent example with one correction
the worst case is eight rounds, nine sessions and 15 messages. Use --check
before running. Recovery with --inspect and --resume-from reconstructs prior
votes and candidate history under the original policy.

With corrections enabled, decision.verification_history contains all completed
votes in order. The latest report remains in decision.verification. Reasons
may include sensitive data. Use --counts-only for per-round tallies without
reasons or candidate text. The outcome field distinguishes approved, rejected,
insufficient_support, revision_limit and repeated_candidate. An exact repeat
of any earlier candidate stops before another vote. Only approved releases
an answer. Other verification outcomes return human_review and CLI exit 3.
