# Comparing saved agent evaluations

Open **Evals** as an administrator. Choose **Compare runs** on a set with at least two complete runs. Comparison reads the results already loaded in the console. It does not schedule sessions, call a judge, spend model budget or change the promotion gate.

## Review a change

1. Check the version and run ID for each side. The newest completed run is the candidate. The default baseline is the newest older run of another version, falling back to the previous run of the same version.
2. Select any two complete runs in the set or swap their roles. Changes are candidate minus baseline. Selections and history stay fixed while polling continues. Close and reopen the comparison to refresh.
3. Filter by outcome, search by case name or sort by largest cost increase. Expand a case to see each side's check results, execution errors and available session links.
4. Download the full comparison for offline review. Filters affect only the display.

## Reading the numbers

Only finished runs with a valid start time and exactly the declared nonzero number of results are eligible. The two run summaries cover all cases on each side. Duration uses recorded start and finish times. A missing or invalid interval is unavailable. An execution error or invalid cost makes the corresponding total cost unavailable.

The change summary compares cases with the same unique name and the same recorded checks. Ordering checks differently or reordering JSON object keys does not change the match. Changed checks, missing checks, duplicate names, execution errors, additions and removals are classified separately. The saved results do not establish whether inputs changed. Review the underlying sessions before attributing a change to the agent version.

The percentage point change uses the matched cases as its denominator. The cost change sums their reported USD differences. Both are unavailable when no cases match. An invalid matched cost also suppresses the cost change. These figures may differ from the card's overall pass rate and previous-version alert, which use the entire run.

**Mixed history** means at least one pass and one failure among matching checks in the candidate and up to nine earlier complete runs of that version. Missing cases, errors and ambiguous results are skipped. Mixed outcomes alone do not prove nondeterminism.

## Export and testing

The sentra.eval-comparison.v1 JSON report includes run and eval IDs, agent and version names, case names, outcomes, recent pass history and aggregate metrics. It omits session IDs, check definitions, judge explanations and error text. Treat case names and identifiers as internal data.

Run npm test and npm run build from web, then run node eval-comparison-smoke.mjs with Chromium available. The smoke test uses a mocked gateway and verifies desktop and phone layouts, filters, selection, exports and absence of evaluation writes.
