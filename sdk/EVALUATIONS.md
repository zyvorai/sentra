# Compare agent evaluations in CI

Both runtime SDKs produce the same report fields. Use an existing finished run as a baseline and retain the candidate run ID from the start request. A local review does not promote or roll back an agent.

## Compare two finished runs

Python callers can use the following check.

```python
from sentra_agent import evaluate_run

review = evaluate_run(candidate, baseline=reference,
                      min_pass_rate=0.95, max_regressions=0, max_cost=2.50)
```

JavaScript and TypeScript callers can use the equivalent options.

```ts
import { evaluateRun } from "@zyvor/sentra-agent";

const review = evaluateRun(candidate, {
  baseline: reference, minPassRate: 0.95, maxRegressions: 0, maxCost: 2.50,
});
```

The default policy requires all candidate cases to pass and allows zero regressions. The reported cost cap is optional. A baseline must have a different run ID and belong to the same agent and evaluation set. Comparing two runs of the same version is supported.

## Interpret the report

Check `ok` before allowing a release step to proceed. If the helper raises an exception, the run could not be assessed. Missing results, duplicate case names and unfinished runs are errors. Each report includes the current summary, an optional baseline summary and arrays of changed case names. Case names may contain private information. Inputs, output text and grader explanations are excluded.

| Reason | Meaning |
| --- | --- |
| `case_errors` | At least one candidate case had an execution error, even if the pass rate threshold was met. |
| `pass_rate` | The candidate pass fraction is below the configured minimum. |
| `cost` | The sum of reported candidate costs exceeds the cap. |
| `incomplete_cost` | A cap was requested and some candidate cases have no numeric cost field. |
| `case_set_changed` | The candidate added or removed named cases. Review the differences before comparing releases. |
| `regressions` | More cases changed from passing to failing than the policy allows. Recoveries are listed separately. |

The runtime can report zero when an agent omits cost. The cap measures the numbers in the run report and cannot verify actual billing. Case matching uses names because run records do not contain the original input definitions.

## Polling and nightly runs

The first poll is immediate. The defaults allow 300 requests with two seconds between them. Network time is additional. Polling checks the run ID, set ID, agent, version and total. If the record disappears or becomes ambiguous, the SDK stops. It never automatically starts a replacement.

Nightly scheduling is opt-in. The runtime checks approximately every ten minutes for sets with no prior run or whose most recent start was at least 24 hours ago. Enabling the setting for an unused set can trigger a run on the next check.
