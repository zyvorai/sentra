# Agent-to-agent swarms

A Sentra swarm is a conversation between 2–16 named deployments. A Python process delivers messages using the verified session API. The leader receives the initial task. Each agent chooses its next recipients and message text. All recipients in a round can run in parallel. At the round boundary the router collects results, checks every route and groups messages by recipient. Only the leader can finish the conversation.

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
