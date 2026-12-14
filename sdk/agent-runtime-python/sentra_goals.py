# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Goal lifecycle, explicit proposal decisions and bounded planning waits."""

import json
import math
import time
from concurrent.futures import CancelledError
from urllib.parse import urlencode
from uuid import UUID


def _id(value):
    return str(UUID(str(value)))


def _text(value, name):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name} must be nonempty")
    return value


def _controls(autorun, max_attempts):
    body = {}
    if autorun is not None:
        if type(autorun) is not bool:
            raise ValueError("autorun must be boolean")
        body["autorun"] = autorun
    if max_attempts is not None:
        if type(max_attempts) is not int or not 1 <= max_attempts <= 10:
            raise ValueError("max_attempts must be 1 to 10")
        body["max_attempts"] = max_attempts
    return body


def _step(step):
    keys = {"title", "input", "detail", "requires_approval", "approval_reason"}
    if not isinstance(step, dict) or step.keys() - keys:
        raise ValueError("invalid plan step fields")
    _text(step.get("title"), "step title")
    if type(step.get("requires_approval", False)) is not bool:
        raise ValueError("requires_approval must be boolean")
    if "approval_reason" in step:
        if len(_text(step["approval_reason"], "approval_reason")) > 240:
            raise ValueError("approval_reason exceeds 240 characters")
    if "input" in step:
        raw = json.dumps(step["input"], ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        if len(raw.encode()) > 16384:
            raise ValueError("step input exceeds 16 KiB")
    return step


def goal_progress(goal):
    """Report progress without returning step inputs, titles or error messages."""
    counts = dict(pending=0, running=0, blocked=0, done=0, skipped=0)
    blockers, retries = [], []
    for step in goal["plan"]:
        counts[step["status"]] += 1
        if step["status"] == "blocked":
            blockers.append(dict(step_id=step["id"], reason=step.get("blocked_on"),
                                 approval_id=step.get("approval_id")))
        if step["status"] == "pending" and step.get("next_attempt_at"):
            retries.append(dict(step_id=step["id"], at=step["next_attempt_at"],
                                remaining=max(0, goal["max_attempts"] - step["attempts"])))
    proposal = goal.get("proposed_plan") or {}
    return dict(id=goal["id"], status=goal["status"], counts=counts, blockers=blockers,
                retries=retries, planning_session_id=goal.get("planning_session_id"),
                proposed_steps=len(proposal.get("steps", [])), tainted=proposal.get("tainted", False))


class GoalClient:
    def __init__(self, client):
        self._client = client

    def list(self, *, agent=None, user_id=None, session_id=None, limit=None):
        query = {}
        for key, value in (("agent", agent), ("user_id", user_id)):
            if value is not None:
                query[key] = _text(value, key)
        if session_id is not None:
            query["session_id"] = _id(session_id)
        if limit is not None:
            if type(limit) is not int or not 1 <= limit <= 500:
                raise ValueError("limit must be 1 to 500")
            query["limit"] = limit
        path = "goals?" + urlencode(query) if query else "goals"
        return self._client._request("GET", path)["items"]

    def get(self, goal_id):
        return self._client._request("GET", f"goals/{_id(goal_id)}")

    def create(self, agent, title, *, description="", plan=None, user_id=None,
               session_id=None, autorun=False, max_attempts=None):
        body = _controls(autorun, max_attempts)
        if plan is None:
            plan = []
        if not isinstance(plan, list) or (autorun and not plan):
            raise ValueError("expected a plan list, nonempty for autorun")
        body.update(agent=_text(agent, "agent"), title=_text(title, "title"),
                    description=description, plan=[_step(s) for s in plan])
        if user_id is not None:
            body["user_id"] = _text(user_id, "user_id")
        if session_id is not None:
            body["session_id"] = _id(session_id)
        return self._client._request("POST", "goals", body)

    def configure(self, goal_id, *, autorun=None, max_attempts=None):
        body = _controls(autorun, max_attempts)
        if not body:
            raise ValueError("provide autorun or max_attempts")
        return self._client._request("PATCH", f"goals/{_id(goal_id)}", body)

    def cancel(self, goal_id):
        return self._client._request("PATCH", f"goals/{_id(goal_id)}", {"status": "cancelled"})

    def plan(self, goal_id, *, planner=None):
        body = {} if planner is None else {"planner": _text(planner, "planner")}
        return self._client._request("POST", f"goals/{_id(goal_id)}/plan", body)

    def wait_plan(self, ticket, *, max_polls=60, interval=2, stop=None):
        gid, sid = _id(ticket["goal_id"]), _id(ticket["session_id"])
        if type(max_polls) is not int or max_polls < 1:
            raise ValueError("invalid poll limit")
        if type(interval) not in (int, float) or not math.isfinite(interval) or not 0 <= interval <= 86400:
            raise ValueError("invalid interval")
        for index in range(max_polls):
            if stop is not None:
                if stop.wait(interval if index else 0):
                    raise CancelledError()
            elif index:
                time.sleep(interval)
            goal = self.get(gid)
            if stop is not None and stop.is_set():
                raise CancelledError()
            if goal["id"] != gid or goal["status"] in ("done", "cancelled") or goal["plan"]:
                raise RuntimeError("goal changed or ended")
            active = goal.get("planning_session_id")
            if not active and (goal.get("proposed_plan") or {}).get("session_id") == sid:
                return goal
            if active != sid:
                raise RuntimeError("planning session replaced or proposal unavailable")
        raise TimeoutError("no proposal within poll limit")

    def accept(self, reviewed, *, autorun=False, confirm_tainted=False):
        if type(autorun) is not bool or type(confirm_tainted) is not bool:
            raise ValueError("decision flags must be boolean")
        proposal = reviewed.get("proposed_plan")
        if proposal and proposal["tainted"] and not confirm_tainted:
            raise ValueError("review untrusted content before confirming a tainted proposal")
        if reviewed["autorun"] and not autorun:
            raise ValueError("disable autorun and review again or explicitly request autorun")
        return self._decide(reviewed, "accept", dict(autorun=autorun, confirm_tainted=confirm_tainted))

    def reject(self, reviewed):
        return self._decide(reviewed, "reject", {})

    def _decide(self, reviewed, action, body):
        if not reviewed.get("proposed_plan") or reviewed.get("planning_session_id"):
            raise ValueError("expected a proposal with no replacement in progress")
        gid = _id(reviewed["id"])
        expected = json.dumps(reviewed, sort_keys=True, allow_nan=False)
        if expected != json.dumps(self.get(gid), sort_keys=True, allow_nan=False):
            raise RuntimeError("goal changed, review again")
        return self._client._request("POST", f"goals/{gid}/plan/{action}", body)
