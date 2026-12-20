# Review knowledge and team performance

## Knowledge

Import local documents, or paste Markdown into Knowledge. Use one field
per line. Namespace keys by subject so unrelated values do not collide.

```text
Owner: Infrastructure
Review-by: 2027-01-01
Fact migration.rollback-window: 24h
Fact migration.approver: Change manager
```

Review compares values literally after trimming. Keys ignore case and
normalize whitespace. The panel shows conflicting source lines, identical
document groups, owners, missing dates and invalid or due review dates.
Dates use UTC. Up to 4,096 metadata lines of 512 characters are inspected.
It does not infer conflicts in prose, decide which source is correct,
delete memories or upload the imported documents. Select a source to
narrow the search, then review the passage before saving a memory.
The downloadable summary contains counts and a date only.

## Agent insights

Open specialist search and load the current registry. Use an owner, role,
department, skill or agent name to filter the current session window.
Only exact matches on agent and version are attributed. Refresh registry
metadata after deployment. Historical versions are excluded so current
organizational assignments do not silently rewrite their history.

For each specialist, the on-time numerator counts completed sessions whose
last update falls within the deadline measured from creation. The denominator
includes completed, failed and expired sessions. Waiting counts toward
elapsed time. The Wilson lower bound ranks small samples conservatively.
Related retries can be correlated. These figures are descriptive and
cannot establish answer accuracy or contractual SLA compliance.

Estimate value in one currency. Per-run charge applies to all matched starts,
including cancelled work. Net value equals estimated hours saved times hourly
labor value minus estimated charges. ROI divides net value by estimated
charges and is undefined for zero cost. Budget comparison is per department
over the selected window. Filtering narrows all calculations. Exports retain
department names and assumptions. No billing or enforcement occurs.
