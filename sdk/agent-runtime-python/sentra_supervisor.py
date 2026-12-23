# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Durable supervision of one reviewed escalation per source session."""
import json
import os
import sqlite3
import time
from contextlib import closing, contextmanager
from pathlib import Path

from sentra_experiments import _id, _require
from sentra_router import escalate, observe

_TERMINAL = {"completed", "failed", "expired", "cancelled"}


class Recovery:
    """Private host storage. Re-supply the approved inputs on restart."""

    def __init__(self, directory):
        root = Path(directory).absolute()
        root.mkdir(mode=0o700, exist_ok=True)
        _require(not root.is_symlink() and root.stat().st_uid == os.getuid()
                 and not root.stat().st_mode & 0o077, "private recovery directory required")
        self.path = root / "recovery.sqlite"
        with self._db() as db:
            db.execute("CREATE TABLE IF NOT EXISTS jobs(source TEXT PRIMARY KEY, body TEXT)")
            db.execute("CREATE TABLE IF NOT EXISTS events(source TEXT, body TEXT)")

    @contextmanager
    def _db(self):
        _require(not self.path.is_symlink(), "invalid journal")
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            yield db

    def _save(self, db, job, state, reason=None):
        job.update(state=state, reason=reason, revision=job["revision"]+1)
        raw = json.dumps(job)
        db.execute("INSERT OR REPLACE INTO jobs VALUES (?,?)", (job["source"], raw))
        db.execute("INSERT INTO events VALUES (?,?)", (job["source"], raw))
        return dict(job)

    def history(self, source):
        with self._db() as db:
            return [json.loads(row[0]) for row in db.execute(
                "SELECT body FROM events WHERE source=? ORDER BY rowid", (_id(source),))]

    def _load(self, db, source):
        row = db.execute("SELECT body FROM jobs WHERE source=?", (_id(source),)).fetchone()
        _require(row, "unknown recovery")
        return json.loads(row[0])

    def decide(self, source, *, revision, action):
        """A human can stop or resume observation. Never authorize a second write."""
        with self._db() as db:
            job = self._load(db, source)
            _require(job["state"] == "review" and job["revision"] == revision, "stale decision")
            if action == "stop":
                return self._save(db, job, "stopped", "operator")
            _require(action == "resume" and job["reason"] in ("poll-limit", "read-error"),
                     "cannot resume this incident")
            job["polls"] = 0
            return self._save(db, job, "watching", "operator")

    def run(self, client, receipt, request, profiles, history, *, expect, max_polls=20,
            interval=1, stop=None, **policy):
        """Poll with bounded backoff. A crash during a write requires reconciliation."""
        _require(type(max_polls) is int and 1 <= max_polls <= 1000
                 and type(interval) in (int, float) and 0 <= interval <= 60, "invalid poll policy")
        args = client, receipt, request, profiles, history
        plan = escalate(*args, **policy)
        _require(plan["review"] == expect, "escalation policy changed")
        source = _id(receipt["session_id"])
        with self._db() as db:
            if not db.execute("SELECT 1 FROM jobs WHERE source=?", (source,)).fetchone():
                job = dict(source=source, review=expect, revision=0, polls=0, retry=None,
                           request_id=plan["request_id"], limit=max_polls)
                self._save(db, job, "watching")
        while True:
            with self._db() as db:
                job = self._load(db, source)
                _require(job["review"] == expect and job["limit"] == max_polls, "recovery changed")
                if job["state"] != "watching" or (stop and stop.is_set()):
                    return job
                if job["polls"] >= max_polls:
                    return self._save(db, job, "review", "poll-limit")
                job["polls"] += 1
                current = job["retry"] or receipt
                try:
                    session = client.get_session(current["session_id"])
                    _require(session["id"] == current["session_id"], "wrong session")
                    if session["status"] in _TERMINAL:
                        sample = observe(client, current)
                        if sample["success"]:
                            return self._save(db, job, "passed")
                        if job["retry"]:
                            return self._save(db, job, "review", "retry-failed")
                        if stop and stop.is_set():
                            return job
                        self._save(db, job, "reserved")
                        break
                except (TimeoutError, ConnectionError, OSError):
                    self._save(db, job, "watching", "transient-read")
                except Exception:
                    return self._save(db, job, "review", "read-error")
                else:
                    self._save(db, job, "watching", "pending")
            delay = min(60, interval * 2**min(job["polls"]-1, 6))
            if stop is None:
                time.sleep(delay)
            else:
                stop.wait(delay)

        # The reservation is durable before any remote write. Other workers only read it.
        try:
            outcome = escalate(*args, expect=expect, **policy)
        except Exception:
            with self._db() as db:
                return self._save(db, job, "review", "unconfirmed")
        with self._db() as db:
            if outcome["state"] not in ("accepted", "existing"):
                return self._save(db, job, "review", outcome["state"])
            job.update(retry=outcome, polls=0)
            self._save(db, job, "watching", "escalated")
        return self.run(*args, expect=expect, max_polls=max_polls, interval=interval, stop=stop, **policy)

    def reconcile(self, client, receipt, request, profiles, history, *, revision, **policy):
        """After the writer exits, adopt only an existing, matching retry."""
        source = _id(receipt["session_id"])
        with self._db() as db:
            job = self._load(db, source)
            _require(job["revision"] == revision and
                     (job["state"] == "reserved" or
                      (job["state"] == "review" and job["reason"] == "unconfirmed")),
                     "stale reconciliation")
            class Reader:
                get_session = staticmethod(client.get_session)
                events = staticmethod(client.events)
                report = staticmethod(client.report)
                list_sessions = staticmethod(client.list_sessions)

                @staticmethod
                def create_session(**row):
                    raise ValueError("no matching session, inspect runtime history")

            result = escalate(Reader(), receipt, request, profiles, history,
                              expect=job["review"], **policy)
            _require(result["state"] == "existing", "retry cannot be verified")
            job.update(retry=result, polls=0)
            return self._save(db, job, "watching", "adopted")
