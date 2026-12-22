# Queue GPU sessions from a trusted operator host

Use `sentra-gpu` to admit a fixed batch when other workloads may already
hold devices. The client controls when to try. FluxVM owns allocation.
A queue is a local request file plus a private progress journal. No daemon
runs after the command exits. Use a Linux host and a private local directory
with file locking and atomic rename support.

## Prepare a batch

Install the [Python SDK](README.md). Set SENTRA_AGENT_URL and
SENTRA_AGENT_TOKEN for an operator that can read deployments, list the
relevant sessions and submit verified jobs. Use HTTPS on remote hosts.
For GPU prerequisites see [Merion GPU cells](../../docs/agents/operator/runtime-reference.md#gpus).

Save an array as jobs.json. Replace the example digest with the trusted
full deployment digest, which covers the bundle and its manifest.

```json
[
  {
    "agent": "inference",
    "request_id": "eval-37-part-1",
    "user_id": "alice",
    "ttl_seconds": 900,
    "expected_digest_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "input": {"part": 1}
  }
]
```

Use 1–256 requests and a CLI file no larger than 1 MiB. Use a unique
request ID for each job per agent. Each agent must have one consistent
digest, a QEMU backend and 1–8 GPUs per cell. Use a positive session TTL.
Only cold-only starts are accepted. This is the default for the queue.
Specify the exact runtime owner when using scoped credentials. Omit user_id
only when the session will have no owner. Protect the request file as it
contains job inputs.

## Preview, submit and resume

```sh
sentra-gpu jobs.json --cap 4 --journal ./eval-37.json
sentra-gpu jobs.json --cap 4 --journal ./eval-37.json --confirm --polls 30 --interval 5
```

Preview validates all deployments and checks visible session history. The
zero-based candidates list shows what fits the queue budget assuming host
capacity is available. Preview does not reserve devices or write the journal.
The second command can run agents and consume budget. Repeat it with the
same request file, runtime, principal and journal to resume.

- The cap counts requested GPUs for this batch only. Other clients and
  other journals have separate budgets. A completed session holds its
  allocation until Merion reports sandbox_released. Newly accepted jobs
  are charged conservatively until the next poll.
- Each pass visits owners in round-robin order, preserving input order per
  owner before backfill. If a job cannot fit, a smaller one can run.
  A GPU capacity refusal skips equal or larger requests for the remainder
  of that pass. There is no host-wide fairness guarantee.
- Only a 503 with Merion's specific GPU exhaustion message permits a
  later retry. Each poll refreshes history before submission. Poll limits
  count passes, not elapsed time. Each API call has its own timeout.
- A journal lock excludes concurrent writers using the same path. Before
  each submission, the client persists an uncertain marker. After a crash
  or lost response, a matching session can resolve it on the next run.
  Absence from history alone never authorizes another submission.
- Keep the original journal. It contains an identity fingerprint of the
  runtime URL and requests, per-job states, attempts, session IDs and HTTP
  status codes. It omits tokens, raw inputs and error text. Keep it private
  and do not edit it. The fingerprint does not authenticate the file.

Exit 0 means planned or fully admitted. It does not mean tasks succeeded.
Exit 1 means waiting, stopped, uncertain, rejected, missing history or a
conflict. For uncertain or inconsistent history, inspect runtime sessions
and audit records before making any new request. Retention may remove
receipts. Never discard the journal to force another attempt. Exit 2
indicates an invocation, access, deployment, lock or storage error.
Stopping the client does not cancel already accepted sessions.

```python
import json
from pathlib import Path

# client is a configured sentra_agent.Client
jobs = json.loads(Path("jobs.json").read_text())
plan = client.submit_gpu_queue(jobs, cap=4, journal="eval-37.json")
print(plan["state"], plan.get("candidates", []))
```

Use confirm=True to submit. Pass a threading.Event as stop to interrupt
polling or prevent subsequent attempts after the signal is observed.
