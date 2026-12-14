# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Evaluation polling and local release checks. No deployment operations."""

import math
import time
from concurrent.futures import CancelledError


def _number(value, name, upper=math.inf):
    if type(value) not in (int, float) or not math.isfinite(value) or not 0 <= value <= upper:
        raise ValueError(f"invalid {name}")
    return value


def _identity(run):
    keys = ("id", "eval_id", "agent", "agent_version")
    if not isinstance(run, dict) or any(not isinstance(run.get(k), str) or not run[k] for k in keys):
        raise ValueError("incomplete evaluation identity")
    if type(run.get("total")) is not int or run["total"] <= 0:
        raise ValueError("invalid evaluation case count")
    return tuple(run[k] for k in keys) + (run["total"],)


def wait_eval(client, run, *, max_polls, interval, stop):
    """Bounded polling by immutable identity. Never starts or cancels a run."""
    identity = _identity(run)
    if type(max_polls) is not int or max_polls < 1:
        raise ValueError("max_polls must be a positive integer")
    _number(interval, "poll interval")
    if run.get("status") == "done":
        return run
    if run.get("status") != "running":
        raise ValueError("unknown evaluation status")
    for poll in range(max_polls):
        if poll:
            if stop is None:
                time.sleep(interval)
            else:
                stop.wait(interval)
        if stop is not None and stop.is_set():
            raise CancelledError("evaluation wait stopped")
        runs = client.list_eval_runs(eval_id=identity[1])
        if stop is not None and stop.is_set():
            raise CancelledError("evaluation wait stopped")
        found = [item for item in runs if item.get("id") == identity[0]]
        if len(found) != 1 or _identity(found[0]) != identity:
            raise ValueError("evaluation run missing, ambiguous or changed")
        if found[0].get("status") == "done":
            return found[0]
        if found[0].get("status") != "running":
            raise ValueError("unknown evaluation status")
    raise TimeoutError("evaluation poll limit reached")


def _snapshot(run):
    _identity(run)
    results = run.get("results")
    if run.get("status") != "done" or not isinstance(results, list) or len(results) != run["total"]:
        raise ValueError("expected a finished evaluation with all case results")
    cases = {}
    costs = []
    errors = 0
    for row in results:
        if not isinstance(row, dict) or not isinstance(row.get("name"), str) or not row["name"].strip():
            raise ValueError("missing case name")
        name = row["name"]
        if name in cases or type(row.get("passed")) is not bool:
            raise ValueError("duplicate case name or missing verdict")
        failed = row.get("error") is not None
        errors += int(failed)
        cases[name] = row["passed"] and not failed
        if row.get("cost") is not None:
            costs.append(_number(row["cost"], "reported cost"))
    passed = sum(cases.values())
    cost = sum(costs)
    _number(cost, "total cost")
    return cases, {
        "total": len(cases), "passed": passed, "errors": errors,
        "pass_rate": passed / len(cases), "reported_cost": cost,
        "cost_samples": len(costs),
    }


def evaluate_run(run, *, baseline=None, min_pass_rate=1.0, max_cost=None, max_regressions=0):
    """Check a finished run against local thresholds. Never sends data to the host."""
    _number(min_pass_rate, "minimum pass rate", 1)
    if max_cost is not None:
        _number(max_cost, "cost limit")
    if type(max_regressions) is not int or max_regressions < 0:
        raise ValueError("invalid regression limit")
    current, summary = _snapshot(run)
    reasons = []
    if summary["errors"]:
        reasons.append("case_errors")
    if summary["pass_rate"] < min_pass_rate:
        reasons.append("pass_rate")
    if max_cost is not None:
        if summary["cost_samples"] != summary["total"]:
            reasons.append("incomplete_cost")
        elif summary["reported_cost"] > max_cost:
            reasons.append("cost")
    previous = None
    regressions, recovered, added, removed = [], [], [], []
    if baseline is not None:
        before, previous = _snapshot(baseline)
        if (baseline["eval_id"] != run["eval_id"] or baseline["agent"] != run["agent"]
                or baseline["id"] == run["id"]):
            raise ValueError("expected a distinct baseline from the same agent and evaluation")
        for name, passed in current.items():
            if name not in before:
                added.append(name)
            elif before[name] and not passed:
                regressions.append(name)
            elif not before[name] and passed:
                recovered.append(name)
        removed = [name for name in before if name not in current]
        if added or removed:
            reasons.append("case_set_changed")
        if len(regressions) > max_regressions:
            reasons.append("regressions")
    return {
        "ok": not reasons, "reasons": reasons, "current": summary, "baseline": previous,
        "regressions": regressions, "recovered": recovered, "added": added, "removed": removed,
    }
