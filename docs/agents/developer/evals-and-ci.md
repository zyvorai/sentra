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

## Hold back a regressing version automatically

Give a set a `gate` to make it a golden set for its agent. Set it when you create the set, or later (`null` removes it).

```bash
curl -s -X PATCH -H "Authorization: Bearer $SENTRA_AGENT_TOKEN" -H 'content-type: application/json' \
  $SENTRA_AGENT_URL/v1/evals/$EVAL_ID -d '{"gate": {"max_drop": 10, "max_cost_increase": 25}}'
```

| Field | A new version is held when |
|---|---|
| `max_drop` | its pass rate is more than this many points below the live version's (default 10) |
| `max_cost_increase` | its mean cost per case is more than this percent above the live version's (unset: cost is not gated) |
| `rollback` | not a hold: see [When the live version regresses](#when-the-live-version-regresses) (default `false`) |

The same settings are under **Release gate** on the set's card in the console, and on the command line:

```bash
sentra-agent eval gate ops-smoke --max-drop 10 --max-cost-increase 25 [--rollback]   # --off removes it
```

From then on a deploy of a new version answers 202 and the live version keeps serving while the candidate runs the set. The live version is run too unless it already has a complete run of the set. The candidate goes live only if every golden set of the agent passes and every case could be run. Both runs start real sessions, so they call the model and spend money.

```bash
curl -s -H "Authorization: Bearer $SENTRA_AGENT_TOKEN" $SENTRA_AGENT_URL/v1/agents/ops-healthcheck/release
```

`state` is `evaluating`, `released`, `held` or `superseded` (a newer deploy or a promote came first). Promoting or canarying a version that was not released answers 409; an operator can force it with `"override_gate": true` on the promote, or `"skip_eval_gate": true` on the canary (which then also needs the override to be made live).

The same thing from the command line, with the operator token. It exits 0 when the version was released, 2 when it was not (held, still scoring or superseded) and 1 on an error:

```bash
sentra-agent release ops-healthcheck
```

In the console, an admin sees it under an agent's **Versions**: the state, the reason and both versions' scores on each golden set. When **Make live** is refused, the reason is shown and the button becomes **Override and make live**. That is the same `override_gate` as above and needs the same admin rights as any promote.

An agent's first deploy, or a redeploy after it was retired, has nothing to be compared with and goes live at once. A restart during scoring holds the version; deploy it again.

## When the live version regresses

A golden set can be run against the live version again, by hand or with `nightly`. When such a run finishes and every case ran, the
runtime compares it with the bar the live version had to clear when it was released (without one, with the previous complete run of
the same cases). A regression by the gate's own limits writes `agent.live_regressed` to the journal and sends the approval webhook and
chat notice (event `agent.release`, state `live_regressed`).

With `"rollback": true`, the version that was replaced is also made live again (`agent.release_rolled_back`), and the regressed one is
held, so making it live needs the override. Only a version the gate itself released is rolled back: one that an admin made live by
hand, or that went live without a gate, is reported and left alone.

This is one run per case, so a flaky case or a price change can raise a false alarm. Leave `rollback` off for sets whose results vary.
Scheduled and manual runs start real sessions, with whatever the agent's policy lets them do.

## Cost and quality by version

**Trends** on a set's card, or `sentra-agent eval trends <set>`, shows the pass rate and mean cost per case of each version, from the
latest complete run of the set's current cases. A run in which a case could not run is left out.

## Manage golden sets

```bash
sentra-agent eval export ops-smoke ops-smoke.json        # cases and gate, no run history
sentra-agent eval import ops-smoke.json --name copy      # a new set, here or on another runtime
sentra-agent eval cases ops-smoke ops-smoke.json         # replace a set's cases
```

Replacing cases (also **Edit cases** in the console, or `PATCH /v1/evals/{id}` with `cases` and the current `revision`) raises the set's
`revision` and writes `eval.cases_changed`. Runs of earlier cases stay listed but no longer count as a baseline or in trends. Earlier
cases are not kept, so export first if you may want them back. Exported files hold the inputs as plain text.

## What was checked

On 2026-12-18 on a lab host: creating the set, running it (done, 1 of 1 passed), the gate passing (exit 0) and failing on a `contains` check that cannot match (exit 2), and the same gate with the old `FABRIC_AGENT_*` variables.

Rollback, the live-regression alert, trends and dataset commands are covered by tests against stand-ins only, not a real cell or model.

Not checked: `judge` checks, `max_cost` and `json_equals` against real output, `--baseline`, the GitHub Action.
