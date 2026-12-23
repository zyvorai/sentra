# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Evaluate reviewed instructions on independent tasks before wider reuse."""
import json
import os
from collections import Counter
from datetime import datetime
from fractions import Fraction

from sentra_experiments import _id, _identity, _name, _require, _version
from sentra_harness import COMPONENTS, _digest, _instruction, _variants, assess, probe, recall


def _prepare(client, tasks, lessons, budget, *, running):
    _require(isinstance(tasks, dict) and 2 <= len(tasks) <= 16, "select 2-16 tasks")
    _require(isinstance(lessons, dict) and 1 <= len(lessons) <= 4
             and all(k in COMPONENTS[:-1] for k in lessons), "select 1-4 lesson labels")
    forks = len(tasks) * (1 + len(lessons))
    _require(type(budget) is int and forks <= budget <= 80, "invalid or insufficient fork budget")
    cases = {_id(sid): _instruction(task) for sid, task in tasks.items()}
    _require(len(cases) == len(tasks) == len(set(cases.values())), "duplicate parent or task")
    parents = [client.get_session(sid) for sid in sorted(cases)]
    identity = _identity(parents[0])
    agent, version, _ = identity
    _name(agent)
    _version(version)
    for sid, parent in zip(sorted(cases), parents):
        _require(parent["id"] == sid and _identity(parent) == identity
                 and (not running or parent["status"] == "running"), "parent scope mismatch")
    sandboxes = [_id(p["sandbox_id"]) for p in parents]
    _require(len(set(sandboxes)) == len(cases), "parents share a sandbox")
    edits = {k: recall(path, pin, agent=agent, version=version)
             for k, (path, pin) in lessons.items()}
    _require(len(set(edits.values())) == len(edits), "duplicate guidance")
    for task in cases.values():
        _variants(task, edits)
    binding = dict(identity=identity, sandboxes=sandboxes, tasks=cases, budget=budget,
                   pins={key: value[1] for key, value in lessons.items()})
    plan = dict(agent=agent, version=version, forks=forks, budget=budget, tasks=len(cases),
                components=sorted(edits), plan_sha256=_digest(binding))
    return plan, identity, cases, edits


def benchmark(client, tasks, lessons, *, budget, expect=None):
    """Preview first. Supply the reviewed plan digest to submit each group once."""
    plan, identity, cases, edits = _prepare(client, tasks, lessons, budget, running=True)
    if expect is None:
        return dict(plan, state="planned")
    _require(plan["plan_sha256"] == expect, "plan changed")
    rounds = []
    for sid in sorted(cases):
        try:
            receipt = probe(client, sid, cases[sid], edits, confirm=True, expected_identity=identity)
        except Exception:
            # An interrupted request can leave a child running. Never retry automatically.
            return dict(plan, state="interrupted", rounds=rounds, uncertain_parent=sid)
        rounds.append(receipt)
        if any(row["state"] != "submitted" for row in receipt["trials"]):
            return dict(plan, state="incomplete", rounds=rounds)
    return dict(plan, state="submitted", rounds=rounds)


def _number(value):
    return type(value) in (int, float) and 0 <= value <= 1e15


def _limits(limits):
    if limits is None:
        return {}
    allowed = {"max_cost_usd", "max_latency_ms", "cost_factor", "latency_factor"}
    _require(isinstance(limits, dict) and limits and set(limits) <= allowed
             and all(_number(v) for v in limits.values()), "invalid resource limits")
    return dict(limits)


def _stamp(event):
    at = datetime.fromisoformat(event["timestamp"].replace("Z", "+00:00"))
    _require(at.tzinfo is not None, "missing event timezone")
    return at


def _measure(client, sid, instruction=None, *, request_digest=None):
    """Accept a single matching steering request and a single subsequent result."""
    start = end = cost = None
    latest = client.get_session(sid)
    _require(latest["id"] == sid and latest["status"] == "completed", "unexpected session")
    cursor = 0
    for event in client.events(sid):
        _require(event["session_id"] == sid and event["seq"] == cursor + 1
                 and cursor < 10000, "invalid or oversized trial history")
        cursor += 1
        if event["kind"] == "session.steer.requested":
            expected = request_digest if request_digest is not None else _digest({"instruction": instruction})
            _require(start is None and end is None and _digest(event["data"]) == expected,
                     "unexpected steering request")
            start = _stamp(event)
        elif event["kind"] == "session.result":
            _require(end is None, "ambiguous trial results")
            end = _stamp(event)
            data = event["data"]
            if isinstance(data, dict) and _number(data.get("cost")):
                cost = data["cost"]
    _require(cursor == latest["last_event_seq"], "incomplete trial history")
    latency = None
    if start is not None and end is not None and end >= start:
        elapsed = end - start
        latency = (elapsed.days * 86400 + elapsed.seconds) * 1000 + (elapsed.microseconds + 999)//1000
    return dict(cost_usd=cost if start is not None else None, latency_ms=latency)


def _resources(samples, label, limits):
    violations = Counter()
    peaks = {}
    for metric, factor in (("cost_usd", "cost_factor"), ("latency_ms", "latency_factor")):
        cap = "max_" + metric
        if cap not in limits and factor not in limits:
            continue
        values = []
        for sample in samples:
            current = sample[label][metric]
            control = sample["control"][metric]
            if current is None or (factor in limits and control is None):
                violations["missing_" + metric] += 1
                continue
            values.append(current)
            if cap in limits and current > limits[cap]:
                violations[cap] += 1
            if factor in limits and Fraction(str(current)) > Fraction(str(control)) * Fraction(str(limits[factor])):
                violations[factor] += 1
        peaks[metric] = max(values, default=None)
    return dict(peak=peaks, violations=dict(violations), passed=not violations)


def _evaluate(client, run, tasks, lessons, minimum, limits):
    limits = _limits(limits)
    samples = []
    _require(run["state"] == "submitted", "incomplete benchmark")
    plan, _, cases, edits = _prepare(client, tasks, lessons, run["budget"], running=False)
    _require(type(minimum) is int and 2 <= minimum <= len(cases), "invalid minimum wins")
    _require(all(run[k] == v for k, v in plan.items())
             and [r["parent"] for r in run["rounds"]] == sorted(cases), "benchmark changed")
    seen = set(cases)
    results = []
    for receipt in run["rounds"]:
        for row in receipt["trials"]:
            sid = _id(row["session_id"])
            _require(sid not in seen, "reused trial session")
            seen.add(sid)
        result = assess(client, receipt, cases[receipt["parent"]], edits)
        _require((result["agent"], result["version"]) == (plan["agent"], plan["version"]),
                 "deployment changed")
        results.append(result)
        if limits:
            variants = _variants(cases[receipt["parent"]], edits)
            samples.append({r["component"]: _measure(client, r["session_id"], variants[r["component"]])
                            for r in receipt["trials"]})
    scores = {}
    for label in plan["components"]:
        counts = Counter(r["contrasts"][label]["state"] for r in results)
        complete = sum(r["contrasts"][label]["passed"] == r["contrasts"][label]["checks"]
                       for r in results)
        eligible = (not counts["regression"] and not counts["incomparable"]
                    and counts["improved"] >= minimum and complete == len(results))
        scores[label] = dict(improved=counts["improved"], unchanged=counts["unchanged"],
                             regressions=counts["regression"], incomparable=counts["incomparable"],
                             all_checks_passed=complete, eligible=eligible)
        if limits:
            resources = _resources(samples, label, limits)
            scores[label]["resources"] = resources
            scores[label]["eligible"] = eligible and resources["passed"]
    best = max((s["improved"] for s in scores.values() if s["eligible"]), default=0)
    leaders = [k for k, s in scores.items() if s["eligible"] and s["improved"] == best]
    winner = leaders[0] if len(leaders) == 1 else None
    summary = dict(plan, minimum=minimum, scores=scores, leaders=leaders, winner=winner,
                   state="selected" if winner else "tie" if leaders else "abstained")
    if limits:
        summary.update(limits=limits, measurements_sha256=_digest(samples))
    return dict(summary, review=_digest([summary, results])), edits


def score(client, run, tasks, lessons, *, minimum=2, limits=None):
    """Recheck completed siblings. Exclude any regression or incomplete check coverage."""
    return _evaluate(client, run, tasks, lessons, minimum, limits)[0]


def retain(client, run, tasks, lessons, path, *, expect, minimum=2, limits=None):
    """Save the reviewed winner locally for a future round without changing a deployment."""
    summary, edits = _evaluate(client, run, tasks, lessons, minimum, limits)
    label = summary["winner"]
    _require(label is not None and summary["review"] == expect, "no stable reviewed winner")
    lesson = dict(agent=summary["agent"], version=summary["version"], instruction=edits[label],
                  review=expect, source=lessons[label][1], tasks=summary["tasks"],
                  wins=summary["scores"][label]["improved"])
    with open(path, "xb", opener=lambda p, flags: os.open(p, flags, 0o600)) as dest:
        dest.write(json.dumps(lesson, sort_keys=True).encode())
    return _digest(lesson)
