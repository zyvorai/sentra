# Warm pool operations

Install the [Python client](README.md), set SENTRA_AGENT_URL and
SENTRA_AGENT_TOKEN, and use a principal with pool access. Remote hosts
should use HTTPS. Configure warm_pool_size on the agent deployment first.
The [runtime](../../docs/agents/operator/runtime-reference.md#fast-starts-with-single-use-warm-pools)
prepares clean paused VMs and consumes each standby once.

## Check capacity and measured startup latency

```sh
sentra-pool report reader --burst 4 --limit 200 --refill-seconds 15 \
  --budget-ms 250 --min-samples 30
```

This example requires four ready standbys now and at least 30 measured
warm starts with a warm p95 at or below 250 ms. Choose thresholds for your
environment. The command is read-only and launches no benchmark agents.

- The client reads the visible sessions endpoint, which can contain task
  inputs. Reports omit payloads, user IDs, session IDs and sandbox IDs.
  The limit applies locally after filtering to the active agent version.
  Forks are excluded. A deployment change across the read invalidates it.
- Warm and cold p50, p95 and p99 use nearest ranks of runtime startup_ms.
  Missing measurements count separately. A cold fallback is a measured
  prefer-warm request that started cold. Forced cold starts are excluded
  from fallback counts and estimated warm demand.
- ready_shortfall is the immediate gap for the requested burst.
  target_shortfall compares the burst to the deployment target.
- demand.peak counts the largest number of eligible starts in any interval
  longer than zero and up to the assumed refill time. At the exact boundary
  the oldest arrival drops out. This includes unmeasured starts. Compare
  above_target and above_runtime_limit to assess demand beyond the current
  target and the runtime maximum of 64. The model assumes independent
  replenishment and a fixed delay. It cannot see rejected requests,
  expired history or sessions hidden by permissions. It does not resize a pool.

## Wait for readiness

```sh
sentra-pool wait reader --minimum 4 --polls 30 --interval 2
```

Only ready standbys count. The command stops early for a changed deployment
or undersized target. Add --reconcile to request one reconciliation if
capacity is short and the target is sufficient. This can create, repair
or remove standby VMs. Readiness is checked again after the request.
A read does not reserve capacity. Poll limits count observations rather
than wall time and each HTTP request has its own timeout.

## Pace a verified batch

Create a JSON array of requests with stable unique request_id values and
the same deployed agent and full expected_digest_sha256. Replace the example
digest with the trusted deployment digest. Use at most 256 tasks and 1 MiB.

```json
[
  {
    "agent": "reader",
    "request_id": "run-42-part-1",
    "input": {"document": "part-1"},
    "expected_digest_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
]
```

```sh
sentra-pool batch tasks.json --reserve 1 --concurrency 4
sentra-pool batch tasks.json --reserve 1 --concurrency 4 --confirm
```

The first command plans only. The second can run real agent code and
consume budget. Both use require-warm exclusively. A conflict in the
initial request inventory blocks submission. Each wave rechecks request
history, uses the verified sessions endpoint, and submits at most the
observed ready count minus the reserve, capped by concurrency. Reserve
is advisory under competing clients. Concurrency limits simultaneous
admission calls, not total running sessions. The poll budget includes
waves that make progress.

A complete result means sessions were matched or admitted. It says
nothing about task success. After a timeout, changed deployment or
uncertain receipt, inspect outcomes and runtime history before retrying.
No uncertain writes are automatically retried. Keep the same request IDs
and account for retention. Batch output includes request and session IDs.

Exit 0 indicates a passing report, readiness, successful plan or complete
admission. Exit 1 indicates a missed threshold or incomplete admission.
Exit 2 indicates invalid arguments, access errors or other command errors.

```python
from sentra_agent import Client

client = Client()  # Local runtime. Supply base_url and token for other deployments.
counts = client.warm_pool("reader")
summary = client.pool_report("reader", burst=4, refill_seconds=15)
status = client.wait_warm_pool("reader", minimum=4, polls=10)
plan = client.submit_warm_batch(requests, reserve=1)  # requests is the JSON array above
```

Both wait and batch accept a threading.Event as stop. Setting it prevents
further queued work once observed. It does not terminate accepted sessions.
