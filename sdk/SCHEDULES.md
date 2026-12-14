# Schedule an agent and review upcoming work

Use a preview to check a cron expression before submitting it. The examples
create one recurring schedule each. Run only one example for the same job.
Every successful POST creates a new record. If a request times out, inspect
the list before retrying.

## Python

```python
from sentra_agent import Client, preview_cron, review_schedules

client = Client()
cron = "0 9 * * 1-5"
print(preview_cron(cron, after="2026-12-31T23:00:00Z", count=3))

job = client.create_schedule(
    "reader", cron, {"folder": "inbox"}, user_id="alex",
    bounds={"max_runs": 10, "max_duration_secs": 1209600,
            "max_cost": 5, "max_no_progress": 3},
)
report = review_schedules(client.list_schedules())
print(report["collisions"])
print(next(row for row in report["rows"] if row["id"] == job["id"]))
# To remove the schedule later, call client.delete_schedule(job["id"]).
```

## JavaScript and TypeScript

```js
import { Fabric, previewCron, reviewSchedules } from "@zyvor/sentra-agent";

const client = new Fabric();
const cron = "0 9 * * 1-5";
console.log(previewCron(cron, { after: "2026-12-31T23:00:00Z", count: 3 }));

const job = await client.schedules.create({
  agent: "reader", cron, input: { folder: "inbox" }, user_id: "alex",
  bounds: { max_runs: 10, max_duration_secs: 1209600, max_cost: 5, max_no_progress: 3 },
});
const report = reviewSchedules(await client.schedules.list());
console.log(report.collisions, report.rows.find(row => row.id === job.id));
// To remove the schedule later, use await client.schedules.delete(job.id).
```

## Timing and limits

The preview runs locally. It defaults to five occurrences after the current
instant and accepts counts from 1 to 1,000. Use timestamps with an explicit
offset or UTC suffix. The example returns January 1, 4 and 5 at 09:00 UTC.

- Fields are minute, hour, day of month, month and weekday. Both day fields
  must match. Sunday can be 0 or 7. Numeric lists, ranges and steps work.
  A step on a single number selects just that number.
- Each next minute must fall within 366 days of the previous cursor. A sparse
  expression can succeed for one occurrence and fail for a longer preview.
  Creation checks one occurrence using the client clock. The runtime uses
  its own clock to determine the actual first start.
- Omitting bounds permits indefinite recurrence. For creation, supply positive
  integers for counts and seconds and a positive finite number for cost.
  JavaScript limits integers to safe precision. Counts must fit unsigned 32 bits.
- The runtime checks run count, elapsed duration from creation, accumulated
  cost and consecutive runs without progress in that order. A run can exceed
  the cost threshold before the runtime accounts for its result.

## Reading the report

Pass an optional `now` for repeatable reports. Each row shows remaining
allowances keyed by configured bound, with zero for exhausted limits.
A disabled schedule is `stopped`. An enabled one can be `limit_reached`
before the next scheduler tick or `expires_before_run` if its next start
falls at or beyond its duration limit.

Collisions group the recorded next starts of `due` and `scheduled` rows by
UTC minute across all agents. A pending session ID indicates that accounting
has yet to catch up. The session may still be running, which can delay later
starts. Check session status before assuming concurrent execution.

The report omits inputs and results. Removing a schedule does not cancel
an existing session.
