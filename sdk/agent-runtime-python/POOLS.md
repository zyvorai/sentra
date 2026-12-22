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

## Plan a shared standby budget

Compare up to four refill times across 1–16 enabled warm pools. The command
reads each pool before and after one sessions inventory. It never reconciles,
resizes or launches anything.

```sh
sentra-pool plan reader writer --budget 12 --coverage 95 \
  --refill-seconds 10 30 60 --limit 1000 --min-samples 20
```

```python
plan = client.plan_warm_pools(["reader", "writer"], budget=12,
                              coverage=95, refill_seconds=[10, 30, 60])
```

The budget counts standby VMs, regardless of memory or CPU differences.
Each scenario is a separate allocation. For example, two simultaneous
reader starts and one writer start need three slots for 100% coverage.
If both readers prefer warm and the writer requires warm, a budget of one
goes to the writer. With a budget of two, one reader falls back to cold.

- Each pool starts full. A warm start consumes a slot until exactly one
  refill interval later. At equal timestamps mandatory requests go first.
  Missed mandatory starts count as blocked. Other misses count as cold.
  Neither consumes a slot. There is no waiting, retry or shared refill queue.
- Coverage is a whole percentage of each agent's eligible starts rounded
  up to a whole start. All require-warm starts must also be served.
  The planner simulates sizes 0 through 64 and minimizes total blocked
  starts, then total starts short of per-agent goals, then total slots.
  Alphabetically earlier agents receive extra slots on exact ties.
  In a shortfall the best effort allocation can leave an agent with zero.
- Compare current and proposed for each agent. Both are simulated from
  target sizes, independent of live readiness. A null minimum_slots means
  even the runtime limit cannot meet that agent's goal. In that case
  minimum_budget and extra_needed are null. Otherwise extra_needed counts
  additional slots needed to pass. Unused slots need not be provisioned.
- History uses the latest eligible starts per current version, excluding
  cold-only, shadow and fork sessions. Timestamp ties at the cutoff stay
  together, subject to a hard 10,000 samples per agent. A version or target
  change invalidates the read. Insufficient history for any agent withholds
  all proposals. Rejected, expired or hidden demand cannot be inferred.
  Session inputs and identifiers are omitted from output.
- Exit 0 means every scenario has a feasible allocation. Different
  scenarios can require different allocations. Exit 1 means insufficient
  data or a shortfall. Exit 2 indicates an error. Treat results as a
  planning aid and validate host resource limits separately.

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
