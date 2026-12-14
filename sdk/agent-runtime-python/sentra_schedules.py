# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Offline previews and reporting for Sentra's UTC scheduler."""

import sys
import re
from datetime import datetime, timedelta, timezone

_RANGES = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)]
# Order matters when more than one threshold is reached on the same tick.
_LIMITS = {
    "max_runs": ("runs", "max_runs"),
    "max_duration_secs": ("elapsed_secs", "max_duration"),
    "max_cost": ("accumulated_cost", "max_cost"),
    "max_no_progress": ("consecutive_no_progress", "no_progress"),
}


def _instant(value):
    if isinstance(value, str):
        value = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if not isinstance(value, datetime) or value.utcoffset() is None:
        raise ValueError("expected a timestamp with a timezone")
    return value.astimezone(timezone.utc)


def _stamp(value):
    return value.isoformat(timespec="seconds").replace("+00:00", "Z")


def _field(spec, low, high):
    if len(spec) > 64:
        raise ValueError("cron field exceeds 64 characters")
    values = set()
    for term in spec.split(","):
        match = re.fullmatch(r"(\*|\+?[0-9]+)(?:-(\+?[0-9]+))?(?:/(\+?[0-9]+))?", term)
        if not match:
            raise ValueError(f"invalid cron term {term!r}")
        first, last, step = match.groups()
        stride = int(step or 1)
        if first == "*" and last is None:
            start, end = low, high
        else:
            start, end = int(first), int(last or first)
        if not (low <= start <= end <= high and 1 <= stride <= 0xffffffff):
            raise ValueError(f"invalid cron range or step {term!r}")
        values.update(range(start, end + 1, stride))
    return sorted(values)


def preview_cron(cron, *, after=None, count=5):
    """Return UTC occurrences strictly after the supplied instant (default now)."""
    if type(count) is not int or not 1 <= count <= 1000:
        raise ValueError("count must be between 1 and 1000")
    parts = cron.split() if isinstance(cron, str) else []
    if len(parts) != 5:
        raise ValueError("expected five UTC cron fields")
    minutes, hours, days, months, weekdays = [
        _field(part, *limits) for part, limits in zip(parts, _RANGES)
    ]
    cursor = datetime.now(timezone.utc) if after is None else _instant(after)
    cursor = cursor.replace(second=0, microsecond=0)
    day = cursor.replace(hour=0, minute=0)
    horizon = timedelta(days=366)
    result = []
    while day <= cursor + horizon:
        if day.month in months and day.day in days and (
            day.isoweekday() in weekdays or day.isoweekday() % 7 in weekdays
        ):
            for hour in hours:
                for minute in minutes:
                    when = day.replace(hour=hour, minute=minute)
                    if when <= cursor or when > cursor + horizon:
                        continue
                    result.append(_stamp(when))
                    if len(result) == count:
                        return result
                    cursor = when
        day += timedelta(days=1)
    raise ValueError("no matching cron minute within 366 days")


def schedule_body(agent, cron, input, bounds, user_id):
    if not isinstance(agent, str) or not agent.strip():
        raise ValueError("agent is required")
    preview_cron(cron, count=1)
    if bounds is None:
        bounds = {}
    if not isinstance(bounds, dict):
        raise ValueError("bounds must be a dictionary")
    for key, limit in bounds.items():
        if key not in _LIMITS:
            raise ValueError(f"unknown schedule bound {key!r}")
        if key == "max_cost":
            valid = type(limit) in (int, float) and 0 < limit <= sys.float_info.max
        else:
            maximum = 2**64 - 1 if key == "max_duration_secs" else 2**32 - 1
            valid = type(limit) is int and 0 < limit <= maximum
        if not valid:
            raise ValueError(f"invalid {key}")
    body = dict(agent=agent, cron=cron, input=input, bounds=bounds)
    if user_id is not None:
        if not isinstance(user_id, str) or not user_id.strip():
            raise ValueError("user_id must be a nonempty string")
        body["user_id"] = user_id
    return body


def review_schedules(records, *, now=None):
    """Summarize remaining limits and group eligible next starts by UTC minute."""
    current = datetime.now(timezone.utc) if now is None else _instant(now)
    rows, slots = [], {}
    for record in records:
        elapsed = max(0, int((current - _instant(record["started_at"])).total_seconds()))
        usage = dict(record, elapsed_secs=elapsed)
        remaining = {}
        reason = record.get("stopped_reason")
        for key, (metric, code) in _LIMITS.items():
            limit = record["bounds"].get(key)
            if limit is not None:
                remaining[key] = max(0, limit - usage[metric])
                if remaining[key] == 0 and not reason:
                    reason = code
        due = _instant(record["next_run_at"])
        deadline = record["bounds"].get("max_duration_secs")
        if not record["enabled"]:
            state = "stopped"
        elif reason:
            state = "limit_reached"
        elif deadline is not None and (due - _instant(record["started_at"])).total_seconds() >= deadline:
            state = "expires_before_run"
        else:
            state = "due" if due <= current else "scheduled"
            minute = _stamp(due.replace(second=0, microsecond=0))
            slots.setdefault(minute, []).append(record["id"])
        session = record.get("active_session_id")
        rows.append(dict(id=record["id"], agent=record["agent"], state=state,
                         reason=reason, remaining=remaining, next_run_at=_stamp(due),
                         pending_session_id=session if session != record.get("accounted_session_id") else None))
    collisions = [dict(minute=minute, ids=ids) for minute, ids in sorted(slots.items()) if len(ids) > 1]
    return dict(rows=rows, collisions=collisions)
