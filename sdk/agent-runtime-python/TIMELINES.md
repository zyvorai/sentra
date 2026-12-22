# Review a Merion execution timeline

Install the [Python SDK](README.md). Point SENTRA_AGENT_URL at a trusted
runtime, use HTTPS on remote connections, and provide SENTRA_AGENT_TOKEN
with permission to read the sessions and verify recordings. The operator
must have enabled signed recordings. Obtain the **public** signing key
independently and set SENTRA_RECORDING_SIGNER to its 64 lowercase hex
characters. Never use the runtime's private signing seed here.

```sh
sentra-timeline "$SESSION" --html review.html
sentra-timeline "$SESSION" --baseline "$PREVIOUS" --html comparison.html
sentra-timeline "$SESSION" --require-clean --max-approval-ms 60000
```

The runtime audits each recording export. The client calls the runtime's
verification endpoint and checks the expected signer, format and session
ID. This relies on the trusted runtime. The derived report is unsigned.
Retain the original recording separately for independent verification.
Repeated exports may contain additional audit entries.

Without --html the command prints JSON. HTML is written to a new private
file and opens offline. Toggle events, journal entries and approvals to
focus on a single source. Each step number points to the original
zero-based recording index. Decision rows are derived from decided_at
and reuse the request step number. The report excludes raw contents,
journal details and subjects. Unknown action and event names appear as
other. Session IDs, timestamps, signer and recording digest remain visible.

## Reading the times

Offsets are elapsed milliseconds from session creation. The observed span
ends at the latest session update, recorded step or approval decision.
It does not grow with the viewer's wall clock. Open intervals extend only
to that horizon. A decision with no time generates a warning.

- Approval open measures the union of approval intervals, including
  overlapping requests. An open approval does not prove the agent was idle.
- Guest waiting spans session.waiting through session.running or termination.
- Hibernated spans session.hibernated through session.resumed or termination.
- Any hold is the union of all three categories. It counts overlaps once.
  None of these metrics measures CPU usage.

Comparison subtracts baseline durations from current durations. The first
change compares source, masked label and outcome in order, ignoring offsets.
A matching sequence cannot establish identical commands or outputs. Select
comparable runs yourself. Comparisons require the same pinned signing key.

## Automation

Exit 0 indicates a report that passed the requested checks. Exit 1 still
produces a report. The approval threshold fails above the requested limit,
on pending approvals or timing warnings. The clean check requires completed
status, no warnings, no pending, denied or expired approvals and no failed
journal actions. It does not certify application correctness. Exit 2 means
invalid arguments, export or verification errors, malformed evidence, or
an output failure. No command starts, approves or replays a task.

```python
from sentra_timeline import compare

# Use a configured sentra_agent.Client and a pinned public key.
current = client.timeline(session_id, signer=public_key)
previous = client.timeline(previous_id, signer=public_key)
print(current["totals"], compare(current, previous)["delta"])
```
