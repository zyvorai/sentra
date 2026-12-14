# Sentra Agent Runtime Python client

Use Python 3.10+ to operate already deployed agents. The client uses only the
standard library. Agent code still runs in the configured guest runtime.

From the repository root run `python -m pip install ./sdk/agent-runtime-python`.
Set FABRIC_AGENT_URL to the runtime endpoint (use HTTPS for remote hosts)
and FABRIC_AGENT_TOKEN to a scoped bearer token.

```python
import os
from uuid import uuid4
from sentra_agent import Client

client = Client(os.environ["FABRIC_AGENT_URL"], token=os.environ["FABRIC_AGENT_TOKEN"])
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
