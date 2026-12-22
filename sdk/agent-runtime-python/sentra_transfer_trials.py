# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Evaluate reviewed instructions on independent tasks before wider reuse."""
import json
import os
from collections import Counter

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


def _evaluate(client, run, tasks, lessons, minimum):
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
    best = max((s["improved"] for s in scores.values() if s["eligible"]), default=0)
    leaders = [k for k, s in scores.items() if s["eligible"] and s["improved"] == best]
    winner = leaders[0] if len(leaders) == 1 else None
    summary = dict(plan, minimum=minimum, scores=scores, leaders=leaders, winner=winner,
                   state="selected" if winner else "tie" if leaders else "abstained")
    return dict(summary, review=_digest([summary, results])), edits


def score(client, run, tasks, lessons, *, minimum=2):
    """Recheck completed siblings. Exclude any regression or incomplete check coverage."""
    return _evaluate(client, run, tasks, lessons, minimum)[0]


def retain(client, run, tasks, lessons, path, *, expect, minimum=2):
    """Save the reviewed winner locally for a future round without changing a deployment."""
    summary, edits = _evaluate(client, run, tasks, lessons, minimum)
    label = summary["winner"]
    _require(label is not None and summary["review"] == expect, "no stable reviewed winner")
    lesson = dict(agent=summary["agent"], version=summary["version"], instruction=edits[label],
                  review=expect, source=lessons[label][1], tasks=summary["tasks"],
                  wins=summary["scores"][label]["improved"])
    with open(path, "xb", opener=lambda p, flags: os.open(p, flags, 0o600)) as dest:
        dest.write(json.dumps(lesson, sort_keys=True).encode())
    return _digest(lesson)
