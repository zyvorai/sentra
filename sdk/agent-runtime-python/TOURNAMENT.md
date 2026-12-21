# Compare agent versions before release

Install the Python SDK from this directory with `python -m pip install .`.
The tournament compares two to eight stored versions of one agent against
its live deployment. It neither generates new code nor promotes a winner.

Save a policy as `reader.json`. Substitute real deployment versions and use
the same cost units as the runtime. A sample of five means five sessions
per candidate, with up to twenty per candidate.

```json
{
  "agent": "reader",
  "live": "aaaaaaaaaaaa",
  "candidates": ["bbbbbbbbbbbb", "cccccccccccc"],
  "sample": 5,
  "budget": 2.5,
  "cost_factor": 1.05
}
```

Preview locally with `sentra-tournament reader.json ./reader-job`. For real
replays, configure SENTRA_URL with the trusted runtime root (without /v1)
and SENTRA_TOKEN with operator access. The default runtime is localhost
on port 9096. Use HTTPS for remote access. Review model access, egress,
credentials and data handling before sending previous inputs to candidates.
The runtime restricts writes during shadow runs. Model usage can incur charges.

```sh
sentra-tournament reader.json ./reader-job --execute --polls 60
```

## Interpret the result

- **pending** means polling ended while a run was active. Repeat the same
  command with the same directory to continue. Polls are per candidate.
- **budget_exhausted** stops further launches. The runner sums observed
  candidate costs after each replay. An active replay can exceed the
  threshold. Use runtime limits for hard spending controls.
- **retain_live** means no candidate passed all checks with a gain.
- **review** recommends one version for human review. Inspect its run ID,
  compare outputs and run your evaluation suite before promotion.

The runtime picks recent non-shadow sessions independently for each replay.
Choose a quiet period with enough completed or failed sessions from the live
version. A sample mismatch stops comparison, even if both sets have the same
size. Each candidate must complete every session, preserve successful
answers under the runtime word-overlap test, and stay within the cost factor.
Word overlap does not establish correctness. Candidates must recover a
failure or reduce total cost. More recoveries rank first, then lower cost,
then version ID. The report omits inputs and model answers.

## Resume and reconcile

Use a private local directory for each tournament. Keep the same runtime,
tenant and policy. The command scopes receipts by runtime URL. The Python
function expects the caller to scope its own directory. Do not share one
directory across different accounts or simultaneous workers.

Each launch creates a .started marker before the POST. If a response is
lost, inspect the runtime shadow history and logs for that launch. Only
after matching the agent, candidate, operator and launch time unequivocally,
store the corresponding run UUID as a JSON string in the adjacent
`<version>.json` file. Retry the same command. If ambiguous, leave the job
stopped. Deleting receipts or starting a new directory can duplicate charges.

For offline analysis use `compare(plan(**policy), runs)` from
`sentra_tournament` with full shadow records in candidate order.
