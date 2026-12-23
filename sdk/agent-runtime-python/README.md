# Sentra Agent Runtime Python client

Use Python 3.10+ to operate already deployed agents. The client uses only the
standard library. Agent code still runs in the configured guest runtime.

[Operator workflows](OPERATIONS.md) covers durable recovery, signed skill releases, reviewed team runs, project transfer policy and editor operations.

[Adaptive model routing](ROUTING.md) compares pinned model-specific deployments using cost, latency and recent outcomes.

[Instruction experiments](HARNESS.md) compare sibling runs, retest combined guidance and save operator-reviewed lessons.

[VS Code local workspace](../../integrations/vscode/README.md) opens selected guest files for editing, comparison and machine checkpoints.

[Multi-host GPU placement](PLACEMENT.md) uses trusted Gryvia pool observations to plan and dispatch jobs to reviewed Merion hosts.

[GPU queue](GPU_QUEUE.md) supports resumable, capacity-aware admission for GPU deployments.

[Execution timelines](TIMELINES.md) combines signed session events, journal actions and approval decisions in JSON or a standalone HTML report.

[Warm pool operations](POOLS.md) covers readiness checks, startup latency and verified batch admission.

See [local machines and branch review](MACHINES.md) for the optional QEMU CLI and SDK.

Run a [multi-agent swarm](SWARMS.md) with direct peer messages, parallel turns and verified session recovery.

From the repository root run `python -m pip install ./sdk/agent-runtime-python`.
Set SENTRA_AGENT_URL to the runtime endpoint (use HTTPS for remote hosts)
and SENTRA_AGENT_TOKEN to a scoped bearer token.

```python
import os
from uuid import uuid4
from sentra_agent import Client

client = Client(os.environ["SENTRA_AGENT_URL"], token=os.environ["SENTRA_AGENT_TOKEN"])
task_id = str(uuid4())  # Persist this ID and reuse it if the request times out.
session = client.create_session("echo-agent", {"text": "hello"}, request_id=task_id)
print(client.get_session(session["id"])["status"])
```

Use `list_agents()` and `list_sessions()` for discovery. Session operations
`steer(id, message)`, `hibernate(id)`, `resume(id)`, `cancel(id)` and
`delete_session(id)` return the decoded response or None for an empty body.
HTTP failures raise `RuntimeAPIError` with a numeric `status`. Transport errors
propagate directly. The client does not automatically retry requests.

Run `python -m unittest discover -s sdk/agent-runtime-python` from the repo root.

## Follow a run and resume from a checkpoint

Use an existing session ID. The cursor is exclusive. Save it only after successfully processing the corresponding event. Keep a separate cursor for each session.

```python
from contextlib import closing

sid = session["id"]
cursor = 0  # Replace with the last saved sequence for this session.
with closing(client.events(sid, after=cursor)) as stream:
    for event in stream:
        print(event["seq"], event["kind"])
        cursor = event["seq"]  # Persist alongside the session ID in your application.
        if event["kind"] == "approval.requested":
            break
```

Closing the iterator releases the HTTP connection. It leaves the agent running. The client timeout controls socket operations, not the total run duration. A stream can remain open through keepalives while the agent waits.

## Wait for output

```python
from sentra_agent import SessionError, StreamError

try:
    output = client.result(sid)
except SessionError as failure:
    print(failure.session_id, failure.status)
except StreamError:
    print("Inspect the session and its saved cursor before resuming.")
```

Starting from zero also retrieves results already recorded. Pass `after=cursor` only if the cursor precedes the result. A JSON null result returns None. A stream that closes without a result raises StreamError unless the session status indicates failure, cancellation or expiry. These terminal states raise SessionError.

If a stream ends cleanly and the session advertises newer events, the result helper makes one additional stream request after the last sequence received. It never resubmits a task. Network exceptions propagate. Both streaming methods accept `max_event_bytes` to change the default 16 MiB per event, including framing.

## Inspect host evidence

`client.cockpit(sid)` returns the session overview, including pending approvals. `client.report(sid)` returns host observations, checks, outstanding work and rollback information.

```python
recording = client.recording(sid)
verdict = client.verify_recording(recording)
expected = os.environ["SENTRA_EXPECTED_SIGNER"]
if not expected or not verdict.get("valid") or verdict.get("signer") != expected:
    raise ValueError("Recording signature or signer mismatch")
```

Use a public key obtained independently from the runtime operator. Recording requires a configured host key. Each successful export creates an audit entry, so a later recording can contain more steps. Treat recordings and agent output as sensitive.

## Plan and submit multiple sessions

Give every task a stable request ID and keep the original requests for recovery. Use the same runtime and user scope when checking a previous attempt.

```python
import threading

requests = [
    {"agent": "reader", "input": {"doc": doc}, "request_id": f"import-17:{doc}"}
    for doc in ("a", "b", "c")
]
preview = client.plan_batch(requests)
print([item["state"] for item in preview])

# Another thread can call stop.set() to stop scheduling more requests.
stop = threading.Event()
outcomes = client.submit_batch(requests, concurrency=2, stop=stop)
for item in outcomes:
    print(item["index"], item["state"], item["session_id"])
```

Planning validates the entire list locally, then reads visible sessions once. Submission always repeats the check. A conflict blocks all new writes. Results preserve input order and omit inputs, tokens and server error bodies. Use `client.get_session(item["session_id"])` to inspect a confirmed session.

The default concurrency is four, configurable from one to 32. By default, a rejection or uncertain response stops new work. Set `stop_on_error=False` to continue independent requests. Already submitted requests can finish. A stop does not cancel remote sessions.

Set `require_verified=True` on both calls and supply `expected_digest_sha256` per row to pin deployments. Use `sentra_agent.review_batch(outcomes)` to group row indexes by recovery action.

See the [batch recovery guide](../SESSION_BATCHES.md) for state meanings and limitations.

## Evaluate a deployed agent

Use an operator client. Creating a set stores the cases. Starting a run launches real sessions against the deployed version.

```python
from sentra_agent import evaluate_run

suite = client.create_eval("Echo contract", "echo-agent", [
    {"name": "returns greeting", "input": {"text": "hello"},
     "checks": [{"kind": "completed"}, {"kind": "contains", "text": "hello"}]},
])
started = client.run_eval(suite["id"])
finished = client.wait_eval(started, interval=2, max_polls=300)
review = evaluate_run(finished, min_pass_rate=1.0, max_cost=0.50)
if not review["ok"]:
    raise SystemExit(", ".join(review["reasons"]))
```

Use `list_evals()` and `list_eval_runs(eval_id=suite_id)` to resume work from existing records. Pass the original run record to `wait_eval`. A `threading.Event` supplied as `stop` interrupts the delay between polls. A request already in flight can finish. Local cancellation raises `concurrent.futures.CancelledError`. Reaching the poll limit raises `TimeoutError`. Neither cancels a remote run.

Use `set_eval_nightly(suite_id, True)` to opt into automatic evaluations, `False` to disable them, and `delete_eval(suite_id)` to remove a set. See the [evaluation guide](../EVALUATIONS.md) for baseline comparisons and reported cost limits.

## Recurring agents

[Preview UTC schedules, set run and cost limits, and review overlapping starts](../SCHEDULES.md).

## Feedback and regression cases

[Rate finished runs, review disagreements by version and save corrected examples as evaluations](../FEEDBACK.md).

## Agent goals

[Request and review plans, manage automatic execution and track blocked steps and retries](../GOALS.md).

## Require a specific deployment

Pass the trusted 64-character lowercase deployment digest to create_session.
This requires a runtime with the verified creation route.

```python
session = client.create_session(
    "echo-agent", {"text": "hello"}, request_id=task_id,
    expected_digest_sha256=os.environ["APPROVED_AGENT_SHA256"],
)
```

A changed deployment raises RuntimeAPIError with status 412 before sandbox
allocation. Retrying a request ID with incompatible session context returns
409. The client never retries an unsuccessful verified request on the
ordinary route. Reuse the same request ID and digest after a transport error.
