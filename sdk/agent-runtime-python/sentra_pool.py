# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Warm-pool readiness, startup measurements and paced verified admission."""
import argparse
import json
import os
import re
import sys
import time
from collections import Counter
from datetime import datetime, timedelta, timezone

from sentra_batch import _prepare


def _require(ok, message):
    if not ok:
        raise ValueError(message)


def _path(agent):
    _require(isinstance(agent, str) and re.fullmatch("[A-Za-z0-9._-]{1,80}", agent)
             and agent not in (".", ".."), "invalid agent name")
    return f"agents/{agent}/warm-pool"


def _count(n):
    return type(n) is int and n >= 0


def _view(client, agent):
    raw = client._request("GET", _path(agent))
    version = raw["agent_version"]
    _require(raw["agent"] == agent and isinstance(version, str) and re.fullmatch("[0-9a-f]{12}", version),
             "unexpected deployment")
    _require(_count(raw["desired"]) and raw["desired"] <= 64, "invalid pool target")
    states = ("ready", "claiming", "reconciling")
    counts, ids = Counter(), set()
    for vm in raw["sandboxes"]:
        key = vm["sandbox_id"]
        _require(vm["agent"] == agent and vm["agent_version"] == version and vm["state"] in states
                 and isinstance(key, str) and key and key not in ids, "invalid standby record")
        ids.add(key)
        counts[vm["state"]] += 1
    _require(all(_count(raw[k]) and counts[k] == raw[k] for k in states), "inconsistent pool counts")
    return {key: raw[key] for key in ("agent", "agent_version", "desired", *states)}


def _stats(values):
    values.sort()
    def percentile(p):
        return values[(len(values)*p + 99)//100 - 1] if values else None
    return dict(samples=len(values), p50_ms=percentile(50), p95_ms=percentile(95),
                p99_ms=percentile(99))


def _demand(arrivals, seconds, desired):
    # Chronological sliding window (t - seconds, t]. A standby consumed
    # exactly one refill interval earlier is assumed to be available again.
    window = timedelta(seconds=seconds)
    first = peak = 0
    for last, at in enumerate(arrivals):
        while at - arrivals[first] >= window:
            first += 1
        peak = max(peak, last - first + 1)
    return dict(refill_seconds=seconds, arrivals=len(arrivals), peak=peak,
                above_target=max(0, peak-desired), above_runtime_limit=max(0, peak-64))


def report(client, agent, *, limit=100, burst=1, budget_ms=None, min_samples=20, refill_seconds=30):
    """Report the most recent visible starts on the current deployment."""
    _require(type(limit) is int and 1 <= limit <= 10000 and type(burst) is int and 1 <= burst <= 64,
             "invalid history limit or burst")
    _require(budget_ms is None or _count(budget_ms), "invalid startup budget")
    _require(type(min_samples) is int and 1 <= min_samples <= 10000, "invalid minimum sample count")
    _require(type(refill_seconds) is int and 1 <= refill_seconds <= 86400, "invalid refill window")
    view = _view(client, agent)
    eligible, seen = [], set()
    for row in client.list_sessions():
        if (row["agent"] != agent or row["agent_version"] != view["agent_version"]
                or row.get("forked_from") is not None or row.get("shadow")):
            continue
        _require(row["id"] not in seen, "duplicate session")
        seen.add(row["id"])
        at = datetime.fromisoformat(row["created_at"].replace("Z", "+00:00"))
        _require(at.tzinfo is not None, "missing timezone")
        eligible.append((at.astimezone(timezone.utc), row["id"], row))
    samples = {"warm": [], "cold": []}
    missed = preferred = missing = 0
    arrivals = []
    for at, _, row in sorted(eligible)[-limit:]:
        mode, policy, duration = row["start_mode"], row["start_policy"], row["startup_ms"]
        _require(mode in samples and policy in ("prefer-warm", "require-warm", "cold-only")
                 and (duration is None or _count(duration)), "invalid startup observation")
        if policy != "cold-only":
            arrivals.append(at)
        if duration is None:
            missing += 1
            continue
        samples[mode].append(duration)
        if policy == "prefer-warm":
            preferred += 1
            missed += mode == "cold"
    latest = _view(client, agent)
    _require(latest["agent_version"] == view["agent_version"], "deployment changed during report")
    warm = _stats(samples["warm"])
    gate = "not-requested"
    if budget_ms is not None:
        gate = ("insufficient-data" if warm["samples"] < min_samples else
                "pass" if warm["p95_ms"] <= budget_ms else "fail")
    return dict(pool=latest, demand=_demand(arrivals, refill_seconds, latest["desired"]),
                warm=warm, cold=_stats(samples["cold"]), unmeasured=missing,
                prefer_warm_measured=preferred, cold_fallbacks=missed, warm_p95_gate=gate,
                budget_ms=budget_ms, min_samples=min_samples, burst=burst,
                ready_shortfall=max(0, burst-latest["ready"]),
                target_shortfall=max(0, burst-latest["desired"]))


def _limits(polls, interval):
    _require(type(polls) is int and 1 <= polls <= 600 and type(interval) in (int, float)
             and .1 <= interval <= 60, "invalid polling limits")


def _pause(stop, interval):
    if stop is not None:
        return stop.wait(interval)
    time.sleep(interval)
    return False


def wait_ready(client, agent, *, minimum=1, polls=30, interval=1, reconcile=False, stop=None):
    """Optionally reconcile once. Read back capacity and stop at deployment drift."""
    _limits(polls, interval)
    _require(type(minimum) is int and 1 <= minimum <= 64 and type(reconcile) is bool,
             "invalid readiness options")
    result = dict(state="timeout", polls=0, pool=None, reconciliation=None)
    if stop is not None and stop.is_set():
        return dict(result, state="stopped")
    view = _view(client, agent)
    version = view["agent_version"]
    if (reconcile and view["ready"] < minimum <= view["desired"]
            and (stop is None or not stop.is_set())):
        response = client._request("POST", _path(agent), {})
        result["reconciliation"] = {k: response[k] for k in ("created", "removed", "repaired", "ready")}
        view = _view(client, agent)
    for i in range(polls):
        if i:
            if _pause(stop, interval):
                return dict(result, state="stopped")
            view = _view(client, agent)
        result.update(pool=view, polls=i+1)
        if view["agent_version"] != version:
            return dict(result, state="changed")
        if view["desired"] < minimum:
            return dict(result, state="undersized")
        if view["ready"] >= minimum:
            return dict(result, state="ready")
    return result


def admit(client, requests, *, concurrency=4, reserve=0, polls=30, interval=1, confirm=False, stop=None):
    """Submit one pinned agent's workload in waves. Do not replay uncertain writes."""
    _limits(polls, interval)
    _require(type(concurrency) is int and 1 <= concurrency <= 32 and
             type(reserve) is int and 0 <= reserve < 64, "invalid wave size or reserve")
    rows = _prepare(requests, True)
    _require(1 <= len(rows) <= 256 and len({r["agent"] for r in rows}) == 1,
             "provide 1-256 requests for a single deployment")
    for row in rows:
        _require(row.setdefault("start_policy", "require-warm") == "require-warm",
                 "only require-warm policy is allowed")
    agent = rows[0]["agent"]
    _path(agent)
    version = rows[0]["expected_digest_sha256"][:12]
    plan = client.plan_batch(rows, require_verified=True)
    result = dict(state="planned", outcomes=plan, polls=0, waves=0)
    if any(item["state"] == "conflict" for item in plan):
        return dict(result, state="conflict")
    pending = [item["index"] for item in plan if item["state"] == "missing"]
    if not pending:
        return dict(result, state="complete")
    for i in range(polls):
        if stop is not None and stop.is_set():
            return dict(result, state="stopped")
        try:
            view = _view(client, agent)
        except Exception:
            if not result["waves"]:
                raise
            return dict(result, state="pool-unavailable")
        result.update(pool=view, polls=i+1)
        if view["agent_version"] != version:
            return dict(result, state="changed")
        if view["desired"] <= reserve:
            return dict(result, state="undersized")
        count = min(len(pending), concurrency, max(0, view["ready"] - reserve))
        if confirm is not True:
            return dict(result, next_wave=count)
        if count:
            indexes = pending[:count]
            result["waves"] += 1
            try:
                wave = client.submit_batch([rows[k] for k in indexes], concurrency=count,
                                           stop=stop, require_verified=True)
            except Exception:
                for k in indexes:
                    plan[k]["state"] = "unknown"
                return dict(result, state="unconfirmed")
            for k, outcome in zip(indexes, wave):
                plan[k] = dict(outcome, index=k)
            if any(plan[k]["state"] not in ("accepted", "existing") for k in indexes):
                return dict(result, state="halted")
            pending = pending[count:]
            if not pending:
                return dict(result, state="complete")
        if i+1 < polls and _pause(stop, interval):
            return dict(result, state="stopped")
    return dict(result, state="timeout")


def main(argv=None):
    from sentra_agent import Client
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    check = commands.add_parser("report")
    check.add_argument("agent")
    check.add_argument("--refill-seconds", type=int, default=30)
    check.add_argument("--burst", type=int, default=1)
    check.add_argument("--limit", type=int, default=100)
    check.add_argument("--budget-ms", type=int)
    check.add_argument("--min-samples", type=int, default=20)
    fleet = commands.add_parser("plan", help="simulate a shared standby budget across agents")
    fleet.add_argument("agents", nargs="+")
    fleet.add_argument("--budget", type=int, required=True)
    fleet.add_argument("--coverage", type=int, default=95)
    fleet.add_argument("--refill-seconds", type=int, nargs="+", default=[30])
    fleet.add_argument("--limit", type=int, default=1000)
    fleet.add_argument("--min-samples", type=int, default=20)
    wait = commands.add_parser("wait")
    wait.add_argument("agent")
    wait.add_argument("--minimum", type=int, default=1)
    wait.add_argument("--reconcile", action="store_true")
    batch = commands.add_parser("batch")
    batch.add_argument("file")
    batch.add_argument("--concurrency", type=int, default=4)
    batch.add_argument("--reserve", type=int, default=0)
    batch.add_argument("--confirm", action="store_true")
    for cmd in (wait, batch):
        cmd.add_argument("--polls", type=int, default=30)
        cmd.add_argument("--interval", type=float, default=1)
    args = vars(parser.parse_args(argv))
    command = args.pop("command")
    try:
        client = Client(os.getenv("SENTRA_AGENT_URL", "http://127.0.0.1:9096"),
                        token=os.getenv("SENTRA_AGENT_TOKEN"))
        if command == "report":
            result = report(client, **args)
            ok = not result["ready_shortfall"] and result["warm_p95_gate"] in ("pass", "not-requested")
        elif command == "plan":
            result = client.plan_warm_pools(**args)
            ok = result["state"] == "pass"
        elif command == "wait":
            result = wait_ready(client, **args)
            ok = result["state"] == "ready"
        else:
            with open(args.pop("file"), "rb") as f:
                data = f.read(1048577)
            _require(len(data) <= 1048576, "request file too large")
            result = admit(client, json.loads(data), **args)
            ok = result["state"] in ("planned", "complete")
        print(json.dumps(result, indent=2))
        return 0 if ok else 1
    except Exception as error:
        print("Pool command failed (" + type(error).__name__ + "). Check configuration and runtime access.",
              file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
