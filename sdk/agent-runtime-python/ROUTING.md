# Adaptive model routing

Use the synchronous Python client when several deployed agents implement
the same task with different model configurations. Keep the mapping of
agent names to models under operator control. The SDK selects a deployment.
The runtime still controls endpoint access, credentials and model failover.

## Preview and submit

Supply trusted profiles with full deployment digests and estimates for
the workload. Assign complexity in the calling application. These sample
digests and estimates are placeholders.

```python
from sentra_agent import Client

client = Client()
profiles = {
    "extract-small": dict(pin="a"*64, capacity="standard", cost_usd=0.01,
                          latency_ms=350, success_pct=91),
    "extract-large": dict(pin="b"*64, capacity="complex", cost_usd=0.06,
                          latency_ms=900, success_pct=98),
}
request = dict(request_id="invoice-803-v1", input={"invoice": "example"})
history = []
limits = dict(complexity="standard", max_cost_usd=0.08,
              max_latency_ms=1500, min_success_pct=90)
plan = client.route_model(request, profiles, history, **limits)
print(plan)
```

Preview performs no remote calls. Inspect the selected agent, scores and
exclusions. If the plan abstains, no deployment qualified. After approval
of a selected route, reuse the exact inputs and review digest.

```python
receipt = client.route_model(request, profiles, history, expect=plan["review"], **limits)
# Once the session has reached a terminal state
history.append(client.observe_route(receipt))
```

Use a unique request ID for each new task. Serialize submissions for a
given key across workers. The client checks visible sessions for conflicts
and reuses a matching session. The host scopes request IDs by agent, so
the inventory check cannot prevent concurrent creates on different agents.
On timeout, inspect runtime history before retrying the same pinned request.
The router never automatically retries on another deployment.

## How ranking works

* Set capacity and task complexity to simple, standard or complex. A
  deployment must support at least the requested level.
* Supply up to 4,096 trusted observations in chronological order, oldest
  first. Keep history separate by runtime, tenant and task family. Store it
  in your application. Session IDs must be unique. The last 50 observations
  for each agent, exact pin and complexity inform the next decision.
* A completed session needs at least one recorded host check and all
  recorded checks must pass. Failed, cancelled and expired sessions count
  as losses. Host checks can leave aspects of the task unverified.
  The configured success percentage counts as two prior observations.
* Cost comes from the session result when available. Latency spans session
  creation to its last update. For each metric the router uses the larger
  of the configured estimate and the observed nearest-rank 90th percentile.
  Missing metrics are omitted. Limits filter estimates and cannot enforce
  actual runtime charges or response times.
* Success contributes 40%, 65% or 85% of the score as complexity increases.
  The remaining weight is split equally between unused cost and latency
  allowances. Ties favor lower cost, then lower latency, then agent name.

Receipts and observations omit task and result bodies. Keep these records
private and trusted. A review digest detects changed inputs and provides
no authentication of externally supplied history.
