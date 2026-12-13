# Planning agent schedules

Administrators can choose **New schedule** in **Triggers**. Choose an agent and a preset or a five-field UTC cron expression. This planner sends no user ID. Use a user-scoped workflow for agents requiring per-user home volumes.

## Preview

The fields are minute, hour, day of month, month and weekday. Lists, ascending ranges and positive steps are supported. Both day fields must match. Sunday is 0 or 7. For example, `0 9 1 * 1` matches only when the first day of the month is Monday.

The planner uses the browser clock, starting at the next minute and looking ahead 366 days. It shows up to five cron matches in UTC and the browser's time zone. The weekly count covers seven rolling days before stop conditions. Local times can shift with daylight saving time. The runtime uses its own clock and may delay or skip starts while another session is active.

The overlap warning compares the five preview times with known next starts of enabled schedules for the selected agent. It cannot detect all future overlaps or concurrent edits.

## Limits and activation

The planner defaults to ten runs. Supply at least one positive limit. Lifetime counts from creation. The spend threshold is checked after completed work and can be exceeded. Consecutive no-progress limits use the runtime's accounting. Input is optional JSON stored with the schedule. Avoid secrets.

**Review and activate** opens a confirmation with the agent, cron, first expected start and configured limits. Confirming creates an enabled schedule that can spend model budget. Cancel to leave the draft unchanged. If the response is uncertain, refresh the list before trying again.

Expand a schedule in Triggers to see reported run count, recorded cost, stop conditions, no-progress count and stop reason. Deleting a schedule does not cancel sessions already started.

## Verification

Run npm test and npm run build from web. Run node schedule-planner-smoke.mjs with Chromium for desktop and phone checks against a mocked gateway.
