# Parallel trials, recovery and release checks

Use the Python SDK with an operator token and a finite client timeout.
These operations can consume compute and model budgets. Restrict the
deployment's tools, credentials and egress before running experiments.
A fork inherits permissions and counters. A new sandbox alone cannot
isolate changes to external systems.

## Branch a live session

```python
from sentra_experiments import fork_trials, compare_trials

ideas = ["Test the capacity hypothesis", "Test the configuration hypothesis"]
print(fork_trials(client, parent_id, ideas))  # read-only preview
receipts = fork_trials(client, parent_id, ideas, confirm=True)
children = [r["session_id"] for r in receipts if "session_id" in r]
if children:
    print(compare_trials(client, parent_id, children))
```

Use only on a verified fork-capable FluxVM host with the runtime fork
feature enabled, a rekey-capable worker and an idle parent waiting for
steering. The runtime enforces eligibility. The SDK prepares two to five
children sequentially and dispatches instructions concurrently only after
all fork receipts match. Fork sequences can differ. Keep the parent idle.
This branches current state and cannot restore an arbitrary past event.

An unconfirmed fork may still have created a child. Inspect the parent's
events before doing anything else. Earlier children stay idle on partial
failure. A steering timeout does not imply non-delivery. No automatic
resends, cancellations or winner selection occur. Inspect the full reports
and explicitly cancel unused children. The comparison shows counts of
checks, remaining work and rollback entries, without guest output.

## Recover a read-only task

```python
from sentra_experiments import recover_task

requests = [
    dict(agent=name, expected_digest_sha256=digest, input=task,
         request_id=f"{job_id}:{index}", ttl_seconds=300, start_policy="cold-only")
    for index, (name, digest) in enumerate(authorized_deployments)
]
print(recover_task(client, requests))
history = recover_task(client, requests, confirm=True, polls=30, interval=2)
```

Use one to five independently approved, idempotent workers. Read-only
behavior must be enforced by deployment policy. Failed or expired tasks
can have partial effects. The SDK only advances after reading a matching
terminal failure or expiry. Cancellation, an active run, missing history
before a known successor, conflicting input or uncertain delivery stop
the chain. Poll limits apply per worker. Resume with the same ordered
requests and IDs while inventory is retained. Do not rerun after history
was purged. A stop event prevents further attempts but does not cancel
sessions. Budget for all workers.

## Shadow evaluation and explicit release

```python
from sentra_experiments import start_trial, release_review, promote_reviewed

trial = start_trial(client, agent, candidate, limit=10)
# After the replay finishes, inspect the stored results.
run = client._request("GET", "shadow-runs/" + trial["id"])
review = release_review(run, live)
print(review)
# Only after human review:
# promote_reviewed(client, agent, trial["id"], expected_live=live, candidate=candidate)
```

The default review needs five distinct completed replay pairs from the
specified live baseline, no changed or regressed answers, and total
candidate cost at most 110% of baseline. Improved completion is allowed.
A mixed baseline, incomplete sample or unusable cost rejects the review.
Word similarity cannot establish semantic correctness. Inspect the results.
Promotion rereads the run and live version and requires the runtime's
evaluation gate with zero allowed score drop. Coordinate release writers
because those reads and the promotion are separate requests. Inspect the
live version before retrying any uncertain release.
