# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import io
import json
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import Mock

from sentra_catalog import build
from sentra_harness import _digest
from sentra_registry import Registry, main
from test_experiments import session, uid


class RegistryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.directory = self.root / "registry"
        self.scope = dict(agent="ops", version="a"*12)
        self.registry = Registry(self.directory, **self.scope)
        self.first = self.snapshot("first", {"alpha": "private guidance", "beta": "other"})
        self.second = self.snapshot("second", {"renamed": "private guidance", "beta": "updated"})

    def snapshot(self, name, instructions):
        entries = {}
        for key, text in instructions.items():
            lesson = dict(self.scope, source="c"*64, review="b"*64, instruction=text, wins=2, tasks=3)
            path = self.root / (name + key)
            path.write_text(json.dumps(lesson))
            entries[key] = dict(path=path, pin=_digest(lesson), component="planning", keywords=[key])
        catalog = self.root / name
        return catalog, build(catalog, entries, **self.scope)

    def apply(self, method, *args):
        plan = method(*args)
        self.assertFalse(plan["applied"])
        return method(*args, expect=plan["review"])

    def test_rollback_preserves_retirement(self):
        publish = self.registry.publish
        self.assertEqual(self.registry.history(), [])
        self.assertEqual(publish(*self.first)["added"], ["alpha", "beta"])
        self.assertEqual(self.registry.history(), [])
        self.apply(publish, *self.first)
        self.apply(self.registry.retire, "alpha")
        result = self.apply(publish, *self.second)
        self.assertEqual(result["blocked"], ["renamed"])
        self.assertEqual(result["changed"], ["beta"])
        self.assertEqual(self.registry.select("renamed")["forks"], 0)
        result = self.apply(self.registry.rollback, 1)
        self.assertEqual(result["blocked"], ["alpha"])
        self.assertEqual(result["revision"], 4)
        self.assertEqual(self.registry.select("alpha")["state"], "abstained")
        self.apply(self.registry.reinstate, "alpha")
        self.assertEqual(self.registry.select("alpha")["forks"], 2)
        history = Registry(self.directory, **self.scope).history()
        self.assertEqual([r["revision"] for r in history], [5, 4, 3, 2, 1])
        self.assertNotIn("private guidance", str(history))

    def test_retire_everything(self):
        self.apply(self.registry.publish, *self.first)
        for key in ("alpha", "beta"):
            self.apply(self.registry.retire, key)
        self.assertEqual(self.registry.select("alpha beta")["state"], "abstained")
        with self.assertRaises(ValueError):
            self.registry.retire("alpha")

    def test_competing_writers(self):
        self.apply(self.registry.publish, *self.first)
        pins = {key: self.registry.retire(key)["review"] for key in ("alpha", "beta")}

        def commit(key):
            try:
                return self.registry.retire(key, expect=pins[key])["applied"]
            except ValueError as error:
                self.assertIn("plan changed", str(error))
                return False

        with ThreadPoolExecutor(2) as pool:
            self.assertEqual(sum(pool.map(commit, pins)), 1)
        self.assertEqual(len(self.registry.history()), 2)

    def test_review_does_not_survive_round_trip(self):
        self.apply(self.registry.publish, *self.first)
        client = Mock()
        client.get_session.return_value = session(1)
        client.fork_session.side_effect = [session(2), session(3)]
        args = client, uid(1), "alpha"
        preview = self.registry.trial(*args)
        self.apply(self.registry.retire, "alpha")
        self.apply(self.registry.reinstate, "alpha")
        with self.assertRaises(ValueError):
            self.registry.trial(*args, expect=preview["review"])
        client.fork_session.assert_not_called()
        fresh = self.registry.trial(*args)
        receipt = self.registry.trial(*args, expect=fresh["review"])
        self.assertEqual([row["state"] for row in receipt["trials"]], ["submitted"]*2)

    def test_scope_pin_and_integrity(self):
        with self.assertRaises(ValueError):
            self.registry.publish(self.first[0], "bad")
        self.apply(self.registry.publish, *self.first)
        with self.assertRaises(ValueError):
            Registry(self.directory, agent="ops", version="b"*12)
        with self.assertRaises(ValueError):
            self.registry.rollback(100)
        with closing(sqlite3.connect(self.registry.path)) as db, db:
            db.execute("UPDATE catalogs SET body='{}'")
        with self.assertRaisesRegex(ValueError, "corrupt catalog"):
            self.registry.select("alpha")

    def test_corrupt_retirement_state(self):
        self.apply(self.registry.publish, *self.first)
        self.apply(self.registry.retire, "beta")
        row = self.registry.history()[0]
        row["retired"] = []
        with closing(sqlite3.connect(self.registry.path)) as db, db:
            db.execute("UPDATE revisions SET body=? WHERE id=2", (json.dumps(row),))
        with self.assertRaisesRegex(ValueError, "invalid registry revision"):
            self.registry.select("beta")

    def test_private_directory(self):
        self.directory.chmod(0o755)
        with self.assertRaises(ValueError):
            Registry(self.directory, **self.scope)

    def test_cli(self):
        args = [str(self.directory), "ops", "a"*12, "publish", str(self.first[0]), self.first[1]]
        with redirect_stdout(io.StringIO()) as out:
            self.assertEqual(main(args), 0)
            pin = json.loads(out.getvalue())["review"]
        with redirect_stdout(io.StringIO()) as out:
            self.assertEqual(main(args + ["--expect", pin]), 0)
            self.assertTrue(json.loads(out.getvalue())["applied"])
