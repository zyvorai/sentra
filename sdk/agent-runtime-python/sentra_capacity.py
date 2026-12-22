# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Read-only fleet planning from a single inventory of visible starts."""
from collections import deque
from datetime import datetime, timedelta, timezone

from sentra_pool import _count, _path, _require, _view


def _history(rows, pools, limit):
    traces = {agent: [] for agent in pools}
    seen = set()
    for row in rows:
        agent = row["agent"]
        if (agent not in pools or row["agent_version"] != pools[agent]["agent_version"]
                or row.get("forked_from") is not None or row.get("shadow")):
            continue
        key = row["id"]
        _require(isinstance(key, str) and key and key not in seen, "invalid or repeated session")
        seen.add(key)
        policy = row["start_policy"]
        _require(policy in ("cold-only", "require-warm", "prefer-warm"), "unknown policy")
        if policy == "cold-only":
            continue
        at = datetime.fromisoformat(row["created_at"].replace("Z", "+00:00"))
        _require(at.tzinfo is not None, "missing timezone")
        # A simultaneous mandatory admission gets first use of a standby.
        traces[agent].append((at.astimezone(timezone.utc), policy == "require-warm"))
    result = {}
    for agent, trace in traces.items():
        trace.sort(key=lambda item: (item[0], not item[1]))
        # Include the whole boundary burst, even when this exceeds the soft limit.
        if len(trace) > limit:
            cutoff = trace[-limit][0]
            trace = [item for item in trace if item[0] >= cutoff]
        _require(len(trace) <= 10000, "too many simultaneous starts")
        result[agent] = trace
    return result


def _replay(trace, slots, window, coverage):
    busy = deque()
    blocked = cold = 0
    for at, mandatory in trace:
        while busy and at - busy[0] >= window:
            busy.popleft()
        if len(busy) < slots:
            busy.append(at)
        elif mandatory:
            blocked += 1
        else:
            cold += 1
    warm = len(trace) - blocked - cold
    goal = (len(trace) * coverage + 99) // 100
    return dict(slots=slots, warm=warm, blocked=blocked, cold=cold,
                shortfall=max(0, goal - warm))


def _allocate(curves, budget):
    # For each exact spend retain the best additive cost and deterministic
    # target vector. Earlier names win ties by receiving the larger pool.
    states = {0: (0, 0, ())}
    for options in curves:
        following = {}
        for used, (blocked, shortfall, targets) in states.items():
            for entry in options:
                total = used + entry["slots"]
                if total > budget:
                    break
                candidate = (blocked + entry["blocked"], shortfall + entry["shortfall"],
                             targets + (-entry["slots"],))
                if total not in following or candidate < following[total]:
                    following[total] = candidate
        states = following
    blocked, shortfall, spent, selected = min(
        (b, s, used, targets) for used, (b, s, targets) in states.items())
    return spent, [-value for value in selected], blocked == 0 and shortfall == 0


def _scenario(pools, traces, seconds, budget, coverage):
    window = timedelta(seconds=seconds)
    curves, minimums = [], []
    for trace in traces.values():
        curve = [_replay(trace, n, window, coverage) for n in range(65)]
        curves.append(curve)
        minimums.append(next((row["slots"] for row in curve
                              if not row["blocked"] and not row["shortfall"]), None))
    spent, selected, fits = _allocate(curves, budget)
    minimum = None if None in minimums else sum(minimums)
    rows = []
    for agent, curve, slots, needed in zip(pools, curves, selected, minimums):
        current = pools[agent]["desired"]
        rows.append(dict(agent=agent, current=curve[current], proposed=curve[slots],
                         delta=slots-current, minimum_slots=needed))
    return dict(refill_seconds=seconds, meets_goal=fits, used=spent, unused=budget-spent,
                minimum_budget=minimum, extra_needed=None if minimum is None else max(0, minimum-budget),
                agents=rows)


def plan(client, agents, *, budget, refill_seconds=(30,), coverage=95, limit=1000, min_samples=20):
    """Compare independent fixed-refill scenarios without changing a deployment."""
    _require(isinstance(agents, (tuple, list)) and 1 <= len(agents) <= 16, "select 1-16 agents")
    for agent in agents:
        _path(agent)
    _require(len(set(agents)) == len(agents), "duplicate agent")
    _require(_count(budget) and budget <= 1024, "invalid standby budget")
    _require(_count(coverage) and 1 <= coverage <= 100, "invalid coverage")
    _require(_count(limit) and _count(min_samples) and 1 <= min_samples <= limit <= 10000,
             "invalid sample bounds")
    _require(isinstance(refill_seconds, (list, tuple)) and 1 <= len(refill_seconds) <= 4
             and all(_count(n) and 1 <= n <= 86400 for n in refill_seconds)
             and len(set(refill_seconds)) == len(refill_seconds), "invalid refill scenarios")
    pools = {agent: _view(client, agent) for agent in sorted(agents)}
    _require(all(p["desired"] for p in pools.values()), "select enabled warm pools")
    traces = _history(client.list_sessions(), pools, limit)
    for agent, pool in pools.items():
        latest = _view(client, agent)
        _require(all(latest[k] == pool[k] for k in ("agent_version", "desired")),
                 "deployment changed during planning")
    observations = [dict(agent=name, version=pools[name]["agent_version"], samples=len(trace),
                         required=sum(strict for _, strict in trace)) for name, trace in traces.items()]
    result = dict(budget=budget, coverage=coverage, min_samples=min_samples, observations=observations,
                  current_slots=sum(p["desired"] for p in pools.values()), scenarios=[])
    if any(len(trace) < min_samples for trace in traces.values()):
        return dict(result, state="insufficient-data")
    scenarios = [_scenario(pools, traces, n, budget, coverage) for n in refill_seconds]
    return dict(result, scenarios=scenarios,
                state="pass" if all(s["meets_goal"] for s in scenarios) else "shortfall")
