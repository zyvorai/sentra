# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Sequential, resumable tournaments for existing Sentra agent versions."""
import argparse
import json
import math
import os
import time
from pathlib import Path

from sentra_agent import Client
from sentra_experiments import _id, _name, _require, _version, release_review, start_trial


def plan(agent, live, candidates, *, sample=5, budget, cost_factor=1.0):
    """Construct an immutable comparison policy before contacting the runtime."""
    _require(isinstance(candidates, (list, tuple)) and 2 <= len(candidates) <= 8,
             "supply two to eight candidates")
    versions = [_version(v) for v in candidates]
    _require(len(set(versions)) == len(versions) and live not in versions,
             "candidates must be distinct and different from live")
    _require(type(sample) is int and 1 <= sample <= 20, "invalid sample size")
    for value in (budget, cost_factor):
        _require(type(value) in (float, int) and math.isfinite(value) and value > 0,
                 "provide finite positive budget and cost factor")
    return dict(agent=_name(agent), live=_version(live), candidates=versions,
                sample=sample, budget=budget, cost_factor=cost_factor)


def compare(policy, runs):
    """Rank finished replays on identical source sessions. Never promote."""
    policy = plan(**policy)
    _require(len(runs) <= len(policy["candidates"]), "unexpected extra replays")
    baseline = None
    seen_runs, seen_sessions = set(), set()
    rows = []
    for version, run in zip(policy["candidates"], runs):
        _require(run["agent"] == policy["agent"] and run["candidate_version"] == version
                 and run["total"] == policy["sample"], "wrong replay identity or sample size")
        run_id = _id(run["id"])
        _require(run_id not in seen_runs, "duplicate replay")
        seen_runs.add(run_id)
        evidence = {}
        reasons = set()
        improved = 0
        costs = []
        for item in run["items"]:
            sid = _id(item["baseline_session"])
            _require(sid not in evidence and item["baseline_version"] == policy["live"],
                     "duplicate or stale baseline")
            for cost in (item["baseline_cost"], item["candidate_cost"]):
                _require(type(cost) in (int, float) and math.isfinite(cost) and cost >= 0,
                         "invalid replay cost")
            costs.append(item["candidate_cost"])
            evidence[sid] = (item["baseline_status"], item["baseline_cost"])
            if item.get("candidate_session") is None:
                reasons.add("missing_session")
            else:
                cid = _id(item["candidate_session"])
                _require(cid not in seen_sessions, "candidate session reused")
                seen_sessions.add(cid)
            _require(item["baseline_status"] in ("completed", "failed"), "unexpected source status")
            expected = "same" if item["baseline_status"] == "completed" else "improved"
            if item["verdict"] != expected:
                reasons.add("unsafe_verdict")
            if item["verdict"] == "improved":
                improved += 1
            if item.get("candidate_status") != "completed":
                reasons.add("unsafe_verdict")
        _require(run["status"] == "done" and len(evidence) == policy["sample"]
                 and not seen_sessions.intersection(evidence), "invalid replay sample")
        if baseline is None:
            baseline = evidence
        _require(evidence == baseline, "baseline drift between candidates")
        previous = math.fsum(cost for _, cost in evidence.values())
        current = math.fsum(costs)
        if current > previous * policy["cost_factor"]:
            reasons.add("cost_limit")
        if not reasons:
            review = release_review(run, policy["live"], minimum=policy["sample"],
                                    cost_factor=policy["cost_factor"])
            if not review["eligible"]:
                reasons.add("release_gate")
        if not improved and current >= previous:
            reasons.add("no_gain")
        rows.append(dict(version=version, run_id=run_id, improved=improved, cost=current,
                         savings=previous-current, blocked=sorted(reasons)))
    spent = math.fsum(r["cost"] for r in rows)
    rows.sort(key=lambda r: (bool(r["blocked"]), -r["improved"], r["cost"], r["version"]))
    status = "pending"
    winner = None
    if spent > policy["budget"] or (spent == policy["budget"] and len(rows) < len(policy["candidates"])):
        status = "budget_exhausted"
    elif len(rows) == len(policy["candidates"]):
        status = "retain_live"
        if not rows[0]["blocked"]:
            status = "review"
            winner = rows[0]["version"]
    return dict(status=status, winner=winner, spent=spent, ranking=rows)


def _save(path, value):
    # Exclusive creation. A truncated file after a crash fails closed on resume.
    with path.open("x", encoding="utf-8") as stream:
        json.dump(value, stream, sort_keys=True, allow_nan=False)
        stream.flush()
        os.fsync(stream.fileno())


def _check_versions(client, policy):
    snapshot = client._request("GET", "agents/" + policy["agent"] + "/versions")
    _require(snapshot["live"] == policy["live"], "live version changed")
    versions = {row["version"] for row in snapshot["items"]}
    _require(versions.issuperset(policy["candidates"]), "candidate unavailable")


def compete(client, policy, directory, *, confirm=False, polls=60, interval=2):
    """Resume known IDs. Never retry a POST whose outcome was not recorded."""
    policy = plan(**policy)
    _require(type(polls) is int and 1 <= polls <= 3600 and type(interval) in (int, float)
             and math.isfinite(interval) and 0 <= interval <= 300, "invalid polling limits")
    if confirm is not True:
        return dict(status="preview", policy=policy,
                    max_sessions=len(policy["candidates"]) * policy["sample"])
    root = Path(directory)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    manifest = root / "policy.json"
    if not manifest.exists():
        _require(not any(root.iterdir()), "expected an empty tournament directory")
        _save(manifest, policy)
    _require(json.loads(manifest.read_text()) == policy, "resume requires identical policy")
    runs = []
    for version in policy["candidates"]:
        _check_versions(client, policy)
        marker = root / (version + ".started")
        receipt = root / (version + ".json")
        if not marker.exists():
            _require(not receipt.exists(), "receipt without start marker")
            _save(marker, version)
            started = start_trial(client, policy["agent"], version, limit=policy["sample"])
            _require(started["agent"] == policy["agent"] and started["candidate_version"] == version,
                     "unexpected start response")
            _save(receipt, _id(started["id"]))
        _require(receipt.exists(), "start uncertain, reconcile the run ID before resuming")
        run_id = _id(json.loads(receipt.read_text()))
        for n in range(polls):
            if n:
                time.sleep(interval)
            run = client._request("GET", "shadow-runs/" + run_id)
            _require(_id(run["id"]) == run_id and run["agent"] == policy["agent"]
                     and run["candidate_version"] == version and run["total"] == policy["sample"],
                     "replay identity or sample changed")
            if run["status"] == "done":
                break
            _require(run["status"] == "running", "unknown replay status")
        else:
            return dict(compare(policy, runs), waiting_for=run_id)
        runs.append(run)
        report = compare(policy, runs)
        if report["status"] != "pending":
            _check_versions(client, policy)
            return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("policy", type=Path)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--execute", action="store_true", help="allow billable replays")
    parser.add_argument("--polls", type=int, default=60)
    args = parser.parse_args()
    policy = json.loads(args.policy.read_text())
    url = os.environ.get("SENTRA_URL", "http://127.0.0.1:9096")
    client = Client(url, token=os.environ.get("SENTRA_TOKEN"))
    # Bind receipts to the runtime without saving the API token.
    from hashlib import sha256
    namespace = sha256(url.encode()).hexdigest()[:16]
    report = compete(client, policy, args.directory / namespace, confirm=args.execute, polls=args.polls)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
