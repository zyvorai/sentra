# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Synchronous client for the Sentra Agent Runtime."""

import json
from contextlib import closing, contextmanager
from http.client import HTTPConnection, HTTPSConnection
from urllib.parse import urlencode, urlsplit
from sentra_feedback import (feedback_body, preview_regression, review_feedback,
                             save_body, validate_rating)
from uuid import UUID
from sentra_batch import review_batch as review_batch
from sentra_goals import GoalClient, goal_progress
from sentra_evals import evaluate_run, wait_eval
from sentra_schedules import preview_cron, schedule_body, review_schedules


class RuntimeAPIError(Exception):
    def __init__(self, status: int, detail: str):
        self.status = status
        self.detail = detail
        super().__init__(f"Sentra HTTP {status}: {detail}")


class SessionError(Exception):
    """A terminal failure reported by the runtime."""

    def __init__(self, session_id, status, detail=None):
        self.session_id = session_id
        self.status = status
        super().__init__(detail or f"agent session {status}")


class StreamError(Exception):
    """An incomplete or invalid stream. Resume after the last processed cursor."""


def _frames(response, maximum):
    """Decode LF/CRLF SSE records, including multi-line data and keepalives."""
    data = []
    event_type = None
    size = 0
    first = True
    while True:
        raw = response.readline(maximum + 1)
        if not raw:
            if data:
                raise StreamError("incomplete event at end of stream")
            return
        size += len(raw)
        if size > maximum:
            raise StreamError("event exceeds max_event_bytes")
        if first:
            raw = raw.removeprefix(b"\xef\xbb\xbf")
            first = False
        line = raw.removesuffix(b"\n").removesuffix(b"\r")
        if not line:
            if data:
                if event_type == b"error":
                    raise StreamError("runtime reported an event stream error")
                try:
                    event = json.loads(b"\n".join(data).decode("utf-8"))
                except ValueError:
                    raise StreamError("invalid event JSON") from None
                yield event
            data = []
            event_type = None
            size = 0
            continue
        field, _, value = line.partition(b":")
        if field == b"data":
            data.append(value.removeprefix(b" "))
        elif field == b"event":
            event_type = value.removeprefix(b" ")


class Client:
    def __init__(self, base_url="http://127.0.0.1:9096", *, token=None, timeout=30):
        url = urlsplit(base_url)
        if (url.scheme not in ("http", "https") or not url.hostname
                or url.username is not None or url.query or url.fragment):
            raise ValueError("Expected an HTTP(S) runtime URL without credentials, query or fragment")
        self._url = url
        self._token = token
        self._timeout = timeout
        self.goals = GoalClient(self)

    @contextmanager
    def _response(self, method, path, payload=None, *, accept="application/json"):
        url = self._url
        transport = HTTPSConnection if url.scheme == "https" else HTTPConnection
        conn = transport(url.hostname, url.port, timeout=self._timeout)
        headers = {"Accept": accept}
        if self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        body = None
        if payload is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(payload, allow_nan=False).encode()
        try:
            # Never forward a bearer token through a redirect.
            conn.request(method, url.path.rstrip("/") + "/v1/" + path, body, headers)
            response = conn.getresponse()
            if not 200 <= response.status < 300:
                raw = response.read()
                try:
                    detail = json.loads(raw)["error"]
                except (ValueError, TypeError, KeyError):
                    detail = response.reason
                raise RuntimeAPIError(response.status, detail)
            with response:
                yield response
        finally:
            conn.close()

    def _request(self, method, path, payload=None):
        with self._response(method, path, payload) as response:
            raw = response.read()
            return json.loads(raw) if raw else None

    def submit_gpu_queue(self, requests, **options):
        """Preview or resume a digest-pinned GPU queue."""
        from sentra_gpu import queue
        return queue(self, requests, **options)

    def warm_pool(self, agent):
        """Return deployment and standby counts without sandbox identifiers."""
        from sentra_pool import _view
        return _view(self, agent)

    def pool_report(self, agent, **options):
        from sentra_pool import report
        return report(self, agent, **options)

    def plan_warm_pools(self, agents, **options):
        from sentra_capacity import plan
        return plan(self, agents, **options)

    def wait_warm_pool(self, agent, **options):
        from sentra_pool import wait_ready
        return wait_ready(self, agent, **options)

    def submit_warm_batch(self, requests, **options):
        from sentra_pool import admit
        return admit(self, requests, **options)

    def route_model(self, request, profiles, history, **options):
        """Preview or submit a verified model-specific deployment."""
        from sentra_router import route
        return route(self, request, profiles, history, **options)

    def escalate_route(self, receipt, request, profiles, history, **options):
        """Review or apply a single budgeted upgrade after a failed host check."""
        from sentra_router import escalate
        return escalate(self, receipt, request, profiles, history, **options)

    def observe_route(self, receipt):
        """Read a terminal routed session for future routing decisions."""
        from sentra_router import observe
        return observe(self, receipt)

    def list_agents(self):
        return self._request("GET", "agents")["items"]

    def list_sessions(self):
        return self._request("GET", "sessions")["items"]

    def create_session(self, agent, input=None, *, request_id=None, ttl_seconds=None,
                       start_policy=None, user_id=None, expected_digest_sha256=None):
        """Reuse request_id for retries of the same task on the same agent."""
        options = dict(request_id=request_id, ttl_seconds=ttl_seconds,
                       start_policy=start_policy, user_id=user_id)
        body = {k: v for k, v in options.items() if v is not None}
        request = dict(body, agent=agent, input=input)
        if expected_digest_sha256 is None:
            return self._request("POST", "sessions", request)
        digest = expected_digest_sha256
        if (not isinstance(digest, str) or len(digest) != 64
                or any(char not in "0123456789abcdef" for char in digest)):
            raise ValueError("expected a lowercase SHA-256 deployment digest")
        session = self._request("POST", "sessions/verified",
                                {"expected_digest_sha256": digest, "request": request})
        if (not isinstance(session, dict) or session.get("agent") != agent
                or session.get("agent_version") != digest[:12]):
            raise RuntimeError("unexpected verified session deployment")
        return session

    def fork_session(self, session_id):
        """Request one live FluxVM fork. Never retry automatically on a lost response."""
        return self._request("POST", f"sessions/{UUID(str(session_id))}/fork")

    def get_session(self, session_id):
        return self._request("GET", f"sessions/{UUID(str(session_id))}")

    def steer(self, session_id, message):
        return self._request("POST", f"sessions/{UUID(str(session_id))}/steer", {"message": message})

    def hibernate(self, session_id):
        return self._request("POST", f"sessions/{UUID(str(session_id))}/hibernate", {})

    def resume(self, session_id):
        return self._request("POST", f"sessions/{UUID(str(session_id))}/resume", {})

    def cancel(self, session_id):
        return self._request("POST", f"sessions/{UUID(str(session_id))}/cancel", {})

    def delete_session(self, session_id):
        self._request("DELETE", f"sessions/{UUID(str(session_id))}")

    def events(self, session_id, *, after=0, max_event_bytes=16 * 1024 * 1024):
        """Yield session events after an exclusive sequence number. Close on early exit."""
        sid = str(UUID(str(session_id)))
        if type(after) is not int or not 0 <= after < 2**64:
            raise ValueError("after must be an unsigned 64-bit integer")
        if type(max_event_bytes) is not int or not 0 < max_event_bytes < 2**31:
            raise ValueError("max_event_bytes must be a positive integer below 2 GiB")
        path = f"sessions/{sid}/events?after={after}"
        with self._response("GET", path, accept="text/event-stream") as response:
            if response.headers.get_content_type() != "text/event-stream":
                raise StreamError("expected a text/event-stream response")
            for event in _frames(response, max_event_bytes):
                if (not isinstance(event, dict) or event.get("session_id") != sid
                        or not isinstance(event.get("kind"), str) or not event["kind"]
                        or "data" not in event):
                    raise StreamError("invalid or mismatched session event")
                seq = event.get("seq")
                if type(seq) is not int or not 0 < seq < 2**64:
                    raise StreamError("invalid event sequence")
                if seq > after:
                    after = seq
                    yield event

    def result(self, session_id, *, after=0, max_event_bytes=16 * 1024 * 1024):
        """Wait for a result. One extra read covers a terminal event racing EOF."""
        sid = str(UUID(str(session_id)))
        cursor = after
        for attempt in range(2):
            with closing(self.events(sid, after=cursor, max_event_bytes=max_event_bytes)) as events:
                for event in events:
                    cursor = event["seq"]
                    kind, data = event["kind"], event["data"]
                    if kind == "session.result":
                        return data
                    if kind in ("session.failed", "session.cancelled", "session.expired"):
                        detail = data.get("error") if isinstance(data, dict) else None
                        raise SessionError(sid, kind.split(".")[1], detail)
            latest = self.get_session(sid)
            status = latest["status"]
            if attempt == 0 and latest.get("last_event_seq", 0) > cursor:
                continue
            if status in ("failed", "cancelled", "expired"):
                raise SessionError(sid, status, latest.get("error"))
            raise StreamError(f"stream ended without a result at sequence {cursor} ({status})")

    def report(self, session_id):
        """Return the host's checks, remaining work and rollback information."""
        return self._request("GET", f"sessions/{UUID(str(session_id))}/report")

    def cockpit(self, session_id):
        return self._request("GET", f"sessions/{UUID(str(session_id))}/cockpit")

    def recording(self, session_id):
        """Export a masked recording. The runtime audits this operation."""
        return self._request("GET", f"sessions/{UUID(str(session_id))}/recording")

    def timeline(self, session_id, *, signer):
        """Export and verify a masked activity timeline against a pinned public key."""
        from sentra_timeline import timeline
        return timeline(self, session_id, signer)

    def verify_recording(self, recording):
        """Verify the signature. Compare the returned signer with your expected key."""
        return self._request("POST", "recordings/verify", recording)

    def check_swarm(self, **options):
        """Validate a team and its live deployments without creating sessions."""
        from sentra_swarm import check_swarm
        return check_swarm(self, **options)

    def run_swarm(self, run_id, leader, task, **options):
        """Route messages between pinned agents until the leader returns a final answer."""
        from sentra_swarm import run_swarm
        return run_swarm(self, run_id, leader, task, **options)

    def plan_batch(self, requests, *, require_verified=False):
        """Match requests to visible sessions without creating any."""
        from sentra_batch import plan_batch
        return plan_batch(self, requests, require_verified)

    def submit_batch(self, requests, *, concurrency=4, stop_on_error=True, stop=None, require_verified=False):
        """Submit missing sessions once. Pass a threading.Event to stop queued work."""
        from sentra_batch import submit_batch
        return submit_batch(self, requests, concurrency, stop_on_error, stop, require_verified)

    def rate_session(self, session_id, rating, *, note=None, correction=None, user_id=None):
        body = feedback_body(rating, note, correction, user_id)
        return self._request("POST", f"sessions/{UUID(str(session_id))}/feedback", body)

    def session_feedback(self, session_id):
        return self._request("GET", f"sessions/{UUID(str(session_id))}/feedback")["items"]

    def list_feedback(self, *, agent=None, rating=None):
        filters = {}
        if agent is not None:
            if not isinstance(agent, str) or not agent.strip():
                raise ValueError("agent must be a nonempty string")
            filters["agent"] = agent
        if rating is not None:
            filters["rating"] = validate_rating(rating)
        query = "?" + urlencode(filters) if filters else ""
        return self._request("GET", "feedback" + query)["items"]

    def save_as_eval(self, session_id, *, eval_id=None, name=None, case_name=None):
        body = save_body(eval_id, name, case_name)
        return self._request("POST", f"sessions/{UUID(str(session_id))}/save-as-eval", body)

    def list_schedules(self):
        return self._request("GET", "schedules")["items"]

    def create_schedule(self, agent, cron, input=None, *, bounds=None, user_id=None):
        body = schedule_body(agent, cron, input, bounds, user_id)
        return self._request("POST", "schedules", body)

    def delete_schedule(self, schedule_id):
        self._request("DELETE", f"schedules/{UUID(str(schedule_id))}")

    def list_evals(self):
        return self._request("GET", "evals")["items"]

    def create_eval(self, name, agent, cases):
        return self._request("POST", "evals", {"name": name, "agent": agent, "cases": cases})

    def delete_eval(self, eval_id):
        self._request("DELETE", f"evals/{UUID(str(eval_id))}")

    def set_eval_nightly(self, eval_id, enabled):
        if type(enabled) is not bool:
            raise ValueError("enabled must be a boolean")
        return self._request("PATCH", f"evals/{UUID(str(eval_id))}", {"nightly": enabled})

    def run_eval(self, eval_id):
        """Start one run against the deployed agent and return its initial record."""
        return self._request("POST", f"evals/{UUID(str(eval_id))}/run")

    def list_eval_runs(self, *, eval_id=None):
        query = "" if eval_id is None else f"?eval_id={UUID(str(eval_id))}"
        return self._request("GET", "eval-runs" + query)["items"]

    def wait_eval(self, run, *, max_polls=300, interval=2, stop=None):
        """Poll an existing run. Set a threading.Event to stop waiting locally."""
        return wait_eval(self, run, max_polls=max_polls, interval=interval, stop=stop)
