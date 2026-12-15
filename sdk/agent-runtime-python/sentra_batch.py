# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Read-before-write batch admission for the synchronous runtime client."""

import json
import math
import re
from datetime import datetime, timedelta
from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED


_FIELDS = {"agent", "request_id", "input", "user_id", "start_policy", "ttl_seconds", "expected_digest_sha256"}
_POLICIES = ("prefer-warm", "require-warm", "cold-only")
_MAX_SAFE = 2**53 - 1


def _check_json(value):
    if isinstance(value, dict):
        for key, child in value.items():
            if not isinstance(key, str):
                raise ValueError("input keys must be strings")
            _check_json(child)
    elif isinstance(value, list):
        for child in value:
            _check_json(child)
    elif type(value) is int:
        if abs(value) > _MAX_SAFE:
            raise ValueError("use strings for large integer identifiers")
    elif type(value) is float:
        if not math.isfinite(value) or (value.is_integer() and abs(value) > _MAX_SAFE):
            raise ValueError("unsupported JSON number")
    elif value is not None and type(value) not in (bool, str):
        raise ValueError("input must contain JSON values")


def _prepare(requests, require_verified):
    if type(require_verified) is not bool:
        raise ValueError("require_verified must be a boolean")
    if not isinstance(requests, (list, tuple)):
        raise ValueError("expected a sequence of requests")
    rows = []
    seen = set()
    for index, row in enumerate(requests):
        if not isinstance(row, dict) or set(row) - _FIELDS:
            raise ValueError(f"invalid request fields at index {index}")
        agent, key = row.get("agent"), row.get("request_id")
        if not isinstance(agent, str) or not agent or agent.strip() != agent:
            raise ValueError(f"invalid agent at index {index}")
        if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", key):
            raise ValueError(f"invalid request_id at index {index}")
        if (agent, key) in seen:
            raise ValueError(f"duplicate agent and request_id at index {index}")
        seen.add((agent, key))
        if "user_id" in row:
            user = row["user_id"]
            if not isinstance(user, str) or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,31}", user) or ".." in user:
                raise ValueError(f"invalid user_id at index {index}")
        if row.get("start_policy", "prefer-warm") not in _POLICIES:
            raise ValueError(f"invalid start_policy at index {index}")
        if "ttl_seconds" in row:
            ttl = row["ttl_seconds"]
            if type(ttl) is not int or not 0 <= ttl <= _MAX_SAFE:
                raise ValueError(f"invalid ttl_seconds at index {index}")
        try:
            _check_json(row.get("input"))
            rows.append(json.loads(json.dumps(row, allow_nan=False)))
        except (TypeError, ValueError, RecursionError):
            raise ValueError(f"invalid JSON input at index {index}") from None
    if require_verified or any("expected_digest_sha256" in row for row in rows):
        pins = {}
        for index, row in enumerate(rows):
            digest = row.get("expected_digest_sha256")
            if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
                raise ValueError(f"invalid expected_digest_sha256 at index {index}")
            if pins.setdefault(row["agent"], digest) != digest:
                raise ValueError(f"inconsistent deployment at index {index}")
    return rows


def _same(a, b):
    # JSON booleans must not match Python's 0 and 1.
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(_same(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    return a == b


def _ttl_matches(row, session):
    if "ttl_seconds" not in row:
        return True
    try:
        start, end = (datetime.fromisoformat(session[k].replace("Z", "+00:00"))
                      for k in ("created_at", "expires_at"))
        return end - start == timedelta(seconds=row["ttl_seconds"])
    except (AttributeError, ValueError, TypeError, KeyError, OverflowError):
        return False


def _match(row, session):
    return (isinstance(session, dict) and isinstance(session.get("id"), str) and session["id"]
            and session.get("agent") == row["agent"]
            and session.get("request_id") == row["request_id"]
            and ("expected_digest_sha256" not in row or
                 (session.get("agent_version") == row["expected_digest_sha256"][:12]
                  and not session.get("shadow")))
            and "input" in session and _same(row.get("input"), session["input"])
            and ("user_id" not in row or row["user_id"] == session.get("user_id"))
            and session.get("start_policy", "prefer-warm") == row.get("start_policy", "prefer-warm")
            and session.get("parent_session_id") is None and _ttl_matches(row, session))


def _outcome(index, row, state, session_id=None, http_status=None):
    return dict(index=index, agent=row["agent"], request_id=row["request_id"],
                state=state, session_id=session_id, http_status=http_status)


def _plan(client, rows):
    if not rows:
        return []
    sessions = client.list_sessions()
    if not isinstance(sessions, list):
        raise ValueError("invalid session inventory")
    by_key = {}
    for session in sessions:
        if not isinstance(session, dict) or not session.get("agent") or not session.get("id"):
            raise ValueError("invalid session inventory")
        if session.get("request_id"):
            key = (session["agent"], session["request_id"])
            by_key.setdefault(key, []).append(session)
    results = []
    for index, row in enumerate(rows):
        found = by_key.get((row["agent"], row["request_id"]), [])
        if not found:
            results.append(_outcome(index, row, "missing"))
        elif len(found) == 1 and _match(row, found[0]):
            results.append(_outcome(index, row, "existing", found[0]["id"]))
        else:
            results.append(_outcome(index, row, "conflict"))
    return results


def plan_batch(client, requests, require_verified=False):
    return _plan(client, _prepare(requests, require_verified))


def submit_batch(client, requests, concurrency, stop_on_error, stop, require_verified=False):
    if type(concurrency) is not int or not 1 <= concurrency <= 32:
        raise ValueError("concurrency must be an integer from 1 to 32")
    if type(stop_on_error) is not bool:
        raise ValueError("stop_on_error must be a boolean")
    rows = _prepare(requests, require_verified)
    results = _plan(client, rows)
    pending = iter(item["index"] for item in results if item["state"] == "missing")
    halted = any(item["state"] == "conflict" for item in results)

    def stopped():
        return stop is not None and stop.is_set()

    def create(index):
        row = rows[index]
        if stopped():
            return _outcome(index, row, "skipped")
        try:
            reply = client.create_session(**row)
        except Exception as error:
            status = getattr(error, "status", None)
            if type(status) is not int:
                status = None
            state = "rejected" if status and 400 <= status < 500 and status != 408 else "unknown"
            return _outcome(index, row, state, http_status=status)
        if not _match(row, reply):
            return _outcome(index, row, "unknown")
        return _outcome(index, row, "accepted", reply["id"])

    # Keep only active work submitted. A stop never cancels a session on the host.
    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        active = set()
        while True:
            while not halted and not stopped() and len(active) < concurrency:
                index = next(pending, None)
                if index is None:
                    break
                active.add(pool.submit(create, index))
            if not active:
                break
            done, active = wait(active, return_when=FIRST_COMPLETED)
            for future in done:
                result = future.result()
                results[result["index"]] = result
                if stop_on_error and result["state"] != "accepted":
                    halted = True
    for index in pending:
        results[index] = _outcome(index, rows[index], "skipped")
    return results


def review_batch(outcomes):
    """Group original row indexes by recovery action without exposing task identifiers."""
    if not isinstance(outcomes, (list, tuple)):
        raise ValueError("expected batch outcomes")
    report = dict(total=len(outcomes), confirmed=[], replan=[], changed=[], blocked=[])
    for index, item in enumerate(outcomes):
        if not isinstance(item, dict) or type(item.get("index")) is not int or item["index"] != index:
            raise ValueError("expected outcomes in original order")
        state, status = item.get("state"), item.get("http_status")
        if state in ("accepted", "existing"):
            if not isinstance(item.get("session_id"), str) or not item["session_id"]:
                raise ValueError("missing session ID")
            report["confirmed"].append(index)
        elif state == "rejected" and status == 412:
            report["changed"].append(index)
        elif state in ("missing", "skipped", "unknown") or (state == "rejected" and status == 429):
            report["replan"].append(index)
        elif state in ("conflict", "rejected"):
            report["blocked"].append(index)
        else:
            raise ValueError("invalid batch state")
    report["complete"] = len(report["confirmed"]) == len(outcomes)
    return report
