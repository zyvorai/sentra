# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Propose, trial and replace quarantined guidance in a local registry."""
import json
import tempfile
from contextlib import contextmanager
from pathlib import Path

from sentra_catalog import _tokens, _validate
from sentra_experiments import _require
from sentra_harness import _digest, _instruction
from sentra_registry import _key
from sentra_transfer_trials import _limits, _number, benchmark, score


_COMPONENT = {
    "planning": "Identify the goal, constraints and smallest reversible step before acting.",
    "verification": "List the acceptance criteria and verify each with independent evidence.",
    "delegation": "Give each authorized worker a distinct scope and verify its returned evidence.",
    "tool_guidance": "Confirm the tool's prerequisites, permissions and expected result before use.",
}
_REASON = {
    "candidate-failed": "Stop on errors and report the last confirmed step without retrying side effects.",
    "regression": "Preserve existing checks and report any new failure or unresolved decision.",
    "win-rate-drop": "Check whether this approach fits the current task and explain any unmet assumptions.",
}


def _candidate(registry, name, replacement):
    with registry._db() as db:
        head = registry._head(db)
        catalog = registry._catalog(db, head["catalog"])
    entries = catalog["entries"]
    _require(name in entries, "unknown skill")
    entry = entries[name]
    key = _key(entry)
    held = head.get("quarantine", {})
    _require(key in held and key not in head["retired"], "expected a quarantined, non-retired skill")
    reasons = held[key]["reasons"]
    if replacement is None:
        replacement = " ".join([_COMPONENT[entry["component"]]] + [_REASON[r] for r in reasons])
    text = _instruction(replacement)
    new_key = _digest(text)
    _require(new_key not in held and new_key not in head["retired"]
             and all(_key(v) != new_key for v in entries.values()), "duplicate or blocked replacement")
    return head, catalog, entry, text, reasons


@contextmanager
def _temporary_lesson(registry, entry, text):
    # Reuse the same benchmark reader and scoring checks as retained lessons.
    candidate = dict(registry.scope, instruction=text, source=entry["pin"])
    with tempfile.TemporaryDirectory(prefix="sentra-repair-") as directory:
        path = Path(directory) / "draft.json"
        path.write_text(json.dumps(candidate))
        yield {entry["component"]: (path, _digest(candidate))}


def prepare(registry, client, name, tasks, *, budget, replacement=None, minimum=2, limits=None):
    """Return a sensitive preview without forking or changing the active catalog."""
    head, _, entry, text, reasons = _candidate(registry, name, replacement)
    _require(isinstance(tasks, dict) and type(minimum) is int and 2 <= minimum <= len(tasks),
             "invalid minimum wins")
    for task in tasks.values():
        tokens = _tokens(_instruction(task))
        _require(tokens.intersection(entry["keywords"]) and not tokens.intersection(entry["exclude"]),
                 "task outside skill routing terms")
    if limits is not None:
        limits = _limits(limits)
    with _temporary_lesson(registry, entry, text) as lessons:
        plan = benchmark(client, tasks, lessons, budget=budget)
    _require(all(plan[k] == v for k, v in registry.scope.items()), "wrong trial deployment")
    draft = dict(name=name, source=entry["pin"], head=head["review"], instruction=text,
                 reasons=reasons, benchmark=plan, minimum=minimum, limits=limits)
    return dict(draft, review=_digest(draft))


def submit(registry, client, tasks, draft, *, expect):
    """Reserve the reviewed plan once, then record its receipts for later inspection."""
    plan = prepare(registry, client, draft["name"], tasks, budget=draft["benchmark"]["budget"],
                   replacement=draft["instruction"], minimum=draft["minimum"], limits=draft["limits"])
    _require(plan == draft and expect == plan["review"], "repair plan changed")
    head, _, entry, text, _ = _candidate(registry, plan["name"], plan["instruction"])
    with registry._db() as db:
        _require(registry._head(db)["review"] == head["review"] == plan["head"], "registry changed")
        cursor = db.execute("INSERT OR IGNORE INTO repairs(review) VALUES (?)", (expect,))
        _require(cursor.rowcount == 1, "already reserved, inspect the existing repair")
    with _temporary_lesson(registry, entry, text) as lessons:
        run = benchmark(client, tasks, lessons, budget=plan["benchmark"]["budget"],
                        expect=plan["benchmark"]["plan_sha256"])
    with registry._db() as db:
        db.execute("UPDATE repairs SET receipt=? WHERE review=?", (json.dumps(run), expect))
    return run


def status(registry, review):
    """A reservation without a receipt may have started children."""
    with registry._db() as db:
        row = db.execute("SELECT receipt FROM repairs WHERE review=?", (review,)).fetchone()
    _require(row is not None, "unknown repair")
    return json.loads(row[0]) if row[0] else dict(state="uncertain")


def _rollout_policy(policy):
    """Preserve fixed policies and bind every progressive phase to the review."""
    _require(isinstance(policy, dict), "invalid rollout policy")
    policy = dict(policy)
    extras = {}
    if "resources" in policy:
        r = policy.pop("resources")
        _require(isinstance(r, dict) and set(r) == {
            "budget_usd", "reserve_usd", "max_latency_ms", "max_pending"}
            and all(_number(v) and v > 0 for v in r.values())
            and r["reserve_usd"] <= r["budget_usd"]
            and type(r["max_pending"]) is int and r["max_pending"] <= 32,
            "invalid rollout resources")
        extras["resources"] = dict(r)
    progressive = set(policy) == {"phases"}
    phases = policy["phases"] if progressive else [policy]
    _require(isinstance(phases, list) and (2 if progressive else 1) <= len(phases) <= 16,
             "invalid phase count")
    previous = total = 0
    for phase in phases:
        _require(isinstance(phase, dict) and set(phase) == {"percent", "samples"}
                 and type(phase["percent"]) is int and previous < phase["percent"] <= 100
                 and type(phase["samples"]) is int and 2 <= phase["samples"] <= 32,
                 "invalid rollout policy")
        previous = phase["percent"]
        total += phase["samples"]
    _require(total <= 32, "rollout exceeds 32 pairs")
    if progressive:
        _require(previous == 100, "final phase must reach 100 percent")
        return dict(phases=[dict(phase) for phase in phases], samples=total, **extras)
    return dict(policy, **extras)


def publish(registry, client, tasks, draft, *, expect=None, rollout=None):
    """Preview a validated replacement or commit the exact reviewed revision."""
    body = dict(draft)
    review = body.pop("review")
    _require(_digest(body) == review, "draft changed")
    run = status(registry, review)
    _require(run["state"] == "submitted", "incomplete repair")
    name = body["name"]
    head, catalog, entry, text, _ = _candidate(registry, name, body["instruction"])
    _require(head["review"] == body["head"] and entry["pin"] == body["source"], "registry changed")
    with _temporary_lesson(registry, entry, text) as lessons:
        result = score(client, run, tasks, lessons, minimum=body["minimum"], limits=body["limits"])
    label = entry["component"]
    if result["winner"] != label:
        _require(expect is None, "repair no longer qualifies")
        return dict(state="rejected", applied=False, scores=result["scores"])
    lesson = dict(registry.scope, source=entry["pin"], review=result["review"], instruction=text,
                  tasks=result["tasks"], wins=result["scores"][label]["improved"])
    entry.update(lesson=lesson, pin=_digest(lesson))
    _validate(catalog)
    _require(len(json.dumps(catalog).encode()) <= 4 << 20, "catalog too large")
    target = dict(name=name, repair=review, scores=result["scores"])
    if rollout is not None:
        target.update(_rollout_policy(rollout), candidate=_digest(catalog))
        return registry._change("stage", target, expect, catalog, expected_head=head["review"])
    return registry._change("repair", target, expect, catalog, expected_head=head["review"])
