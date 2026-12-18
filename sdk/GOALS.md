# Plan and track an agent goal

Use a goal to coordinate a sequence of steps. Start with a manual goal
and ask a deployed planner for a proposal, or provide your own steps.
Planning starts a session and can incur model costs. Waiting only reads the goal.

## Request a proposal

These examples assume a deployed reader agent, a configured default planner
and a client with permission to plan. Choose one SDK to avoid creating two goals.

```python
from sentra_agent import Client, goal_progress

goals = Client().goals
goal = goals.create("reader", "Summarize the weekly inbox", max_attempts=3)
ticket = goals.plan(goal["id"])
reviewed = goals.wait_plan(ticket, max_polls=60, interval=2)
print(goal_progress(reviewed))
```

```js
import { Sentra, goalProgress } from "@zyvor/sentra-agent";

const goals = new Sentra().goals;
const goal = await goals.create({
  agent: "reader", title: "Summarize the weekly inbox", max_attempts: 3,
});
const ticket = await goals.plan(goal.id);
const reviewed = await goals.waitPlan(ticket, { maxPolls: 60, intervalMs: 2000 });
console.log(goalProgress(reviewed));
```

Use `planner` on the plan call to select another planner. Keep the returned
ticket. A previous proposal can remain visible during replanning. The wait
matches the goal and planning session IDs and stops if another session takes
over. If the planner exits without a proposal and its ID stays on the goal,
the wait can reach the poll limit. Inspect the ticket's session before
requesting another plan.

Python accepts a threading.Event as `stop`. JavaScript accepts an AbortSignal
as `signal`. Stopping the wait leaves the remote goal and planner alone.
The poll count limits requests, not wall time.

## Decide after reading the proposed steps

Inspect the full `proposed_plan.steps` privately, including inputs, requested
approvals and reasons. A progress report omits this content. Pass the complete
unchanged goal snapshot to a single decision call.

| Decision | Python | JavaScript |
| --- | --- | --- |
| Accept for manual execution | `goals.accept(reviewed)` | `await goals.accept(reviewed)` |
| Reject | `goals.reject(reviewed)` | `await goals.reject(reviewed)` |
| Accept and start automatic execution | `goals.accept(reviewed, autorun=True)` | `await goals.accept(reviewed, { autorun: true })` |

A tainted proposal means the planner read untrusted content. Only after
reviewing it, pass `confirm_tainted` explicitly if you intend to accept it.
An existing autorun setting can survive acceptance. To switch to manual
execution first, disable autorun through configure, fetch the goal again
and review the updated snapshot.

Both decisions re-fetch the goal and refuse a changed snapshot or a
replacement in progress. The runtime handles this read and the decision
as separate requests. Avoid concurrent edits and inspect the returned
goal before proceeding. After a timeout, retrieve the goal before retrying.

## Track active work

List goals with optional agent, user_id, session_id and limit filters.
The default limit is 100 and the maximum is 500. Fetch a single goal by
ID with `get`. Progress reports count each step status separately, identify
blocking approval IDs and show scheduled retries with remaining attempts.
A skipped step stays distinct from a completed one.

For a known plan, pass a list of steps to create. Each step needs a title
and can include input, detail, requires_approval and approval_reason.
Keep each input within 16 KiB and each reason within 240 characters.

Configure accepts autorun and max_attempts (1–10). Setting autorun to false
pauses automatic progression. Cancel changes the goal status to cancelled.
Check already running sessions separately. Neither action decides approvals.
