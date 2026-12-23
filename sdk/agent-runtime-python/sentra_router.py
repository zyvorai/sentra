# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Route a reviewed task among operator-approved, model-specific deployments."""
import re
from collections import defaultdict
from fractions import Fraction

from sentra_batch import _match, _prepare
from sentra_experiments import _id, _name, _require
from sentra_harness import _digest
from sentra_transfer_trials import _number, _stamp

_LEVELS = ("simple", "standard", "complex")


def _level(value):
    _require(value in _LEVELS, "invalid complexity")
    return _LEVELS.index(value)


def _pin(value):
    _require(isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value), "invalid deployment pin")
    return value


def _history(history):
    _require(isinstance(history, list) and len(history) <= 4096, "invalid history")
    by_route = defaultdict(list)
    seen = set()
    for item in history:
        _require(isinstance(item, dict) and set(item) == {
            "agent", "pin", "complexity", "session_id", "success", "cost_usd", "latency_ms"
        }, "invalid observation")
        sid = _id(item["session_id"])
        _require(sid not in seen and type(item["success"]) is bool, "duplicate or invalid outcome")
        seen.add(sid)
        _require(all(item[k] is None or _number(item[k]) for k in ("cost_usd", "latency_ms")),
                 "invalid observation metrics")
        key = (_name(item["agent"]), _pin(item["pin"]), _level(item["complexity"]))
        by_route[key].append(item)
    return by_route


def _estimate(rows, metric, baseline):
    # Nearest-rank p90. Missing telemetry cannot reduce the configured estimate.
    values = sorted(row[metric] for row in rows if row[metric] is not None)
    return max(baseline, values[(9*len(values)-1)//10]) if values else baseline


def route(client, request, profiles, history, *, complexity, max_cost_usd, max_latency_ms,
          min_success_pct=0, expect=None):
    """Preview by default. Recompute and submit exactly one verified request on approval."""
    level = _level(complexity)
    _require(isinstance(request, dict) and not {"agent", "expected_digest_sha256"} & request.keys(),
             "routing owns the deployment")
    _require(isinstance(profiles, dict) and 1 <= len(profiles) <= 32, "invalid profiles")
    _require(all(_number(v) and v > 0 for v in (max_cost_usd, max_latency_ms))
             and _number(min_success_pct) and min_success_pct <= 100, "invalid route limits")
    samples = _history(history)
    candidates, ranking, requests = {}, [], {}
    for agent, profile in profiles.items():
        _name(agent)
        _require(isinstance(profile, dict) and set(profile) == {
            "pin", "capacity", "cost_usd", "latency_ms", "success_pct"
        } and all(_number(profile[k]) for k in ("cost_usd", "latency_ms", "success_pct"))
                 and profile["success_pct"] <= 100, "invalid model profile")
        pin = _pin(profile["pin"])
        row, = _prepare([dict(request, agent=agent, expected_digest_sha256=pin)], True)
        requests[agent] = row
        recent = samples[agent, pin, level][-50:]
        cost = _estimate(recent, "cost_usd", profile["cost_usd"])
        latency = _estimate(recent, "latency_ms", profile["latency_ms"])
        wins = sum(r["success"] for r in recent)
        quality = (2*Fraction(str(profile["success_pct"])) + 100*wins)/(2+len(recent))
        reasons = []
        if _level(profile["capacity"]) < level:
            reasons.append("complexity")
        if cost > max_cost_usd:
            reasons.append("cost")
        if latency > max_latency_ms:
            reasons.append("latency")
        if quality < Fraction(str(min_success_pct)):
            reasons.append("success")
        # Increase the weight of reliability for more demanding tasks.
        weight = (40, 65, 85)[level]
        expense = (Fraction(str(cost))/Fraction(str(max_cost_usd))
                   + Fraction(str(latency))/Fraction(str(max_latency_ms)))/2
        score = weight*quality/100 + (100-weight)*(1-expense)
        candidates[agent] = dict(samples=len(recent), successes=wins, success_pct=round(float(quality), 3),
                                 cost_usd=cost, latency_ms=latency, excluded=reasons,
                                 score=None if reasons else round(float(score), 4))
        if not reasons:
            ranking.append((-score, cost, latency, agent))
    selected = min(ranking)[-1] if ranking else None
    review = _digest([requests, profiles, history, complexity, max_cost_usd, max_latency_ms,
                      min_success_pct, selected, candidates])
    plan = dict(state="selected" if selected else "abstained", agent=selected, candidates=candidates,
                complexity=complexity, review=review)
    if expect is None:
        return plan
    _require(selected and expect == review, "stale or empty route")
    row = requests[selected]
    # Request keys are agent-scoped on the runtime. Avoid rerouting a visible prior attempt.
    inventory = client.list_sessions()
    _require(isinstance(inventory, list) and all(isinstance(s, dict) and s.get("id") and s.get("agent")
                                                for s in inventory), "invalid session inventory")
    existing = [s for s in inventory if s.get("request_id") == row["request_id"]]
    _require(not existing or (len(existing) == 1 and _match(row, existing[0])), "request conflict")
    session = existing[0] if existing else client.create_session(**row)
    _require(_match(row, session), "unconfirmed session, inspect before retrying")
    return dict(state="existing" if existing else "accepted", agent=selected, pin=row["expected_digest_sha256"],
                session_id=_id(session["id"]), complexity=complexity, review=review,
                request_id=row["request_id"])


def observe(client, receipt):
    """Summarize a terminal routed session without retaining its input or result text."""
    return _evidence(client, receipt)[0]


def _evidence(client, receipt):
    sid = _id(receipt["session_id"])
    session = client.get_session(sid)
    status = session["status"]
    _require(receipt["state"] in ("accepted", "existing") and session["id"] == sid
             and session["agent"] == _name(receipt["agent"])
             and session["agent_version"] == _pin(receipt["pin"])[:12]
             and session["request_id"] == receipt["request_id"] and not session.get("shadow")
             and status in ("completed", "failed", "expired", "cancelled"), "session mismatch or pending")
    _level(receipt["complexity"])
    start, end = _stamp({"timestamp": session["created_at"]}), _stamp({"timestamp": session["updated_at"]})
    _require(end >= start, "invalid session timing")
    delta = end - start
    latency = (delta.days*86400 + delta.seconds)*1000 + (delta.microseconds+999)//1000
    success, cost, checks = False, None, []
    if status == "completed":
        report = client.report(sid)
        _require(report["agent"] == session["agent"] and report["session_id"] == sid
                 and report["status"] == status, "wrong host report")
        checks = report["checked"]
        _require(isinstance(checks, list), "invalid checks")
        success = bool(checks) and all(c["result"] == "passed" for c in checks)
        cursor = results = 0
        for event in client.events(sid):
            cursor += 1
            _require(cursor <= 10000 and event["session_id"] == sid and event["seq"] == cursor,
                     "invalid event history")
            if event["kind"] == "session.result":
                results += 1
                data = event["data"]
                if isinstance(data, dict) and _number(data.get("cost")):
                    cost = data["cost"]
        _require(cursor == session["last_event_seq"] and results == 1, "incomplete or ambiguous results")
    return dict(agent=session["agent"], pin=receipt["pin"], session_id=sid,
                complexity=receipt["complexity"], success=success, cost_usd=cost, latency_ms=latency), session, checks


def escalate(client, receipt, request, profiles, history, *, budget_usd, latency_ms,
             replay_safe, min_success_pct=0, expect=None):
    """Review a one-step fallback policy, then evaluate it against the original run."""
    _require(replay_safe is True, "only replay-safe tasks can escalate")
    _require(isinstance(request, dict) and not {"agent", "expected_digest_sha256"} & request.keys()
             and request.get("request_id") == receipt["request_id"]
             and not receipt["request_id"].startswith("escalate-"), "invalid escalation source")
    _require(receipt["state"] in ("accepted", "existing") and isinstance(profiles, dict)
             and receipt["agent"] in profiles and profiles[receipt["agent"]]["pin"] == receipt["pin"],
             "source deployment changed")
    source = receipt["agent"]
    sid = _id(receipt["session_id"])
    # Validate the entire allowlist, even deployments excluded for insufficient capacity.
    route(client, request, profiles, history, complexity=receipt["complexity"],
          max_cost_usd=budget_usd, max_latency_ms=latency_ms, min_success_pct=min_success_pct)
    floor = _level(profiles[source]["capacity"])
    _require(floor >= _level(receipt["complexity"]), "invalid source capacity")
    stronger = {name: p for name, p in profiles.items()
                if _level(p["capacity"]) > floor and p["pin"] != receipt["pin"]}
    key = "escalate-" + _digest([sid, source, receipt["request_id"]])
    retry = dict(request, request_id=key)
    review = _digest(["escalate-v1", receipt, request, profiles, history,
                      budget_usd, latency_ms, min_success_pct])
    if expect is None:
        return dict(state="planned" if stronger else "no-upgrade", review=review,
                    source=source, eligible=sorted(stronger), request_id=key,
                    budget_usd=budget_usd, latency_ms=latency_ms, min_success_pct=min_success_pct)
    _require(expect == review, "escalation policy changed")
    if not stronger:
        return dict(state="no-upgrade")
    sample, session, checks = _evidence(client, receipt)
    original = dict(request, agent=source, expected_digest_sha256=receipt["pin"])
    _require(_match(original, session) and request.get("user_id") == session.get("user_id"),
             "original request mismatch")
    if session["status"] != "completed":
        return dict(state="runtime-failure")
    if sample["success"]:
        return dict(state="passed")
    if not checks or not all(c.get("result") in ("passed", "failed") for c in checks):
        return dict(state="unverified")
    if sample["cost_usd"] is None:
        return dict(state="unknown-cost")
    money = Fraction(str(budget_usd)) - Fraction(str(sample["cost_usd"]))
    time_left = Fraction(str(latency_ms)) - sample["latency_ms"]
    if money <= 0 or time_left <= 0:
        return dict(state="exhausted")
    limits = dict(complexity=receipt["complexity"], max_cost_usd=float(money),
                  max_latency_ms=float(time_left), min_success_pct=min_success_pct)
    plan = route(client, retry, stronger, history, **limits)
    if not plan["agent"]:
        return plan
    estimate = plan["candidates"][plan["agent"]]
    # Rounded float limits must never admit an estimate over the exact remainder.
    if Fraction(str(estimate["cost_usd"])) > money or Fraction(str(estimate["latency_ms"])) > time_left:
        return dict(state="exhausted")
    result = route(client, retry, stronger, history, expect=plan["review"], **limits)
    return dict(result, escalated_from=sid, policy=review, original_cost_usd=sample["cost_usd"],
                original_latency_ms=sample["latency_ms"])
