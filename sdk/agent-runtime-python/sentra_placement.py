# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Place verified Merion batches from trusted Gryvia Pool inventory."""
import argparse
import hashlib
import json
import os
import re
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path
from urllib.parse import urlsplit

from sentra_agent import Client
from sentra_live import Inventory, InventoryError
from sentra_gpu import _check, _exclusive, _fair, _prepare_gpu, _save, queue

_POOL = {"cluster", "node", "resource", "available", "memory_mib", "isolation",
         "rate", "watts", "observed", "ready"}
_RESOURCES = ("nvidia.com/gpu", "amd.com/gpu", "gpu.intel.com/i915")


def _number(n, low=0, high=2**53-1):
    return type(n) is int and low <= n <= high


def _name(name):
    return isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,126}", name)


def _digest(value):
    raw = json.dumps(value, separators=(",", ":"), sort_keys=True, allow_nan=False)
    return hashlib.sha256(raw.encode()).hexdigest()


def _inventory(pools):
    _check(isinstance(pools, list) and len(pools) <= 1024, "invalid inventory")
    result = {}
    for item in pools:
        _check(isinstance(item, dict) and _POOL - {"ready"} <= item.keys() <= _POOL,
               "invalid Gryvia Pool fields")
        p = dict({"ready": True}, **item)
        _check(_name(p["cluster"]) and _name(p["node"]) and type(p["ready"]) is bool
               and isinstance(p["isolation"], str) and isinstance(p["resource"], str)
               and all(_number(p[k]) for k in ("available", "memory_mib", "observed", "rate", "watts")),
               "invalid pool values")
        key = (p["cluster"], p["node"])
        # Merion asks FluxVM for a count, not a specific plugin device.
        _check(key not in result, "require one homogeneous device pool per host")
        result[key] = p
    return result


def _inputs(batch, routes):
    _check(isinstance(batch, list) and 1 <= len(batch) <= 256, "invalid batch")
    for job in batch:
        _check(isinstance(job, dict) and set(job) ==
               {"request", "count", "memory_mib", "max_rate", "resource", "clusters"}
               and _number(job["count"], 1, 8) and _number(job["memory_mib"], 1)
               and _number(job["max_rate"]) and job["resource"] in _RESOURCES
               and isinstance(job["clusters"], list) and job["clusters"]
               and all(_name(c) for c in job["clusters"]), "invalid job requirements")
    rows = _prepare_gpu([j["request"] for j in batch], 2048)
    _check(isinstance(routes, dict) and 1 <= len(routes) <= 128, "invalid routes")
    hosts, endpoints = set(), set()
    for name, route in routes.items():
        _check(isinstance(name, str) and re.fullmatch("[A-Z][A-Z0-9_]{0,31}", name)
               and isinstance(route, dict) and set(route) == {"cluster", "node", "url"}
               and _name(route["cluster"]) and _name(route["node"]), "invalid route")
        url = urlsplit(route["url"])
        _check(url.hostname and not url.username and url.password is None
               and url.path == "" and not url.query and not url.fragment
               and route["url"] == url.geturl() and not any(c.isspace() for c in route["url"])
               and (url.scheme == "https" or (url.scheme == "http" and url.hostname == "127.0.0.1")),
               "use an HTTPS origin or IPv4 loopback")
        key = (route["cluster"], route["node"])
        origin = (url.scheme, url.hostname, url.port or (443 if url.scheme == "https" else 80))
        _check(key not in hosts and origin not in endpoints, "duplicate host or runtime")
        hosts.add(key)
        endpoints.add(origin)
    return rows


def _reason(pool, job, remaining, now, age):
    if not pool:
        return "missing"
    if pool["cluster"] not in job["clusters"]:
        return "cluster"
    if not 0 <= now - pool["observed"] <= age:
        return "freshness"
    if not pool["ready"]:
        return "unready"
    if pool["resource"] != job["resource"] or pool["isolation"] != "dedicated":
        return "device"
    if pool["memory_mib"] < job["memory_mib"]:
        return "memory"
    if pool["rate"] * job["count"] > job["max_rate"]:
        return "rate"
    if remaining < job["count"]:
        return "capacity"
    return None


def _snapshot(pools, routes, max_age, now):
    _check(_number(max_age, 1, 300) and _number(now), "invalid freshness settings")
    inventory = _inventory(pools)
    return {name: inventory.get((r["cluster"], r["node"])) for name, r in routes.items()}


def plan(batch, pools, routes, *, max_age=30, now=None, _policy=None):
    """Offline greedy placement. A pin commits to requests, trusted routes and placements."""
    rows = _inputs(batch, routes)
    now = int(time.time()) if now is None else now
    hosts = _snapshot(pools, routes, max_age, now)
    remaining = {name: p["available"] if p else 0 for name, p in hosts.items()}
    assignments, blocked = [], []
    for i in _fair(rows):
        job = batch[i]
        size = job["count"]
        reasons = Counter()
        choices = []
        for name, pool in hosts.items():
            reason = _reason(pool, job, remaining[name], now, max_age)
            if reason:
                reasons[reason] += 1
                continue
            choices.append((pool["rate"]*size, pool["watts"]*size, remaining[name]-size,
                            pool["cluster"], pool["node"], name))
        if not choices:
            blocked.append(dict(index=i, reasons=dict(reasons)))
            continue
        rate, watts, _, cluster, node, name = min(choices)
        remaining[name] -= size
        assignments.append(dict(index=i, route=name, cluster=cluster, node=node,
                                count=size, rate=rate, watts=watts))
    result = dict(assignments=assignments, blocked=blocked, max_age=max_age,
                  total_rate=sum(a["rate"] for a in assignments),
                  total_watts=sum(a["watts"] for a in assignments))
    if _policy is not None:
        result["live_policy"] = _policy
    result["pin"] = None if blocked else _digest([1, batch, routes, result])
    return result


def _open_client(name, route):
    return Client(route["url"], token=os.getenv("SENTRA_SITE_" + name + "_TOKEN"))


def _recheck(assignments, batch, hosts, age, now):
    remaining = {name: p["available"] if p else 0 for name, p in hosts.items()}
    for a in assignments:
        name, job = a["route"], batch[a["index"]]
        pool = hosts[name]
        reason = _reason(pool, job, remaining[name], now, age)
        if reason:
            return reason
        if pool["rate"] * job["count"] > a["rate"] or pool["watts"] * job["count"] > a["watts"]:
            return "estimate-increased"
        remaining[name] -= job["count"]
    return None


def dispatch(batch, pools, routes, *, pin, directory, max_age=30, client_factory=_open_client,
             clock=time.time, _live=None):
    """One pass against reviewed hosts. Resume with the same directory and pin."""
    rows = _inputs(batch, routes)
    _check(isinstance(pin, str) and re.fullmatch("[0-9a-f]{64}", pin), "review a complete plan first")
    root = Path(directory).absolute()
    root.mkdir(mode=0o700, exist_ok=True)
    _check(root.is_dir() and not root.is_symlink() and root.stat().st_uid == os.getuid()
           and not root.stat().st_mode & 0o077, "use a private state directory")
    file = root / "placement.json"
    with _exclusive(file):
        policy = _live.policy if _live else None
        if file.exists():
            saved = json.loads(file.read_bytes())
            _check(saved["max_age"] == max_age and saved.get("live_policy") == policy
                   and not saved["blocked"], "policy changed")
        else:
            saved = plan(batch, pools, routes, max_age=max_age, now=int(clock()), _policy=policy)
            saved.pop("pin")
        _check(pin == _digest([1, batch, routes, saved]) and not saved["blocked"], "plan changed")
        hosts = _snapshot(pools, routes, max_age, int(clock()))
        grouped = defaultdict(list)
        for a in saved["assignments"]:
            grouped[a["route"]].append(a)
        report = dict(pin=pin, sites={}, state="complete")
        pending = {}
        # Read every selected deployment and every previous receipt before any POST.
        for name, group in grouped.items():
            client = client_factory(name, routes[name])
            options = dict(cap=sum(a["count"] for a in group), journal=root / (name + ".json"))
            tasks = [rows[a["index"]] for a in group]
            check = queue(client, tasks, **options)
            _check(check["gpus"] == [a["count"] for a in group], "manifest GPU count mismatch")
            report["sites"][name] = dict(indexes=[a["index"] for a in group], admission=check)
            if check["state"] not in ("planned", "complete"):
                return dict(report, state="halted")
            waiting = [a for a, j in zip(group, check["jobs"]) if j["state"] != "accepted"]
            pending[name] = (client, tasks, options, waiting)
        for _, _, _, waiting in pending.values():
            reason = _recheck(waiting, batch, hosts, max_age, int(clock()))
            if reason:
                return dict(report, state="blocked", reason=reason)
        if not file.exists():
            _save(file, saved)
        for name, (client, tasks, options, waiting) in pending.items():
            reason = _recheck(waiting, batch, hosts, max_age, int(clock()))
            if reason:
                return dict(report, state="blocked", reason=reason)
            def guard(index, size):
                item = grouped[name][index]
                if item not in waiting or item["count"] != size:
                    return "history-or-deployment-changed"
                if _live:
                    # Only read policy and host inventory here. Failure happens
                    # before the queue marks a request uncertain or sends a POST.
                    try:
                        latest = _live.collect(max_age, only=name)
                    except Exception:
                        return "inventory-unavailable"
                    return _recheck([item], batch, latest, max_age, int(clock()))
                return _recheck([item], batch, hosts, max_age, int(clock()))

            outcome = queue(client, tasks, confirm=True, _before_submit=guard, **options)
            report["sites"][name]["admission"] = outcome
            if outcome["state"] != "complete":
                return dict(report, state=outcome["state"])
        return report


def place_live(batch, sources, routes, *, max_age=30, pin=None, directory=None,
               clock=time.time, client_factory=_open_client):
    """Collect live policy and claim evidence, then preview or confirm one pass."""
    _inputs(batch, routes)
    _check(_number(max_age, 1, 300), "invalid freshness settings")
    if pin is not None:
        _check(directory and isinstance(pin, str) and re.fullmatch("[0-9a-f]{64}", pin),
               "supply a reviewed pin and state directory")
    live = Inventory(sources, routes, clock=clock)
    pools = list(live.collect(max_age).values())
    if pin is None:
        return plan(batch, pools, routes, max_age=max_age, now=int(clock()), _policy=live.policy)
    return dispatch(batch, pools, routes, max_age=max_age, pin=pin, directory=directory,
                    clock=clock, client_factory=client_factory, _live=live)


def _read(path):
    with open(path, "rb") as src:
        data = src.read(1048577)
    _check(len(data) <= 1048576, "input too large")
    return json.loads(data)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("jobs")
    parser.add_argument("inventory", help="pool snapshot, or trusted source mapping with --live")
    parser.add_argument("--live", action="store_true", help="read Gryvia and sentrad inventory")
    parser.add_argument("routes")
    parser.add_argument("--max-age", type=int, default=30)
    parser.add_argument("--confirm", metavar="PLAN_PIN")
    parser.add_argument("--state", metavar="DIRECTORY")
    args = parser.parse_args(argv)
    try:
        inputs = [_read(path) for path in (args.jobs, args.inventory, args.routes)]
        if args.live:
            result = place_live(*inputs, max_age=args.max_age, pin=args.confirm, directory=args.state)
            ok = not result["blocked"] if args.confirm is None else result["state"] == "complete"
        elif args.confirm is None:
            result = plan(*inputs, max_age=args.max_age)
            ok = not result["blocked"]
        else:
            _check(args.state, "supply a private state directory")
            result = dispatch(*inputs, max_age=args.max_age, pin=args.confirm, directory=args.state)
            ok = result["state"] == "complete"
        print(json.dumps(result, indent=2))
        return 0 if ok else 1
    except InventoryError as error:
        print(f"Live inventory failed ({error}).", file=sys.stderr)
        return 2
    except Exception as error:
        reason = str(error) if type(error) is ValueError and str(error) in (
            "plan changed", "policy changed", "manifest GPU count mismatch",
            "supply a private state directory", "review a complete plan first",
            "require one homogeneous device pool per host", "unexpected deployment") else type(error).__name__
        print(f"Placement failed ({reason}). Check inputs, deployments and saved state.", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
