# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from sentra_catalog import build, main, select, trial
from sentra_harness import _digest
from test_experiments import session, uid


class Catalog(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / "catalog.json"
        self.scope = dict(agent="ops", version="a"*12)
        self.entries = {}
        self.add("migration", ["database", "migration"], 2, 4)
        self.add("general", ["database"], 3, 3)
        self.add("checks", ["migration"], 4, 5, component="verification", exclude=["skip"])

    def add(self, name, keywords, wins, tasks, component="planning", exclude=None):
        path = self.root / name
        lesson = dict(self.scope, wins=wins, tasks=tasks, source="b"*64, review="c"*64,
                      instruction="private guidance " + name)
        path.write_text(json.dumps(lesson))
        self.entries[name] = dict(path=path, pin=_digest(lesson), keywords=keywords,
                                  exclude=exclude or [], component=component)

    def build(self):
        return build(self.path, self.entries, **self.scope)

    def test_routing_and_redaction(self):
        pin = self.build()
        self.assertEqual(self.path.stat().st_mode & 0o077, 0)
        task = "private DATABASE_migration! database"
        result = select(self.path, pin, task, **self.scope)
        self.assertEqual(result["choices"]["planning"]["name"], "migration")
        self.assertEqual(result["forks"], 3)
        self.assertNotIn("private", str(result))
        for opts in [dict(minimum=2), {}]:
            selected = select(self.path, pin, task+" skip", **self.scope, **opts)
            self.assertEqual(list(selected["choices"]), ["planning"])
        self.assertEqual(select(self.path, pin, "databases", **self.scope)["state"], "abstained")

    def test_evidence_ties_are_local_to_component(self):
        self.add("other", ["database", "migration"], 2, 4)
        result = select(self.path, self.build(), "database migration", **self.scope)
        self.assertEqual(result["tied"]["planning"], ["migration", "other"])
        self.assertEqual(list(result["choices"]), ["verification"])

    def test_win_rate_then_support(self):
        self.add("broad", ["database"], 7, 8)
        self.add("precise", ["database"], 5, 5)
        result = select(self.path, self.build(), "database", **self.scope)
        self.assertEqual(result["choices"]["planning"]["name"], "precise")

    def test_snapshot_and_digest(self):
        pin = self.build()
        with self.assertRaises(FileExistsError):
            self.build()
        self.entries["general"]["path"].unlink()
        self.assertEqual(select(self.path, pin, "database", **self.scope)["forks"], 2)
        with self.assertRaises(ValueError):
            select(self.path, pin, "database", agent="other", version=self.scope["version"])
        self.path.write_text("{}")
        with self.assertRaises(ValueError):
            select(self.path, pin, "database", **self.scope)

    def test_reject_bad_metadata(self):
        for changes in [dict(keywords=[]), dict(keywords=["A"]), dict(keywords=["database"]*2),
                        dict(exclude=["database"]), dict(component="combined"), dict(pin="wrong")]:
            with patch.dict(self.entries["general"], changes), self.assertRaises(ValueError):
                self.build()
        self.add("invalid", ["bad"], 4, 2)
        with self.assertRaises(ValueError):
            self.build()
        self.assertFalse(self.path.exists())

    def test_task_size_and_minimum(self):
        pin = self.build()
        result = select(self.path, pin, "database " + "x"*4087, **self.scope)
        self.assertEqual(result["forks"], 0)
        with self.assertRaises(ValueError):
            select(self.path, pin, "database", minimum=True, **self.scope)

    def test_trial_rechecks_parent_task_and_selection(self):
        client = Mock()
        client.get_session.return_value = session(1)
        client.fork_session.side_effect = [session(2), session(3)]
        args = client, uid(1), self.path, self.build()
        preview = trial(*args, "database")
        self.assertEqual(preview["edits"], {"planning": "private guidance general"})
        with self.assertRaises(ValueError):
            trial(*args, "database later", expect=preview["review"])
        with patch.dict(client.get_session.return_value, user_id="another"), self.assertRaises(ValueError):
            trial(*args, "database", expect=preview["review"])
        empty = trial(*args, "unrelated")
        with self.assertRaises(ValueError):
            trial(*args, "unrelated", expect=empty["review"])
        client.fork_session.assert_not_called()
        result = trial(*args, "database", expect=preview["review"])
        self.assertEqual([row["state"] for row in result["trials"]], ["submitted", "submitted"])
        client.steer.assert_any_call(uid(3), {"instruction":"database\n\nprivate guidance general"})

    def test_cli(self):
        pin = self.build()
        for task, status in [(b"private database", 0), (b"unknown", 1)]:
            with patch("sys.stdin", io.TextIOWrapper(io.BytesIO(task))), redirect_stdout(io.StringIO()) as out:
                self.assertEqual(main([str(self.path), pin, "ops", "a"*12]), status)
                self.assertNotIn("private", out.getvalue())
