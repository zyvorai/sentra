# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Track paired outcomes without retaining prompts or raw host checks."""
import json
from collections import Counter

from sentra_transfer_trials import _measure
from sentra_experiments import _id, _identity, _require
from sentra_harness import _contrast, _digest, _evidence


def initialize(db):
    db.execute("""CREATE TABLE IF NOT EXISTS observations(
        id INTEGER PRIMARY KEY, lesson TEXT NOT NULL, candidate TEXT UNIQUE,
        pair TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, outcome TEXT NOT NULL)""")
    db.execute("CREATE INDEX IF NOT EXISTS lesson_history ON observations(lesson, id DESC)")
    db.execute("CREATE INDEX IF NOT EXISTS watch_queue ON observations(outcome, attempts, id)")


def track(db, receipt, plan, entries, parent):
    control, *candidates = receipt["trials"]
    ids = []
    for row in candidates:
        name = plan["choices"][row["component"]]["name"]
        pair = dict(parent=parent["id"], scope=_digest([_identity(parent), parent["sandbox_id"]]),
                    control=control, candidate=row)
        if "canary" in plan:
            pair["canary"] = plan["canary"]
        if "requests" in plan:
            pair["requests"] = plan["requests"]
        submitted = row["state"] == control["state"] == "submitted"
        cursor = db.execute("INSERT INTO observations(lesson,candidate,pair,outcome) VALUES (?,?,?,?)",
                   (entries[name]["pin"], row.get("session_id"),
                    json.dumps(pair), "pending" if submitted else "incomplete"))
        ids.append(cursor.lastrowid)
    return ids


def _read(client, pair):
    parent = client.get_session(pair["parent"])
    _require(parent["id"] == pair["parent"]
             and _digest([_identity(parent), parent["sandbox_id"]]) == pair["scope"],
             "changed parent scope")
    sandboxes = {_id(parent["sandbox_id"])}
    evidence = []
    for key in ("control", "candidate"):
        row = pair[key]
        sid = _id(row["session_id"])
        item = _evidence(client, sid, parent, row["fork_sequence"], sandboxes)
        if item is None:
            # A terminal failure gives no comparable host report. Never score it as a loss.
            if client.get_session(sid)["status"] in ("failed", "expired", "cancelled"):
                return key + "-failed"
            return "pending"
        evidence.extend(item)
    result = _contrast(*evidence)
    if "canary" in pair and result["state"] == "improved" and result["passed"] < result["checks"]:
        return "partial-gain"
    return result["state"]


def refresh(registry, client, limit):
    """Do remote reads outside the SQLite transaction. Only the first terminal commit wins."""
    _require(type(limit) is int and 1 <= limit <= 128, "invalid refresh limit")
    with registry._db() as db:
        registry._head(db)
        rows = db.execute("""SELECT id,pair FROM observations WHERE outcome='pending'
                           ORDER BY attempts,id LIMIT ?""", (limit,)).fetchall()
    result = Counter()
    for index, raw in rows:
        try:
            pair = json.loads(raw)
            outcome = _read(client, pair)
            if outcome == "improved" and "requests" in pair:
                metrics = [_measure(client, pair[key]["session_id"], request_digest=digest)
                           for key, digest in pair["requests"].items()]
                _require(all(None not in item.values() for item in metrics), "missing usage")
                pair["usage"] = metrics
        except Exception:
            # Leave inaccessible or malformed evidence unscored for a later check.
            outcome = "unavailable"
        with registry._db() as db:
            stored = json.dumps(pair) if outcome == "improved" and "usage" in pair else raw
            updated = db.execute("""UPDATE observations SET attempts=attempts+1,outcome=?,pair=?
                                    WHERE id=? AND outcome='pending' AND pair=?""",
                                 ("pending" if outcome == "unavailable" else outcome, stored, index, raw))
            if updated.rowcount:
                result[outcome] += 1
                if stored != raw or outcome not in ("improved", "pending", "unavailable"):
                    registry._stop_failed(db)
    return dict(result)


def _window(rows):
    counts = Counter(rows)
    n = sum(counts[key] for key in ("improved", "regression", "unchanged"))
    return dict(total=len(rows), comparable=n, outcomes=dict(counts),
                win_percent=round(100*counts["improved"]/n, 2) if n else None)


def health(db, active, revision, window, minimum, drop, *, since=None):
    _require(type(window) is int and type(minimum) is int and 1 <= minimum <= window <= 500,
             "invalid observation window")
    _require(type(drop) is int and 1 <= drop <= 100, "invalid drop threshold")
    skills = {}
    for name, entry in sorted(active.items()):
        rows = [row[0] for row in db.execute(
            "SELECT outcome FROM observations WHERE lesson=? AND id>? ORDER BY id DESC LIMIT ?",
            (entry["pin"], (since or {}).get(entry["pin"], 0), 2*window))]
        recent = _window(rows[:window])
        prior = _window(rows[window:])
        counts = recent["outcomes"]
        reasons = []
        if counts.get("regression"):
            reasons.append("regression")
        if counts.get("candidate-failed"):
            reasons.append("candidate-failed")
        a, b = recent["comparable"], prior["comparable"]
        if min(a, b) >= minimum:
            delta = prior["outcomes"].get("improved", 0)*a - counts.get("improved", 0)*b
            if 100*delta >= drop*a*b:
                reasons.append("win-rate-drop")
        state = "alert" if reasons else "insufficient" if a < minimum else (
            "partial" if a != recent["total"] else "clear")
        skills[name] = dict(state=state, reasons=reasons, recent=recent, prior=prior)
    return dict(revision=revision, window=window, minimum=minimum, drop=drop, skills=skills,
                alerts=[k for k, v in skills.items() if v["state"] == "alert"])
