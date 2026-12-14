# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Feedback summaries and offline regression case previews."""

import math
from uuid import UUID


def validate_rating(value):
    if value not in ("up", "down"):
        raise ValueError("rating must be up or down")
    return value


def _text(value, field):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} must be a nonempty string")
    return value.strip()


def feedback_body(rating, note, correction, user_id):
    body = {"rating": validate_rating(rating)}
    for key, value, maximum in (("note", note, 1000), ("correction", correction, 2000)):
        if value is not None:
            text = _text(value, key)
            if len(text) > maximum:
                raise ValueError(f"{key} exceeds {maximum} characters")
            body[key] = text
    if user_id is not None:
        _text(user_id, "user_id")
        body["user_id"] = user_id
    return body


def save_body(eval_id, name, case_name):
    body = {}
    if eval_id is not None:
        if name is not None:
            raise ValueError("choose an eval_id or a new name")
        body["eval_id"] = str(UUID(str(eval_id)))
    if name is not None:
        body["name"] = _text(name, "name")
        if len(body["name"].encode()) > 120:
            raise ValueError("eval name exceeds 120 UTF-8 bytes")
    if case_name is not None:
        body["case_name"] = _text(case_name, "case_name")
    return body


def review_feedback(records):
    """Summarize a list snapshot without exposing comments or reviewer identities."""
    versions = {}
    sessions = {}
    seen = set()
    for record in records:
        sid = record["session_id"]
        reviewer = (sid, record.get("user_id"))
        if reviewer in seen:
            raise ValueError("expected a single snapshot with one rating per reviewer and session")
        seen.add(reviewer)
        key = (record["agent"], record["agent_version"])
        row = sessions.setdefault(sid, dict(session_id=sid, agent=key[0], agent_version=key[1],
                                            up=0, down=0, corrections=0))
        if (row["agent"], row["agent_version"]) != key:
            raise ValueError("conflicting session versions")
        rating = validate_rating(record["rating"])
        row[rating] += 1
        if (record.get("correction") or "").strip():
            row["corrections"] += 1
        group = versions.setdefault(key, dict(agent=key[0], agent_version=key[1],
                                              sessions=0, up=0, down=0, disputed=0))
        group[rating] += 1
    for row in sessions.values():
        group = versions[row["agent"], row["agent_version"]]
        group["sessions"] += 1
        row["disputed"] = bool(row["up"] and row["down"])
        if row["disputed"]:
            group["disputed"] += 1
    return dict(versions=list(versions.values()), sessions=list(sessions.values()))


def preview_regression(session, feedback, *, cost=None, target=None, case_name=None):
    """Use the oldest-first session feedback response. Never copy the session input."""
    if session["status"] not in ("completed", "failed", "cancelled", "expired"):
        raise ValueError("session must have ended")
    if cost is not None and (type(cost) not in (float, int) or not math.isfinite(cost) or cost < 0):
        raise ValueError("cost must be finite and nonnegative")
    for record in feedback:
        if any(record[field] != session[key] for field, key in (
                ("session_id", "id"), ("agent", "agent"), ("agent_version", "agent_version"))):
            raise ValueError("feedback belongs to another run")
        validate_rating(record["rating"])
    name = _text(case_name, "case_name") if case_name is not None else "run " + session["id"][:8]
    if target is not None:
        if target["agent"] != session["agent"]:
            raise ValueError("eval targets a different agent")
        if len(target["cases"]) >= 50:
            raise ValueError("eval already contains 50 cases")
        if any(case["name"] == name for case in target["cases"]):
            raise ValueError("duplicate case name")
    latest = feedback[-1] if feedback else {}
    down = latest.get("rating") == "down"
    correction = (latest.get("correction") or "").strip()
    checks = [{"kind": "completed"}]
    if correction:
        if len(correction.encode()) > 2000:
            raise ValueError("contains check exceeds 2000 UTF-8 bytes")
        checks.append(dict(kind="contains", text=correction))
    elif down and session["status"] == "completed":
        raise ValueError("a completed run rated down needs a correction")
    elif not down and cost:
        scaled = max(cost * 2, 0.01) * 10000
        if not math.isfinite(scaled):
            raise ValueError("cost threshold overflow")
        checks.append(dict(kind="max_cost", usd=math.ceil(scaled) / 10000))
    return dict(case_name=name, feedback_id=latest.get("id"), checks=checks,
                cost_unknown=not correction and not down and cost is None)
