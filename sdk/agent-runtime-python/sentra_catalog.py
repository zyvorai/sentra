# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Local task routing for pinned, cross-task instruction lessons."""
import argparse
import json
import os
import re
import sys
from fractions import Fraction
from pathlib import Path

from sentra_experiments import _id, _identity, _name, _require, _version
from sentra_harness import COMPONENTS, _digest, _instruction, probe


def _load(path, maximum):
    with Path(path).open("rb") as stream:
        raw = stream.read(maximum + 1)
    _require(len(raw) <= maximum, "input too large")
    return json.loads(raw)


def _tokens(text):
    return set(re.findall(r"[^\W_]+", text.casefold()))


def _terms(values):
    _require(isinstance(values, list) and len(values) <= 24, "provide up to 24 terms")
    _require(all(isinstance(v, str) and len(v) <= 48 and _tokens(v) == {v} for v in values)
             and len(set(values)) == len(values), "expected distinct lowercase words")
    return sorted(values)


def _validate(catalog):
    _require(catalog["format"] == 1, "unsupported catalog")
    agent, version = _name(catalog["agent"]), _version(catalog["version"])
    entries = catalog["entries"]
    _require(isinstance(entries, dict) and 1 <= len(entries) <= 128, "select 1-128 lessons")
    seen = set()
    for name, entry in entries.items():
        _name(name)
        lesson = entry["lesson"]
        _require(entry["component"] in COMPONENTS[:-1] and _digest(lesson) == entry["pin"]
                 and lesson["agent"] == agent and lesson["version"] == version,
                 "unexpected component, lesson or deployment")
        _require(type(lesson.get("wins")) is int and type(lesson.get("tasks")) is int
                 and 2 <= lesson["wins"] <= lesson["tasks"] <= 16
                 and all(re.fullmatch("[a-f0-9]{64}", lesson.get(k, "")) for k in ("review", "source")),
                 "expected a retained cross-task lesson")
        instruction = _instruction(lesson["instruction"])
        _require(instruction not in seen, "duplicate guidance")
        seen.add(instruction)
        keywords, exclude = _terms(entry["keywords"]), _terms(entry["exclude"])
        _require(keywords and not set(keywords).intersection(exclude), "invalid routing terms")


def build(path, entries, *, agent, version):
    """Create a self-contained snapshot. Trust only operator-provided lesson pins."""
    _require(isinstance(entries, dict) and 1 <= len(entries) <= 128, "select 1-128 lessons")
    items = {}
    for name, spec in entries.items():
        _require({"path", "pin", "component", "keywords"} <= set(spec)
                 <= {"path", "pin", "component", "keywords", "exclude"}, "invalid catalog fields")
        items[name] = dict(component=spec["component"], keywords=_terms(spec["keywords"]),
                           exclude=_terms(spec.get("exclude", [])), pin=spec["pin"],
                           lesson=_load(spec["path"], 32768))
    catalog = dict(format=1, agent=agent, version=version, entries=items)
    _validate(catalog)
    data = json.dumps(catalog, sort_keys=True).encode()
    _require(len(data) <= 4 << 20, "catalog too large")
    with open(path, "xb", opener=lambda p, f: os.open(p, f, 0o600)) as dest:
        dest.write(data)
    return _digest(catalog)


def select(path, pin, task, *, agent, version, minimum=1, reveal=False):
    """Rank within each component. Do not use names to break evidence ties."""
    catalog = _load(path, 4 << 20)
    _require(_digest(catalog) == pin and (catalog["agent"], catalog["version"]) == (agent, version),
             "catalog or deployment changed")
    _validate(catalog)
    return _select(catalog, pin, task, minimum, reveal)


def _select(catalog, pin, task, minimum, reveal):
    _require(type(minimum) is int and 1 <= minimum <= 24, "invalid minimum match count")
    task = _instruction(task)
    tokens = _tokens(task)
    ranked, choices, edits, tied = {}, {}, {}, {}
    for name, entry in sorted(catalog["entries"].items()):
        lesson = entry["lesson"]
        matched = sorted(tokens.intersection(entry["keywords"]))
        if len(matched) < minimum or tokens.intersection(entry["exclude"]):
            continue
        if len((task + "\n\n" + _instruction(lesson["instruction"])).encode()) > 4096:
            continue
        rank = (len(matched), Fraction(lesson["wins"], lesson["tasks"]), lesson["tasks"])
        component = entry["component"]
        ranked.setdefault(component, []).append((rank, name, matched))
    for component, options in sorted(ranked.items()):
        best = max(rank for rank, _, _ in options)
        leaders = [(name, words) for rank, name, words in options if rank == best]
        if len(leaders) > 1:
            tied[component] = [name for name, _ in leaders]
            continue
        name, words = leaders[0]
        lesson = catalog["entries"][name]["lesson"]
        choices[component] = dict(name=name, matched=words, wins=lesson["wins"], tasks=lesson["tasks"])
        edits[component] = _instruction(lesson["instruction"])
    result = dict(choices=choices, tied=tied, forks=len(edits)+1 if edits else 0,
                  state="selected" if edits else "abstained", catalog=pin, minimum=minimum)
    result["review"] = _digest([result, task, edits])
    if reveal is True:
        result["edits"] = edits
    return result


def trial(client, parent_id, path, pin, task, *, minimum=1, expect=None):
    """Bind the selection to this parent before authorizing any sibling runs."""
    parent_id = _id(parent_id)
    parent = client.get_session(parent_id)
    _require(parent["id"] == parent_id and parent["status"] == "running", "parent unavailable")
    identity = _identity(parent)
    plan = select(path, pin, task, agent=identity[0], version=identity[1], minimum=minimum, reveal=True)
    plan["review"] = _digest([parent_id, parent["sandbox_id"], identity, plan["review"]])
    if expect is None:
        return plan
    _require(plan["edits"] and plan["review"] == expect, "selection changed or empty")
    return probe(client, parent_id, task, plan["edits"], confirm=True, expected_identity=identity)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Preview task guidance locally using a task on stdin")
    parser.add_argument("catalog")
    parser.add_argument("pin")
    parser.add_argument("agent")
    parser.add_argument("version")
    parser.add_argument("--minimum", type=int, default=1)
    args = parser.parse_args(argv)
    try:
        task = sys.stdin.buffer.read(4097)
        _require(len(task) <= 4096, "task too long")
        result = select(args.catalog, args.pin, task.decode(), agent=args.agent,
                        version=args.version, minimum=args.minimum)
        print(json.dumps(result, indent=2))
        return 0 if result["choices"] else 1
    except Exception as error:
        print("Catalog preview failed (" + type(error).__name__ + ").", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
