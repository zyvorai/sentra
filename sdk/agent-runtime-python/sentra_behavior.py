# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Count-only Linux workload telemetry and verified session alert correlation."""
import json
import os
import re
import sqlite3
import subprocess
import time
from contextlib import closing, contextmanager
from pathlib import Path

from sentra_experiments import _id, _identity, _require
from sentra_harness import _digest
from sentra_timeline import timeline

_COUNTERS = ("exec", "open", "connect")


def capture(session_id, cgroup_id, seconds=10):
    """Run beside the workload in its Linux kernel. No arguments or paths leave the probe."""
    sid = _id(session_id)
    _require(type(cgroup_id) is int and 0 < cgroup_id < 2**64 and
             type(seconds) is int and 1 <= seconds <= 60, "invalid probe scope")
    # Fixed tracepoints only. Initialize all buckets so missing output is an error.
    program = """
BEGIN { @exec = count(); @open = count(); @connect = count(); }
tracepoint:syscalls:sys_enter_execve,tracepoint:syscalls:sys_enter_execveat
/cgroup == CGID/ { @exec = count(); }
tracepoint:syscalls:sys_enter_openat,tracepoint:syscalls:sys_enter_openat2
/cgroup == CGID/ { @open = count(); }
tracepoint:syscalls:sys_enter_connect
/cgroup == CGID/ { @connect = count(); }
interval:s:WINDOW { exit(); }
""".replace("CGID", str(cgroup_id)).replace("WINDOW", str(seconds))
    run = subprocess.run(["bpftrace", "-q", "-e", program], capture_output=True,
                         timeout=seconds+30, text=True, check=True)
    _require(not run.stderr.strip(), "probe reported a warning")
    counts = {}
    for line in run.stdout.splitlines():
        if not line.strip():
            continue
        match = re.fullmatch(r"@(exec|open|connect):\s*(\d+)", line.strip())
        _require(match and match[1] not in counts, "unexpected probe output")
        _require(int(match[2]) >= 1, "missing probe initialization")
        counts[match[1]] = int(match[2]) - 1
    _require(set(counts) == set(_COUNTERS), "incomplete probe")
    return dict(session_id=sid, cgroup_id=cgroup_id, seconds=seconds, counts=counts)


def assess(client, session_id, signer, sample, policy, *, expect_stop=None):
    """Review an operator-supplied sample against a pinned recording. Never stop on preview."""
    sid = _id(session_id)
    _require(sample["session_id"] == sid and set(sample["counts"]) == set(_COUNTERS)
             and type(sample["seconds"]) is int and 1 <= sample["seconds"] <= 60
             and type(sample["cgroup_id"]) is int and 0 < sample["cgroup_id"] < 2**64,
             "invalid sample")
    _require(isinstance(policy, dict) and set(policy) == {"cgroup_id", "seconds", "limits"}
             and policy["cgroup_id"] == sample["cgroup_id"] and policy["seconds"] == sample["seconds"]
             and set(policy["limits"]) == set(_COUNTERS)
             and all(type(n) is int and n >= 0 for n in
                     [*sample["counts"].values(), *policy["limits"].values()]), "invalid policy")
    report = timeline(client, sid, signer)
    violations = [key for key in _COUNTERS if sample["counts"][key] > policy["limits"][key]]
    review = _digest([sid, signer, report["recording_digest"], policy, sample])
    if expect_stop is None:
        return dict(review=review, violations=violations, counts=sample["counts"],
                    recording=report["recording_digest"], status=report["status"],
                    failed_actions=report["counts"]["failed_actions"])
    _require(violations and expect_stop == review and report["status"] == "running",
             "no reviewed active incident")
    session = client.get_session(sid)
    _require(session["id"] == sid and session["status"] == "running", "session changed")
    result = client.cancel(sid)
    _require(result["id"] == sid and result["status"] == "cancelled", "stop unconfirmed")
    return dict(review=review, session_id=sid, state="cancelled")


def _counts(values):
    _require(isinstance(values, dict) and set(values) == set(_COUNTERS)
             and all(type(n) is int and n >= 0 for n in values.values()), "invalid counters")
    return dict(values)


def baseline(samples, *, factor=2, margin=1):
    """Derive reviewable limits from known-good equal-length windows using nearest-rank p90."""
    _require(isinstance(samples, list) and 10 <= len(samples) <= 1000
             and type(factor) is int and 1 <= factor <= 100
             and type(margin) is int and margin >= 0, "invalid baseline")
    seconds = samples[0]["seconds"]
    _require(all(type(s["seconds"]) is int and s["seconds"] == seconds and 1 <= seconds <= 60
                 for s in samples), "window mismatch")
    rows = [_counts(s["counts"]) for s in samples]
    index = (9 * len(rows) - 1) // 10
    limits = {k: sorted(r[k] for r in rows)[index] * factor + margin for k in _COUNTERS}
    return dict(seconds=seconds, limits=limits)


@contextmanager
def _journal(directory):
    root = Path(directory).absolute()
    root.mkdir(mode=0o700, exist_ok=True)
    path = root / "behavior.sqlite"
    _require(not root.is_symlink() and root.stat().st_uid == os.getuid()
             and not root.stat().st_mode & 0o077 and not path.is_symlink(), "private journal required")
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("CREATE TABLE IF NOT EXISTS incidents(id INTEGER PRIMARY KEY, session TEXT, body TEXT)")
        db.execute("CREATE TABLE IF NOT EXISTS stops(session TEXT PRIMARY KEY)")
        db.execute("CREATE TABLE IF NOT EXISTS watches(review TEXT PRIMARY KEY)")
        yield db


def history(directory, session_id, *, after=0):
    """Read up to 500 decisions without recording session contents."""
    with _journal(directory) as db:
        rows = db.execute("SELECT id,body FROM incidents WHERE session=? AND id>? ORDER BY id LIMIT 500",
                          (_id(session_id), after))
        return [dict(json.loads(body), sequence=i) for i, body in rows]


def _session_scope(session):
    return _digest([_identity(session), _id(session["sandbox_id"])])


def _scope(client, sid, *, details=False):
    session = client.get_session(sid)
    _require(session["id"] == sid and session["status"] == "running", "session no longer running")
    scope = _session_scope(session)
    return (scope, session["agent"]) if details else scope


def watch(client, session_id, signer, policy, directory, *, run_id, windows=12, consecutive=3,
          action="alert", expect=None, stop=None):
    """Preview a bounded watch, then collect fresh local samples under the approved policy."""
    sid = _id(session_id)
    _require(type(windows) is int and type(consecutive) is int and 2 <= consecutive <= windows <= 360
             and action in ("alert", "cancel") and re.fullmatch("[0-9a-f]{64}", signer),
             "invalid watch settings")
    _require(set(policy) == {"seconds", "limits", "cgroup_id"}
             and type(policy["seconds"]) is int and 1 <= policy["seconds"] <= 60
             and type(policy["cgroup_id"]) is int and 0 < policy["cgroup_id"] < 2**64,
             "invalid watch scope")
    policy = dict(policy, limits=_counts(policy["limits"]))
    scope, agent = _scope(client, sid, details=True)
    directory = Path(directory).absolute()
    plan = dict(session=sid, signer=signer, scope=scope, policy=policy, run_id=_id(run_id),
                windows=windows, consecutive=consecutive, action=action, directory=str(directory))
    review = _digest(plan)
    if expect is None:
        return dict(plan, review=review)
    _require(expect == review, "watch changed")

    def log(db, state, **fields):
        event = dict(state=state, review=review, at_ns=time.time_ns(), agent=agent,
                     scope=scope, signer=signer, **fields)
        db.execute("INSERT INTO incidents(session,body) VALUES (?,?)", (sid, json.dumps(event)))
        return event

    with _journal(directory) as db:
        inserted = db.execute("INSERT OR IGNORE INTO watches VALUES (?)", (review,))
        _require(inserted.rowcount, "watch already started")
        log(db, "started", policy=policy, action=action, windows=windows, consecutive=consecutive)

    streak = dict.fromkeys(_COUNTERS, 0)
    reserved = False
    try:
        for index in range(1, windows+1):
            if stop is not None and stop.is_set():
                break
            _require(_scope(client, sid) == scope, "session scope changed")
            sample = capture(sid, policy["cgroup_id"], policy["seconds"])
            result = assess(client, sid, signer, sample, policy)
            _require(result["status"] == "running" and _scope(client, sid) == scope, "session changed")
            for name in streak:
                streak[name] = streak[name]+1 if name in result["violations"] else 0
            triggered = [name for name in streak if streak[name] >= consecutive]
            with _journal(directory) as db:
                log(db, "sample", window=index, streak=streak, counts=result["counts"],
                    recording=result["recording"], violations=result["violations"])
                if stop is not None and stop.is_set():
                    break
                if not triggered:
                    continue
                if action == "alert":
                    return log(db, "alert", counters=triggered, window=index)
                row = db.execute("INSERT OR IGNORE INTO stops VALUES (?)", (sid,))
                if not row.rowcount:
                    return log(db, "already-reserved", counters=triggered)
                log(db, "reserved", counters=triggered, window=index)
            reserved = True
            _require(_scope(client, sid) == scope, "session changed")
            if stop is not None and stop.is_set():
                break
            reply = client.cancel(sid)
            _require(reply["id"] == sid and reply["status"] == "cancelled", "stop unconfirmed")
            with _journal(directory) as db:
                return log(db, "cancelled", counters=triggered, window=index)
        with _journal(directory) as db:
            return log(db, "stopped" if stop is not None and stop.is_set() else "finished")
    except Exception:
        with _journal(directory) as db:
            log(db, "unconfirmed" if reserved else "interrupted")
        raise
