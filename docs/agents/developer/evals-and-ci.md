---
title: Evals and the CI gate
sidebar_position: 3
---

# Test an agent and gate a release

An eval set is a list of cases. Each case has an input and checks on the result.

```bash
curl -s -X POST -H "Authorization: Bearer $SENTRA_AGENT_TOKEN" -H 'content-type: application/json' \
  $SENTRA_AGENT_URL/v1/evals -d '{
    "name": "ops-smoke", "agent": "ops-healthcheck",
    "cases": [{"name": "completes", "input": {}, "checks": [{"kind": "completed"}]}]
  }'
```

## Check kinds

| `kind` | Passes when |
|---|---|
| `completed` | the session reached `completed` |
| `contains` / `not_contains` | the final result as text has / lacks `text` |
| `matches` | the result matches the regular expression `pattern` |
| `json_equals` | the JSON pointer `pointer` equals `value` |
| `max_cost` | the run cost at most `usd` |
| `judge` | a grader model scores the result against `rubric` at or above `threshold` (default 0.7); needs a judge model configured |

## Run it

```bash
curl -s -X POST -H "Authorization: Bearer $SENTRA_AGENT_TOKEN" $SENTRA_AGENT_URL/v1/evals/$EVAL_ID/run
curl -s -H "Authorization: Bearer $SENTRA_AGENT_TOKEN" $SENTRA_AGENT_URL/v1/eval-runs
```

The run starts in the background (202). A second run of the same set while one is running gets 429. The run list shows per-case checks, cost and the agent version that was tested.

## Block a release

```bash
sentra-agent eval run ops-smoke --min-pass-rate 1 [--max-cost 0.50] [--baseline latest]
```

It prints the pass rate and `gate: passed` (exit code 0), or names the failed cases and `gate: FAILED (pass_rate)` (exit code 2). Put it in CI after the deploy step. There is also a GitHub Action in `sdk/agent-runtime/action/`.

## What was checked

On 2026-12-18 on a lab host: creating the set, running it (done, 1 of 1 passed), the gate passing (exit 0) and failing on a `contains` check that cannot match (exit 2), and the same gate with the old `FABRIC_AGENT_*` variables.

Not checked: `judge` checks, `max_cost` and `json_equals` against real output, `--baseline`, the GitHub Action.
