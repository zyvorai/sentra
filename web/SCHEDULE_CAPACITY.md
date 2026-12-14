# Planning capacity for recurring agent sessions

Administrators can open **Triggers → Plan capacity** to inspect one agent at
a time. The page reads the existing schedule list and agent registry. All
calculations stay in the browser. Refreshing the snapshot resets the trial.

## Compare a change

1. Choose an agent and a 6, 24, 72 or 168 hour horizon. The simulation
   begins at the next whole UTC minute. Hours are relative to that start.
2. Set a fixed duration for each session. The initial capacity is the
   deployment concurrency limit when available, otherwise one. Set it
   manually to model the capacity reserved for scheduled traffic.
3. Optionally enter a common USD cost per start. Blank means unknown.
   Zero is an explicit assumption of no additional cost.
4. Choose one schedule and offset its occurrences by up to two hours.
   Compare peak sessions, time above capacity, starts and projected spend.
5. Expand overload intervals to see contributors. Filter the hourly table
   for overload in either scenario and review the schedule breakdown.

**Find lower-conflict offsets** evaluates 14 alternatives against the
baseline. Candidates must preserve the selected schedule's number of
starts, improve at least one of peak demand or minutes above capacity,
and worsen neither. The first five results are ranked by minutes above
capacity, peak, then absolute offset. Previewing one changes only the
simulation. A time shift across days may require a different cron expression.

## Interpreting the model

The calendar uses the creation planner's five-field UTC grammar, including
the requirement that both weekday and calendar day match. Each session
occupies its start minute through the minute before completion. A session
ending exactly when another starts adds no overlap.

A schedule waits for its own previous run. If a due start is delayed,
the next occurrence must follow actual simulated dispatch. Elapsed ticks
through that dispatch minute are skipped. Different schedules may overlap.
The capacity threshold measures demand before admission control.

Remaining run limits and lifetimes constrain dispatch. Cost limits are
checked before a start, so the last completed run can exceed the budget.
No-progress counts remain fixed. A missing counter for a configured bound
excludes the schedule. Review excluded rows before making decisions.

The snapshot does not model already-running sessions, overdue work,
admission failures, pauses, retries, non-schedule traffic or future changes
to progress counters. Manual shifts can move starts outside the horizon.
Results are estimates. The browser limits simulation to 100 schedules per
agent and refuses larger sets instead of silently sampling them.

## Export and checks

The sentra.schedule-capacity.v1 JSON report contains scenario assumptions,
aggregate hours and per-schedule counts by ordinal. Money uses millionths
of a US dollar. Names, IDs, inputs, expressions and absolute times are omitted.

Run the following from the web directory with Chromium available.

```sh
npm test
npm run typecheck
npm run build
node schedule-capacity-smoke.mjs
node schedule-planner-smoke.mjs
```

Both browser checks intercept gateway requests and use synthetic data.
