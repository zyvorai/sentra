# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Replay a bounded, operator-reviewed sequence of sibling experiments."""
import json
import os
from pathlib import Path

from sentra_experiments import _id, _require
from sentra_harness import _digest, _instruction, _variants, assess, probe
from sentra_proposals import _observe, _RULES


def _write(path, data):
    with open(path, "xb", opener=lambda p, f: os.open(p, f, 0o600)) as stream:
        stream.write(json.dumps(data, sort_keys=True).encode())
        stream.flush()
        os.fsync(stream.fileno())
    fd = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _read(path):
    with path.open("rb") as stream:
        raw = stream.read(65537)
    _require(len(raw) <= 65536, "oversized round receipt")
    return json.loads(raw)


def _options(signals, attempted, available, control):
    edits = {}
    for component, group in signals.items():
        if len(edits) >= available:
            break
        new = [key for key in group if key not in attempted]
        if new:
            text = " ".join(_RULES[key][1] for key in new)
            if len((control + "\n\n" + text).encode()) <= 4096:
                edits[component] = text
    return edits


def _best(contrasts):
    gains = {k: v["passed"] for k, v in contrasts.items() if v["state"] == "improved"}
    if not gains:
        return None, "no-gain"
    leaders = [key for key, value in gains.items() if value == max(gains.values())]
    return (leaders[0], None) if len(leaders) == 1 else (None, "tie")


def refine(client, parent_id, history, task, journal, *, budget, rounds=3, expect=None):
    """Preview, submit at most one approved wave, or resume from a private journal."""
    _require(type(rounds) is int and 1 <= rounds <= 6, "choose 1-6 discovery rounds")
    _require(type(budget) is int and 4 <= budget <= 26, "choose a fork budget of 4-26")
    root = Path(journal)
    _require(not root.is_symlink() and root.is_dir() and root.stat().st_uid == os.getuid()
             and not root.stat().st_mode & 0o077, "use a private journal directory")
    parent_id, task = _id(parent_id), _instruction(task)
    identity, evidence = _observe(client, parent_id, history, 2, 3)
    binding = _digest([str(root.resolve()), task, evidence, budget, rounds])
    seen = {_id(sid) for sid in history} | {parent_id}
    attempted, guidance, completed = set(), [], []
    spent, stop = 0, None
    for index in range(1, rounds + 2):
        combined = "\n\n".join(guidance)
        control = task + ("\n\n" + combined if combined else "")
        if not stop and index > rounds:
            stop = "round-limit"
        if not stop and budget - spent < 4:
            stop = "fork-limit"
        if not stop:
            edits = _options(evidence["signals"], attempted, budget-spent-3, control)
            if not edits:
                stop = "no-new-guidance"
        summary = dict(completed=completed, spent=spent, budget=budget, stop=stop)
        if stop and not combined:
            _require(len(list(root.iterdir())) == 2*(index-1), "journal or previous evidence changed")
            return dict(summary, state="abstained")
        if stop:
            control, edits = task, {"combined": combined}
        _variants(control, edits)
        wave = dict(index=index, phase="validation" if stop else "discovery",
                    edits=edits, forks=1 + len(edits))
        pin = _digest([binding, summary, wave, evidence])
        intent = root / f"{index:02}.intent"
        record = root / f"{index:02}.json"
        if not intent.exists():
            _require(not record.exists() and len(list(root.iterdir())) == 2*(index-1),
                     "unexpected journal entries")
            if expect is None:
                return dict(summary, **wave, state="planned", review=pin)
            _require(pin == expect, "round plan changed")
            # Reserve before the first remote write. Never retry an uncertain submission.
            _write(intent, dict(review=pin))
            receipt = probe(client, parent_id, control, edits, confirm=True, expected_identity=identity)
            _write(record, receipt)
        else:
            _require(_read(intent) == dict(review=pin), "journal or previous evidence changed")
            if not record.exists():
                return dict(summary, **wave, state="uncertain", reserved=wave["forks"])
            receipt = _read(record)
        spent += wave["forks"]
        summary["spent"] = spent
        _require(receipt["parent"] == parent_id, "unexpected parent")
        if any(row["state"] != "submitted" for row in receipt["trials"]):
            return dict(summary, state="incomplete", receipt=receipt)
        children = [_id(row["session_id"]) for row in receipt["trials"]]
        _require(len(children) == len(set(children)) == wave["forks"] and not seen.intersection(children),
                 "unexpected or reused trial sessions")
        seen.update(children)
        statuses = [client.get_session(sid)["status"] for sid in children]
        if any(s in ("cancelled", "expired", "failed") for s in statuses):
            return dict(summary, state="failed", receipt=receipt)
        if any(s != "completed" for s in statuses):
            return dict(summary, state="waiting", receipt=receipt)
        result = assess(client, receipt, control, edits)
        _require((result["agent"], result["version"]) == identity[:2], "deployment changed")
        if stop:
            candidate = result["contrasts"]["combined"]
            passed = candidate["state"] == "improved" and candidate["passed"] == candidate["checks"]
            return dict(summary, state="validated" if passed else "rejected",
                        instruction=combined, receipt=receipt, validation=result)
        winner, stop = _best(result["contrasts"])
        completed.append(dict(index=index, winner=winner, review=result["review"],
                              contrasts=result["contrasts"]))
        if winner:
            guidance.append(edits[winner])
            for key in edits:
                attempted.update(evidence["signals"][key])
            if index < rounds and budget - spent >= 4:
                scope, evidence = _observe(client, parent_id, children, 2, 3)
                _require(scope == identity, "parent scope changed")
        # A fast wave can finish during submission. Always preview the next
        # wave separately, even when the caller supplied a review digest.
        if expect == pin:
            expect = None
