# Planning batches and reviewing model costs

## Estimate a batch

Open **Usage and budgets** and enter the desired number of runs, expected model calls per run and expected stored results per run. These inputs stay in the browser. The planner does not start runs, change quotas or reserve capacity.

Each limited resource contributes the number of whole runs its remaining allowance can support. The smallest count determines the estimated maximum. When multiple resources tie, the planner names all of them. **Use N runs** changes the requested count only.

For example, two available runs and 17 remaining model calls can support two runs at eight calls each. At nine calls each only one fits. Stored results may reduce either estimate.

- Runs and model calls use a rolling 24-hour window. Stored results cover all retained artifacts.
- A full artifact quota prevents admission even if a run produces zero results. Model calls are checked when invoked. A model-free run can still fit when the call quota is exhausted.
- Estimates assume no usage expires and no other work consumes capacity. Actual outputs, retries and tool behavior may change requirements. Server decisions remain authoritative.

## Review model activity as an administrator

The model table covers retained audit history across agents. Its scope differs from the personal gauges. The console refreshes about every 15 seconds. Personal and model requests report failures independently.

Search by endpoint or model and filter for failures, incomplete pricing, missing token reports or cache activity. Sorting is descending. The totals and JSON download follow the current filter. Failovers and judge activity remain separate overall counts.

- Provider calls include failures. The failure rate uses provider calls as its denominator.
- Cache hits are separate. The cache share uses provider calls plus cache hits.
- Coverage counts successful calls with confirmed pricing. Missing coverage metadata leaves the count uncertain. A recorded cost can be a subtotal. Unknown cost is distinct from a reported zero.
- Latency reflects available samples from successful calls. The console does not average endpoint averages.
- The JSON download includes endpoint and model names and the browser fetch timestamp. It omits personal quotas, judge activity and failover totals. Review before sharing.

## Verification

From web, run npm test and npm run build, then node usage-planning-smoke.mjs with Chromium. The browser test uses mocked responses and checks desktop and phone layouts, the downloaded JSON and the absence of model-usage requests for a non-admin user.
