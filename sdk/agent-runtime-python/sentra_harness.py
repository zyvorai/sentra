# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Controlled instruction trials on sibling sessions, with opt-in lesson reuse."""
import hashlib
import json
import os
from collections import Counter
from pathlib import Path

from sentra_experiments import _id, _identity, _require, fork_trials

COMPONENTS = ("planning", "verification", "delegation", "tool_guidance", "combined")


def _digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _instruction(text):
    _require(isinstance(text, str) and text.strip() and len(text.encode()) <= 4096,
             "expected a nonempty instruction up to 4096 bytes")
    return text.strip()


def _variants(task, edits):
    _require(isinstance(edits, dict) and 1 <= len(edits) <= 4
             and all(key in COMPONENTS for key in edits), "choose 1-4 instruction components")
    _require("combined" not in edits or len(edits) == 1, "test a composition separately")
    task = _instruction(task)
    return {"control": task, **{key: _instruction(task + "\n\n" + _instruction(edits[key]))
                                for key in sorted(edits)}}


def probe(client, parent_id, task, edits, *, confirm=False, expected_identity=None):
    """Use one control and up to four independent edits. Keep the returned receipt private."""
    variants = _variants(task, edits)
    parent_id = _id(parent_id)
    rows = fork_trials(client, parent_id, list(variants.values()), confirm=confirm,
                       expected_identity=expected_identity)
    return dict(parent=parent_id, instructions_sha256=_digest(variants),
                trials=[dict(row, component=key) for key, row in zip(variants, rows)])


def _evidence(client, sid, parent, sequence, sandboxes):
    child = client.get_session(sid)
    origin = child["forked_from"]
    sandbox = _id(child["sandbox_id"])
    _require(child["id"] == sid and _identity(child) == _identity(parent)
             and origin["session_id"] == parent["id"] and origin["seq"] == sequence
             and sandbox not in sandboxes, "unexpected sibling")
    sandboxes.add(sandbox)
    if child["status"] != "completed":
        return None
    report = client.report(sid)
    _require(report["agent"] == parent["agent"] and report["session_id"] == sid
             and report["status"] == child["status"], "report mismatch")
    checks, passed = Counter(), Counter()
    for item in report["checked"]:
        key = (item["source"], item["check"])
        _require(all(isinstance(x, str) and x for x in key)
                 and item["result"] in ("passed", "failed"), "invalid host check")
        checks[key] += 1
        if item["result"] == "passed":
            passed[key] += 1
    gaps = tuple(len(report[k]) for k in ("not_checked", "remaining", "rollback"))
    return checks, passed, gaps


def _contrast(checks, control, gaps, observed, passed, counts):
    gain, loss = sum((passed-control).values()), sum((control-passed).values())
    if not checks or observed != checks:
        state = "incomparable"
    elif loss or any(a > b for a, b in zip(counts, gaps)):
        state = "regression"
    else:
        state = "improved" if gain else "unchanged"
    return dict(state=state, passed=sum(passed.values()), checks=sum(observed.values()),
                gaps=list(counts))


def assess(client, receipt, task, edits):
    """Re-read all receipts. Only credit strictly better, comparable host measurements."""
    variants = _variants(task, edits)
    rows = receipt["trials"]
    parent_id = _id(receipt["parent"])
    _require(_digest(variants) == receipt["instructions_sha256"]
             and [r["component"] for r in rows] == list(variants)
             and all(r["state"] == "submitted" and r["index"] == i for i, r in enumerate(rows)),
             "incomplete or changed trial")
    ids = [_id(row["session_id"]) for row in rows]
    _require(len(set(ids + [parent_id])) == len(ids)+1, "duplicate session")
    parent = client.get_session(parent_id)
    _require(parent["id"] == parent_id, "parent mismatch")
    sandboxes = {_id(parent["sandbox_id"])}
    evidence = [_evidence(client, sid, parent, row["fork_sequence"], sandboxes)
                for sid, row in zip(ids, rows)]
    _require(all(item is not None for item in evidence), "all siblings must complete")
    checks, control, gaps = evidence[0]
    contrasts = {}
    for key, (observed, passed, counts) in zip(list(variants)[1:], evidence[1:]):
        contrasts[key] = _contrast(checks, control, gaps, observed, passed, counts)
    # Include check identities in the review digest without exposing URLs or raw report text.
    fingerprints = [sorted((source, name, n, passed[source, name])
                           for (source, name), n in observed.items())
                    for observed, passed, _ in evidence]
    summary = dict(agent=parent["agent"], version=parent["agent_version"], contrasts=contrasts,
                   control=dict(passed=sum(control.values()), checks=sum(checks.values()), gaps=list(gaps)))
    return dict(summary, review=_digest([receipt, summary, fingerprints]))


def compose(client, receipt, task, edits, *, expect):
    """Return a proposal for a separate validation round. Never steer or deploy it."""
    result = assess(client, receipt, task, edits)
    _require(result["review"] == expect, "trial evidence changed")
    keys = [key for key, row in result["contrasts"].items() if row["state"] == "improved"]
    _require(keys, "no supported improvements")
    combined = "\n\n".join(_instruction(edits[key]) for key in keys)
    _variants(task, {"combined": combined})
    return dict(components=keys, instruction=combined)


def remember(client, receipt, task, instruction, path, *, expect):
    """Save only a separately tested composition after explicit operator review."""
    result = assess(client, receipt, task, {"combined": instruction})
    candidate = result["contrasts"]["combined"]
    _require(result["review"] == expect and candidate["state"] == "improved"
             and candidate["passed"] == candidate["checks"], "unverified lesson")
    lesson = dict(agent=result["agent"], version=result["version"], review=expect,
                  instruction=_instruction(instruction))
    with open(path, "xb", opener=lambda p, flags: os.open(p, flags, 0o600)) as dest:
        dest.write(json.dumps(lesson, sort_keys=True).encode())
    return _digest(lesson)


def recall(path, digest, *, agent, version):
    """Read an explicitly pinned local lesson for the same deployment."""
    with Path(path).open("rb") as src:
        data = src.read(32769)
    _require(len(data) <= 32768, "oversized lesson")
    lesson = json.loads(data)
    _require(_digest(lesson) == digest and lesson["agent"] == agent
             and lesson["version"] == version, "lesson or deployment changed")
    return _instruction(lesson["instruction"])
