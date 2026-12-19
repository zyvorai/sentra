# Follow an agent conversation

Start a conversation with the [Python swarm router](../sdk/agent-runtime-python/SWARMS.md). Open **Runs → Swarms** at `/app/runs?view=swarms` in the console connected to that runtime.

The view updates with the Runs poll. It follows the latest updated conversation until you select a specific conversation. The owner and run ID together distinguish conversations. Access follows the session list returned by the gateway.

## Trace a decision

1. Check the leader, number of participants and peer deliveries. The operator's initial task is shown in round one and excluded from peer message counts.
2. Expand **Delivered routes** to see how many messages reached each recipient from each sender. A message appears once the receiving session is visible. An outbound message waiting at the router is not yet visible here.
3. Choose a participant to find turns they received or sent messages into. Each card represents one recipient's complete inbox for that round. The round selector narrows the timeline without changing the summary.
4. Use **Reveal text** for an individual message. The console renders untrusted text literally. Messages come from the existing session inventory and may contain secrets. Hiding a message is a display preference. The monitor does not display the agent's private state field.
5. If the last round includes a completed leader and there are no detected gaps or blockers, **Reveal leader answer** reads that session's event stream. The reader requires matching session IDs and increasing sequence numbers. It stops after ten seconds or 2 MiB. A final answer must match the swarm protocol and fit in 16 KiB. Check the router's own result before acting. The router can reject a final answer when other messages are pending.

## Investigate interruptions

- **Needs attention** includes waiting, overdue, failed, expired, cancelled, hibernating and hibernated sessions. A running session with no updates for 15 minutes is marked quiet. Open its run before deciding whether to intervene.
- **Check history** indicates inconsistent or incomplete visible records. Missing prior senders, changed peer lists, duplicate turns and unconfirmed routes can arise from incomplete history or reused identifiers. Session inputs are claims about routing. They cannot establish authenticated provenance.
- **Turns ended** describes the visible sessions only. If the router stopped before admitting the next round, inspect its trace. Follow the SDK recovery instructions with the original run ID and configuration.
- **Export full conversation counts** downloads aggregate counts and warning categories for all visible rounds of the selected conversation, regardless of the timeline filters. The export excludes names, IDs, messages, state and the leader answer.

This view does not start, resume or cancel sessions.

## Build a specialist dispatch team

Open **Build a swarm team** and select **Transfer dispatch** to use the
[three example agents](../sdk/agent-runtime-python/SWARMS.md#dispatch-one-task-to-a-specialist).
For a custom team, choose **Specialist dispatch** under **Coordination**.
Select one leader and 2–15 workers. All peer routes must be available under
the deployed manifests. The builder never changes those permissions.

1. Choose the maximum cost in a common unit, maximum estimated seconds and
   minimum number of eligible offers. Choose the lowest cost or shortest
   time as the first selection criterion.
2. Open **Compare sample quotes**. Enter whole numbers or mark each worker
   as declining. Missing or invalid entries block the preview. A valid
   scenario with too few eligible offers shows human review.
3. Try **Load 100 GiB example** with the preset. Express wins on time and
   economy wins on cost. Reduce the cost ceiling to 200 with two offers
   required to see why neither would get the assignment. Ties use the other
   metric and then the worker name in ASCII order.
4. Load deployments, review the route matrix and choose the sizing button
   under **Execution limits**. For N workers the five-round protocol reserves
   N + 4 sessions and 2N + 2 messages. Timeout and parallelism stay unchanged.
5. Review the pinned versions and download team.json. Run
   `sentra-swarm team.json --check` against the intended runtime.

The simulator does not contact workers. It can model a policy before
deployments are available. It cannot predict actual offers or enforce
spending. Quotes live only in the open editor and never enter the exported
team. Changing members or leader clears the sample quotes. The export
contains the current policy, including any ceilings changed during simulation.
