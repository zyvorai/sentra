# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Operator-side project context, reviewed team runs and file transfer policy."""
import json
import os
import sqlite3
from contextlib import contextmanager, closing
from pathlib import Path

from sentra_experiments import _name, _require
from sentra_harness import _digest, _instruction
from sentra_workspace import parts


class Project:
    """A trusted local controller, scoped to one operator-managed project."""

    def __init__(self, directory, name):
        self.name = _name(name)
        root = Path(directory).absolute()
        root.mkdir(mode=0o700, exist_ok=True)
        _require(not root.is_symlink() and root.stat().st_uid == os.getuid()
                 and not root.stat().st_mode & 0o077, "private project directory required")
        self.path = root / (name + ".sqlite")
        with self._db() as db:
            db.execute("CREATE TABLE IF NOT EXISTS context(id INTEGER PRIMARY KEY, body TEXT)")
            db.execute("CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, body TEXT)")
            db.execute("CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, review TEXT)")

    @contextmanager
    def _db(self):
        _require(not self.path.is_symlink(), "invalid project database")
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            yield db

    def _event(self, db, **fields):
        db.execute("INSERT INTO audit(body) VALUES (?)", (json.dumps(fields),))

    def evidence(self, after=0):
        with self._db() as db:
            return [dict(json.loads(body), sequence=i) for i, body in db.execute(
                "SELECT id,body FROM audit WHERE id>? ORDER BY id LIMIT 500", (after,))]

    def _current(self, db):
        row = db.execute("SELECT id,body FROM context ORDER BY id DESC LIMIT 1").fetchone()
        return (row[0], json.loads(row[1])) if row else (0, {})

    def configure(self, *, rules, memory, team, files, revision):
        """Replace context under optimistic concurrency. Keep old revisions for audit."""
        _require(isinstance(team, dict) and {"leader", "deployments", "routes", "user_id"} <= team.keys()
                 and set(team) <= {"leader", "deployments", "routes", "user_id", "max_sessions",
                                   "max_rounds", "max_messages", "council", "dispatch"},
                 "invalid team")
        _require(isinstance(files, dict) and len(files) <= 4096, "invalid file policy")
        for path, spec in files.items():
            parts(path)
            _require(isinstance(spec, dict) and set(spec) == {"class", "allow"}
                     and spec["class"] in ("public", "internal", "restricted")
                     and isinstance(spec["allow"], list)
                     and set(spec["allow"]) <= {"push", "pull", "publish"}
                     and ("publish" not in spec["allow"] or "pull" in spec["allow"])
                     and (spec["class"] != "restricted" or not spec["allow"]), "invalid file rule")
        body = dict(rules=_instruction(rules), memory=_instruction(memory) if memory else "",
                    team=team, files=files)
        encoded = json.dumps(body, allow_nan=False)
        _require(len(encoded) <= 1 << 20, "project too large")
        with self._db() as db:
            _require(self._current(db)[0] == revision, "stale project")
            seq = db.execute("INSERT INTO context(body) VALUES (?)", (encoded,)).lastrowid
            self._event(db, action="configure", revision=seq, digest=_digest(body))
            return seq

    def bind(self, machine, *, revision, previous=None):
        """Install an explicit policy snapshot on this machine, independent of the project DB."""
        from sentra_file_policy import install
        with machine.offline(), self._db() as db:
            current, context = self._current(db)
            _require(current and current == revision, "stale project")
            return install(machine.root, self.name, current, context["files"], previous=previous)

    def authorize(self, files, direction, revision):
        """Commit every decision, including denials, before reading any file."""
        with self._db() as db:
            current, body = self._current(db)
            allowed = True
            for path in files:
                spec = body.get("files", {}).get(path, {"class": "unclassified", "allow": []})
                grant = current == revision and direction in spec["allow"]
                self._event(db, action=direction, revision=current, path_digest=_digest(path),
                            classification=spec["class"], allowed=grant)
                allowed &= grant
        _require(allowed, "project denied transfer")

    def sync(self, machine, directory, files, *, revision, direction="push", **options):
        from sentra_projects import sync
        _require(isinstance(files, (list, tuple)) and 1 <= len(files) <= 64, "invalid file set")
        selected = tuple(files)
        for path in selected:
            parts(path)
        _require(direction in ("push", "pull"), "invalid transfer direction")
        self.authorize(selected, direction, revision)
        try:
            result = sync(machine, directory, selected, direction=direction, **options)
        except Exception:
            with self._db() as db:
                self._event(db, action="transfer-error", revision=revision)
            raise
        with self._db() as db:
            for row in result:
                self._event(db, action="transfer", revision=revision, path_digest=_digest(row["path"]),
                            direction=direction, state=row["state"], source=row["source"])
        return result

    def run(self, client, run_id, task, *, expect=None):
        with self._db() as db:
            revision, context = self._current(db)
            _require(revision, "empty project")
            team = context["team"]
            message = json.dumps(dict(project=self.name, revision=revision, rules=context["rules"],
                                      memory=context["memory"], task=_instruction(task)), ensure_ascii=False)
            _instruction(message)
            review = _digest([str(self.path), run_id, message, team])
            if expect is None:
                return dict(review=review, revision=revision, message=message, team=team)
            _require(review == expect, "project changed")
            inserted = db.execute("INSERT OR IGNORE INTO runs VALUES (?,?)", (run_id, review))
            _require(inserted.rowcount == 1, "already reserved")
            self._event(db, action="team-start", revision=revision, review=review)
        try:
            result = client.run_swarm(run_id, task=message, **team)
        except Exception:
            with self._db() as db:
                self._event(db, action="team-interrupted", revision=revision, review=review)
            raise
        with self._db() as db:
            self._event(db, action="team-finish", revision=revision, review=review,
                        trace_digest=_digest(result.get("trace", [])))
        return result
