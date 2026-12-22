# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Operator tools for live forks, pinned failover and shadow release review."""
import math
import re
import time
from concurrent.futures import ThreadPoolExecutor
from uuid import UUID

from sentra_batch import _match, _prepare


def _require(condition, message):
    if not condition:
        raise ValueError(message)


def _id(value):
    return str(UUID(str(value)))


def _name(value):
    _require(isinstance(value, str) and re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", value)
             and ".." not in value, "invalid agent")
    return value


def _version(value):
    _require(isinstance(value, str) and re.fullmatch(r"[0-9a-f]{12}", value), "invalid version")
    return value


def _identity(session):
    return (session["agent"], session["agent_version"], session.get("user_id"))


def fork_trials(client, parent_id, instructions, *, confirm=False, expected_identity=None):
    """Prepare up to five idle copies, then steer them concurrently. Never resend."""
    parent_id = _id(parent_id)
    _require(isinstance(instructions, (tuple, list)) and 2 <= len(instructions) <= 5,
             "choose two to five alternatives")
    _require(all(isinstance(s, str) and s.strip() and len(s.encode()) <= 4096 for s in instructions),
             "invalid instruction")
    instructions = tuple(s.strip() for s in instructions)
    _require(len(set(instructions)) == len(instructions), "duplicate alternatives")
    parent = client.get_session(parent_id)
    _require(parent["id"] == parent_id and parent["status"] == "running", "parent unavailable")
    identity = _identity(parent)
    _require(expected_identity is None or identity == expected_identity, "parent identity changed")
    rows = [dict(index=i, state="planned") for i in range(len(instructions))]
    if confirm is not True:
        return rows
    sandboxes = {_id(parent["sandbox_id"])}
    ids = {parent_id}
    for row in rows:
        row["state"] = "fork-unconfirmed"
        try:
            child = client.fork_session(parent_id)
            sid, sandbox = _id(child["id"]), _id(child["sandbox_id"])
            origin = child["forked_from"]
            if (sid in ids or sandbox in sandboxes or origin["session_id"] != parent_id
                    or child["status"] != "running" or _identity(child) != identity
                    or type(origin["seq"]) is not int or origin["seq"] < 0):
                return rows
            row.update(state="idle", session_id=sid, fork_sequence=origin["seq"])
            sandboxes.add(sandbox)
            ids.add(sid)
        except Exception:
            # A timeout may have created a child. Return all known receipts
            # without guessing which unknown session belongs to this trial.
            return rows

    def steer(row):
        row["state"] = "steer-unconfirmed"
        try:
            client.steer(row["session_id"], {"instruction": instructions[row["index"]]})
            row["state"] = "submitted"
        except Exception:
            pass

    with ThreadPoolExecutor(max_workers=len(rows)) as pool:
        list(pool.map(steer, rows))
    return rows


def compare_trials(client, parent_id, session_ids):
    """Inspect a sibling group without reading task content or selecting a winner."""
    parent_id = _id(parent_id)
    ids = [_id(sid) for sid in session_ids]
    _require(1 <= len(ids) <= 5 and len(set(ids)) == len(ids) and parent_id not in ids,
             "invalid child list")
    parent = client.get_session(parent_id)
    _require(parent["id"] == parent_id, "parent mismatch")
    rows = []
    for sid in ids:
        child = client.get_session(sid)
        _require(child["id"] == sid and child.get("forked_from", {}).get("session_id") == parent_id
                 and _identity(child) == _identity(parent), "unrelated session")
        report = client.report(sid)
        _require(report["session_id"] == sid and report["agent"] == child["agent"], "report mismatch")
        checks = report["checked"]
        passed = sum(check["result"] == "passed" for check in checks)
        rows.append(dict(session_id=sid, status=child["status"], passed=passed,
                         failed=len(checks) - passed, unchecked=len(report["not_checked"]),
                         remaining=len(report["remaining"]), rollback_items=len(report["rollback"]),
                         fork_sequence=child["forked_from"]["seq"]))
    return rows


def recover_task(client, requests, *, confirm=False, polls=1, interval=2, stop=None):
    """Run an ordered chain of verified, separately authorized read-only alternatives."""
    _require(isinstance(requests, (tuple, list)) and 1 <= len(requests) <= 5, "invalid chain")
    _require(type(polls) is int and 1 <= polls <= 600 and type(interval) in (float, int)
             and 0 <= interval <= 60, "invalid polling budget")
    rows = _prepare(requests, True)
    _require(len({row["request_id"] for row in rows}) == len(rows), "duplicate request ID")
    _require(all(row.get("user_id") == rows[0].get("user_id") and row.get("start_policy") == "cold-only"
                 and 1 <= row.get("ttl_seconds", 0) <= 3600 for row in rows), "check owner, TTL and start policy")
    plan = client.plan_batch(rows, require_verified=True)
    _require(len(plan) == len(rows) and all(r["state"] in ("existing", "missing") for r in plan),
             "conflicting history")
    if confirm is not True:
        return plan
    history = []
    for index, row in enumerate(rows):
        if stop is not None and stop.is_set():
            break
        # Never recreate a missing predecessor when a later attempt exists.
        if plan[index]["state"] == "missing" and any(r["state"] == "existing" for r in plan[index+1:]):
            history.append(dict(index=index, state="history-gap"))
            break
        attempt = dict(index=index, state="unconfirmed")
        history.append(attempt)
        try:
            if plan[index]["state"] == "existing":
                sid = plan[index]["session_id"]
            else:
                created = client.create_session(**row)
                if not _match(row, created):
                    break
                sid = created["id"]
            attempt["session_id"] = _id(sid)
            for n in range(polls):
                if stop is not None and stop.is_set():
                    return history
                session = client.get_session(sid)
                if session["id"] != sid or not _match(row, session):
                    attempt["state"] = "mismatch"
                    return history
                status = session["status"]
                attempt["state"] = status
                if status in ("failed", "expired"):
                    break
                if status not in ("running", "starting", "queued") or session.get("waiting"):
                    return history
                if n + 1 < polls:
                    if stop is not None:
                        stop.wait(interval)
                    else:
                        time.sleep(interval)
            else:
                return history
        except Exception:
            attempt["state"] = "unconfirmed"
            break
    return history


def start_trial(client, agent, version, *, limit=10):
    """Start the runtime's write-restricted shadow replay for a stored candidate."""
    _require(type(limit) is int and 1 <= limit <= 20, "invalid sample limit")
    return client._request("POST", f"agents/{_name(agent)}/shadow",
                           {"version": _version(version), "limit": limit})


def release_review(run, live, *, minimum=5, cost_factor=1.1):
    """Require distinct baselines on the live deployment and unchanged or improved results."""
    _version(live)
    _require(type(minimum) is int and 1 <= minimum <= 20 and type(cost_factor) in (int, float)
             and math.isfinite(cost_factor) and cost_factor > 0, "invalid release policy")
    rows = run["items"]
    _require(run["status"] == "done" and type(run["total"]) is int and
             minimum <= len(rows) == run["total"] <= 20, "incomplete shadow sample")
    candidate = _version(run["candidate_version"])
    _require(candidate != live, "candidate already live")
    ids = set()
    old, new = 0, 0
    for row in rows:
        _require(row["baseline_version"] == live, "mixed baseline versions")
        for key in ("baseline_session", "candidate_session"):
            sid = _id(row[key])
            _require(sid not in ids, "duplicate session")
            ids.add(sid)
        for cost in (row["baseline_cost"], row["candidate_cost"]):
            _require(type(cost) in (int, float) and math.isfinite(cost) and cost >= 0, "invalid cost")
        old += row["baseline_cost"]
        new += row["candidate_cost"]
    blocked = sum(row["verdict"] not in ("same", "improved") or
                  row["candidate_status"] != "completed" for row in rows)
    return dict(agent=_name(run["agent"]), run_id=_id(run["id"]), live=live, candidate=candidate,
                sample=len(rows), blocked=blocked, baseline_cost=old, candidate_cost=new,
                eligible=blocked == 0 and math.isfinite(old) and math.isfinite(new) and new <= old * cost_factor)


def promote_reviewed(client, agent, run_id, *, expected_live, candidate, minimum=5, cost_factor=1.1):
    """Explicit release only. Read current evidence again and require the server evaluation gate."""
    path = f"agents/{_name(agent)}"
    run = client._request("GET", f"shadow-runs/{_id(run_id)}")
    live = client._request("GET", path + "/versions")["live"]
    review = release_review(run, live, minimum=minimum, cost_factor=cost_factor)
    _require(review["eligible"] and review["agent"] == agent and review["run_id"] == _id(run_id)
             and live == expected_live and review["candidate"] == candidate, "release blocked")
    return client._request("POST", path + "/promote",
                           {"version": candidate, "require_eval": True, "max_drop": 0})


def review_branches(client, parent_id, session_ids):
    """Return sibling reports and the exact pending file changes for human review."""
    rows = compare_trials(client, parent_id, session_ids)
    _require(len(rows) >= 2, "compare at least two siblings")
    by_id = {row["session_id"]: row for row in rows}
    for row in rows:
        row["changesets"] = []
    for item in client._request("GET", "approvals")["items"]:
        if (item["session_id"] in by_id and item["kind"] == "changeset"
                and item["status"] == "pending"):
            by_id[item["session_id"]]["changesets"].append(
                dict(id=_id(item["id"]), action=item["planned_action"]))
    return rows


def promote_branch(client, parent_id, reviewed, winner, approval_id, *, confirm=False,
                   discard_others=False):
    """Apply one reviewed sibling changeset. Never merge VM state or retry decisions."""
    winner, approval_id = _id(winner), _id(approval_id)
    fresh = review_branches(client, parent_id, [row["session_id"] for row in reviewed])
    _require(fresh == reviewed, "branch evidence changed, review again")
    matches = [(row, change) for row in fresh for change in row["changesets"]
               if change["id"] == approval_id]
    _require(len(matches) == 1 and matches[0][0]["session_id"] == winner,
             "expected one pending changeset on the winning branch")
    action = matches[0][1]["action"]
    _require(action and action.get("changeset_id") and action.get("exit_code") == 0,
             "missing or unsuccessful changeset")
    result = dict(winner=winner, approval_id=approval_id, state="planned", discarded=[],
                  unconfirmed=[])
    if confirm is not True:
        return result
    receipt = client._request("POST", "approvals/" + approval_id, {"decision": "approved"})
    _require(receipt["id"] == approval_id and receipt["session_id"] == winner
             and receipt["kind"] == "changeset" and receipt["status"] == "approved"
             and receipt.get("planned_action") == action and not receipt.get("apply_error"),
             "application unconfirmed, inspect approval before continuing")
    result["state"] = "approved"
    if discard_others is True:
        for row in fresh:
            sid = row["session_id"]
            if sid != winner and row["status"] == "running":
                try:
                    cancelled = client.cancel(sid)
                    _require(cancelled["id"] == sid and cancelled["status"] == "cancelled",
                             "cancellation unconfirmed")
                    result["discarded"].append(sid)
                except Exception:
                    result["unconfirmed"].append(sid)
    return result
