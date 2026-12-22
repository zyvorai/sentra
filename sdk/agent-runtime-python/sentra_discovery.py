# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Discover reviewable instruction candidates from verified session activity."""
import argparse
import json
import os
import sys
from collections import Counter

from sentra_experiments import _id, _identity, _require
from sentra_harness import _digest, _instruction, _variants, probe
from sentra_timeline import _build, _verified_bundle


# The projected sequence uses attempts regardless of success. Using only
# successful verification attempts would leak the outcome into the feature.
_STEPS = {
    "session.checkpoint": ("planning", "identify a recoverable checkpoint"),
    "session.delegated": ("delegation", "define the delegated scope and check its result"),
    "changeset.snapshot": ("planning", "check for a recovery snapshot before changes"),
    "changeset.apply": ("tool_guidance", "confirm the approved change set and inspect its application"),
    "changeset.verify": ("verification", "review the verification result before reporting completion"),
    "model.call": ("planning", "review the reasoning against the task requirements"),
    "egress.http": ("tool_guidance", "check authorization and the service response"),
    "tool.call": ("tool_guidance", "review tool prerequisites and the returned evidence"),
}


def _trace(client, sid, signer, identity):
    session = client.get_session(sid)
    _require(session["id"] == sid and session["status"] == "completed"
             and _identity(session) == identity and not session.get("shadow"), "unexpected history scope")
    bundle, digest = _verified_bundle(client, sid, signer)
    meta = bundle["session"]
    _require((meta["agent"], meta["agent_version"]) == identity[:2]
             and meta["status"] == "completed", "recording deployment mismatch")
    timeline = _build(bundle, digest, signer)
    _require(not timeline["warnings"], "incomplete recording")
    report = client.report(sid)
    _require(report["agent"] == identity[0] and report["session_id"] == sid
             and report["status"] == "completed", "unexpected report")
    checks = report["checked"]
    _require(isinstance(checks, list) and checks and all(
        item["result"] in ("passed", "failed") and isinstance(item["source"], str)
        and item["source"] for item in checks), "missing or invalid checks")
    passed = all(item["result"] == "passed" for item in checks)
    actions = []
    for row in timeline["rows"]:
        label = row["label"]
        if label not in _STEPS:
            continue
        if row["source"] == "event":
            if not (label.startswith("session.") or label == "tool.call"):
                continue
        elif row["source"] != "journal" or row["outcome"] not in ("performed", "failed"):
            continue
        if not actions or actions[-1] != label:
            actions.append(label)
    sources = sorted(item["source"] for item in checks)
    fingerprint = _digest([actions, sorted((c["source"], c["check"], c["result"]) for c in checks)])
    return passed, sources, actions, fingerprint


def _discover(client, parent_id, history, task, signer, minimum, gap):
    parent_id, task = _id(parent_id), _instruction(task)
    _require(isinstance(history, (list, tuple)) and 4 <= len(history) <= 32, "select 4-32 sessions")
    ids = sorted(_id(sid) for sid in history)
    _require(parent_id not in ids and len(ids) == len(set(ids)), "duplicate or overlapping sessions")
    _require(type(minimum) is int and 2 <= minimum <= len(ids)-2, "invalid minimum support")
    _require(type(gap) is int and 1 <= gap <= 100, "invalid percentage point gap")
    parent = client.get_session(parent_id)
    _require(parent["id"] == parent_id and parent["status"] == "running", "parent unavailable")
    identity = _identity(parent)
    counts = {True: Counter(), False: Counter()}
    totals, evidence = Counter(), []
    reference = None
    for sid in ids:
        passed, sources, actions, fingerprint = _trace(client, sid, signer, identity)
        if reference is None:
            reference = sources
        _require(sources == reference, "incomparable check sources")
        patterns = {tuple(actions[i:i+n]) for n in (2, 3) for i in range(len(actions)-n+1)}
        counts[passed].update(patterns)
        totals[passed] += 1
        evidence.append((sid, fingerprint))
    good, bad = totals[True], totals[False]
    candidates = []
    if good >= minimum and bad >= 2:
        for steps, hits in counts[True].items():
            misses = counts[False][steps]
            delta = hits*bad - misses*good
            if hits >= minimum and delta*100 >= gap*good*bad:
                candidates.append((-delta, -hits, len(steps), steps))
    edits, patterns = {}, {}
    for negative_delta, negative_hits, _, steps in sorted(candidates):
        component = _STEPS[steps[-1]][0]
        if component in edits:
            continue
        text = "When relevant and authorized, " + ", then ".join(_STEPS[s][1] for s in steps) + "."
        if len((task + "\n\n" + text).encode()) > 4096:
            continue
        edits[component] = text
        patterns[component] = dict(steps=list(steps), passing=-negative_hits, failing=counts[False][steps],
                                   gap_points=round(-negative_delta*100/(good*bad), 2))
    if edits:
        _variants(task, edits)
    draft = dict(state="proposed" if edits else "abstained", passing=good, failing=bad,
                 patterns=patterns, edits=edits, forks=len(edits)+1 if edits else 0)
    pin = _digest([parent_id, parent["sandbox_id"], identity, task, signer, minimum, gap, evidence, draft])
    return identity, dict(draft, review=pin)


def discover(client, parent_id, history, task, *, signer, minimum=2, gap=25):
    """Preview text alternatives. Every recording export adds an audit entry."""
    return _discover(client, parent_id, history, task, signer, minimum, gap)[1]


def trial(client, parent_id, history, task, *, signer, expect, minimum=2, gap=25):
    """Recompute all patterns and run only a reviewed selection."""
    identity, draft = _discover(client, parent_id, history, task, signer, minimum, gap)
    _require(draft["edits"] and draft["review"] == expect, "empty or changed discovery")
    return probe(client, parent_id, task, draft["edits"], confirm=True, expected_identity=identity)


def main(argv=None):
    from sentra_agent import Client
    parser = argparse.ArgumentParser(description="Preview patterns from audited recording exports")
    parser.add_argument("parent")
    parser.add_argument("history", nargs="+")
    parser.add_argument("--signer", required=True)
    parser.add_argument("--minimum", type=int, default=2)
    parser.add_argument("--gap", type=int, default=25)
    args = parser.parse_args(argv)
    try:
        task = sys.stdin.buffer.read(4097)
        _require(len(task) <= 4096, "task too large")
        client = Client(os.getenv("SENTRA_AGENT_URL", "http://127.0.0.1:9096"),
                        token=os.getenv("SENTRA_AGENT_TOKEN"))
        result = discover(client, args.parent, args.history, task.decode(),
                          signer=args.signer, minimum=args.minimum, gap=args.gap)
        print(json.dumps(result, indent=2))
        return 0 if result["edits"] else 1
    except Exception as error:
        print("Discovery failed (" + type(error).__name__ + ").", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
