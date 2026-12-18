# Investigating failures across runs

Open **Runs → Incidents** or visit `/app/runs?view=incidents`. This view works from the sessions visible to the current account. It does not restart agents, request approvals or perform rollback.

## Find the scope

1. Choose 15 minutes, one hour, six hours or a day. The view compares that period with the immediately preceding period of the same duration. It uses its own agent filter so the run list's search and status filters cannot hide successful outcomes from the denominator.
2. Check the counts alongside the rate. A period with no outcomes displays **No outcomes**. Two failures out of two and 200 out of 200 have the same rate but warrant different investigations.
3. Check the widest five-minute cluster. A sliding window counts distinct agents across all failure categories, including clusters that cross a clock boundary. Ties favor more affected runs and then the newest interval. A single agent retrying repeatedly cannot create a multi-agent cluster. Shared timing is a lead, not evidence of a common cause.
4. Select a category, expand **Affected versions** and inspect the timeline and family links. A parent in the same group may explain related failures. The grouping includes retries, so the run count is not a count of independent incidents.

The view holds its snapshot while the Runs page continues polling. Choose **Use latest poll** to replace the snapshot and clear the report sample. Changing the period or agent also takes a fresh snapshot. A failed poll hides the analysis until the session list loads successfully.

## Verify evidence

Select **Inspect latest host reports** for the current category. The console requests up to 12 recent affected runs, at most three reads at once. It checks each report against the session ID, agent and status. Missing or mismatched reports count as unavailable. Counts for failed checks, remaining work and rollback entries cover the verified sample only. A rollback entry does not establish that rollback succeeded. Switching groups discards the result and stops scheduling more reads.

## Interpretation and handoff

- The rate is failed plus expired runs divided by failed, expired and completed runs. Active and cancelled sessions are excluded. The last update time determines inclusion, using an exclusive start and inclusive end. Later metadata updates may move a run between periods.
- Expiration takes precedence over error text. The other categories use simple patterns on the first 4,096 characters of the error. Unrecognized failures appear under **Other**. A category absent from the selected period has no drill-down, even if it occurred earlier.
- **Export counts** downloads the periods, totals, cluster times and aggregate category counts for the snapshot. It omits raw errors, inputs, names, run IDs, version strings and host report contents. Treat timing and counts as operational information.
