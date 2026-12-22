# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Turn recurring host observations into reviewable instruction trials."""
import argparse
import json
import os
import sys
from collections import Counter

from sentra_experiments import _id, _identity, _require
from sentra_harness import _digest, _instruction, _variants, probe


# Only fixed signal names and counts may reach a generator. Check labels
# can contain request URLs, while remaining work can include commands.
_SOURCES = {
    "changeset exit_code": "command",
    "changeset unstaged": "selection",
    "journal changeset.apply": "approval",
    "journal changeset.verify": "verification",
    "receipt status": "service",
}
_RULES = {
    "command": ("tool_guidance", "Check command prerequisites first. Inspect the exit status "
                "and explain any failure before attempting another step."),
    "selection": ("planning", "List the intended files before editing. Compare the resulting "
                  "change set with that list and explain any omissions."),
    "approval": ("verification", "Compare the proposed changes with the approved scope. "
                 "Stop on a mismatch and request a fresh review."),
    "verification": ("verification", "Identify the expected test result first. Check the "
                     "verification outcome before claiming success and report any failures."),
    "service": ("tool_guidance", "Check the service response status before reporting success. "
                "Do not repeat a request with uncertain side effects."),
    "outstanding": ("planning", "Track outstanding decisions separately from completed work. "
                    "Report blocked steps and preserve all approval requirements."),
}


def _observe(client, parent_id, session_ids, minimum, limit):
    parent_id = _id(parent_id)
    _require(isinstance(session_ids, (list, tuple)) and 2 <= len(session_ids) <= 32,
             "select 2-32 completed sessions")
    ids = sorted(_id(s) for s in session_ids)
    _require(len(set(ids)) == len(ids) and parent_id not in ids, "duplicate or overlapping sessions")
    _require(type(minimum) is int and 2 <= minimum <= len(ids), "invalid minimum support")
    _require(type(limit) is int and 1 <= limit <= 3, "choose 1-3 proposals")
    parent = client.get_session(parent_id)
    _require(parent["id"] == parent_id and parent["status"] == "running", "parent unavailable")
    identity = _identity(parent)
    observations = []
    support = Counter()
    for sid in ids:
        session = client.get_session(sid)
        _require(session["id"] == sid and session["status"] == "completed"
                 and _identity(session) == identity and not session.get("shadow"), "session mismatch")
        report = client.report(sid)
        _require(report["session_id"] == sid and report["agent"] == identity[0]
                 and report["status"] == "completed" and isinstance(report["checked"], list)
                 and isinstance(report["remaining"], list), "invalid report")
        hits = set()
        for check in report["checked"]:
            _require(check["result"] in ("passed", "failed"), "invalid check result")
            signal = _SOURCES.get(check["source"])
            if signal and check["result"] == "failed":
                hits.add(signal)
        if report["remaining"]:
            hits.add("outstanding")
        support.update(hits)
        observations.append((sid, sorted(hits)))
    groups = {}
    for signal in sorted(support, key=lambda key: (-support[key], key)):
        if support[signal] >= minimum:
            component = _RULES[signal][0]
            if component in groups or len(groups) < limit:
                groups.setdefault(component, {})[signal] = support[signal]
    evidence = _digest([parent_id, parent["sandbox_id"], identity, observations, minimum, limit])
    return identity, dict(evidence=evidence, samples=len(ids), minimum=minimum, limit=limit, signals=groups)


def _validate(task, signals, edits):
    _require(isinstance(edits, dict) and set(edits) == set(signals), "unexpected proposal labels")
    clean = {key: _instruction(value) for key, value in edits.items()}
    _require(len(set(clean.values())) == len(clean), "duplicate instructions")
    if clean:
        _variants(task, clean)
    return clean


def propose(client, parent_id, session_ids, task, *, minimum=2, limit=3, generate=None):
    """Read only. An optional trusted callable receives aggregate observations once."""
    task = _instruction(task)
    _, evidence = _observe(client, parent_id, session_ids, minimum, limit)
    signals = evidence["signals"]
    edits = {}
    if signals:
        if generate is None:
            edits = {k: " ".join(_RULES[s][1] for s in group) for k, group in signals.items()}
        else:
            edits = generate({"samples": evidence["samples"], "signals": {k: dict(v) for k, v in signals.items()}})
    clean = _validate(task, signals, edits)
    draft = dict(evidence, edits=clean, forks=len(clean)+1 if clean else 0,
                 state="proposed" if clean else "insufficient-evidence")
    return dict(draft, review=_digest([task, draft]))


def probe_proposals(client, parent_id, session_ids, task, draft, *, expect):
    """Recheck the scope and signals, then submit exactly the reviewed text."""
    task = _instruction(task)
    _require(draft["state"] == "proposed" and draft["review"] == expect, "no reviewed proposal")
    identity, evidence = _observe(client, parent_id, session_ids, draft["minimum"], draft["limit"])
    edits = _validate(task, evidence["signals"], draft["edits"])
    verified = dict(evidence, edits=edits, forks=len(edits)+1, state="proposed")
    _require(edits and draft == dict(verified, review=expect)
             and _digest([task, verified]) == expect, "proposal or evidence changed")
    return probe(client, parent_id, task, edits, confirm=True, expected_identity=identity)


def main(argv=None):
    from sentra_agent import Client
    parser = argparse.ArgumentParser(description="Preview harness proposals for a task read from stdin")
    parser.add_argument("parent")
    parser.add_argument("sessions", nargs="+")
    parser.add_argument("--minimum", type=int, default=2)
    parser.add_argument("--limit", type=int, default=3)
    args = parser.parse_args(argv)
    try:
        client = Client(os.getenv("SENTRA_AGENT_URL", "http://127.0.0.1:9096"),
                        token=os.getenv("SENTRA_AGENT_TOKEN"))
        task = sys.stdin.buffer.read(4097)
        _require(len(task) <= 4096, "task too large")
        draft = propose(client, args.parent, args.sessions, task.decode(),
                        minimum=args.minimum, limit=args.limit)
        print(json.dumps(draft, indent=2))
        return 0 if draft["edits"] else 1
    except Exception as error:
        print("Proposal preview failed (" + type(error).__name__ + ").", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
